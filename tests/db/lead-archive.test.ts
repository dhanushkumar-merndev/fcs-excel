/**
 * Lead archive: only an admin archives or restores. An archived lead disappears for everyone
 * (lists, search, the lead and its history, AI calling, reports, the leaderboard) and is read-only
 * until restored; the admin finds it with archived_leads().
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { asService, asUser, createDb, createStaff, type Db } from "./pglite";

const ADMIN = "00000000-0000-4000-8000-00000000000a";
const MANAGER = "00000000-0000-4000-8000-00000000000b";
const SALES = "00000000-0000-4000-8000-0000000000a1";
const BDE2 = "00000000-0000-4000-8000-0000000000b1";
const BDE3 = "00000000-0000-4000-8000-0000000000c1";
const BDE4 = "00000000-0000-4000-8000-0000000000d1";

let db: Db;
let phone = 9300000000;
type Row = Record<string, unknown>;
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

function args(values: Record<string, unknown>) {
  const names = Object.keys(values);
  return {
    list: names.map((n, i) => `${n} => $${i + 1}`).join(", "),
    params: names.map((n) => (values[n] !== null && typeof values[n] === "object" && !Array.isArray(values[n]) ? JSON.stringify(values[n]) : values[n])),
  };
}
async function rpc<T = Row>(user: string, fn: string, values: Record<string, unknown> = {}): Promise<T> {
  const a = args(values);
  return asUser(db, user, async (tx) => (await tx.query<{ r: T }>(`select public.${fn}(${a.list}) as r`, a.params)).rows[0].r);
}
const select = <T = Row>(user: string, sql: string, params: unknown[] = []) => asUser(db, user, async (tx) => (await tx.query<T>(sql, params)).rows);

async function newLead(owner: string | null = SALES) {
  const res = await rpc<{ id: string }>(ADMIN, "create_lead", {
    p_request_id: randomUUID(),
    p_lead: { customer_name: `Customer ${phone}`, phone_e164: `+91${phone++}`, owner_id: owner },
  });
  return res.id;
}
const visible = async (user: string, id: string) => (await select(user, `select id from public.leads where id = $1`, [id])).length === 1;
const searchIds = async (user: string) => (await select<{ id: string }>(user, `select id from public.search_leads($1)`, [JSON.stringify({})])).map((r) => r.id);

beforeEach(async () => {
  db = await createDb();
  await createStaff(db, ADMIN, "admin", "Asha");
  await createStaff(db, MANAGER, "manager", "Mira");
  await createStaff(db, SALES, "salesperson", "Sunil");
});

describe("archive", () => {
  it("only an admin can archive or restore", async () => {
    const id = await newLead();
    await expect(rpc(MANAGER, "archive_leads", { p_lead_ids: [id] })).rejects.toThrow();
    await expect(rpc(SALES, "archive_leads", { p_lead_ids: [id] })).rejects.toThrow();
    expect(await rpc(ADMIN, "archive_leads", { p_lead_ids: [id], p_reason: "Test lead" })).toEqual({ archived: 1 });
    await expect(rpc(MANAGER, "restore_lead", { p_lead_id: id })).rejects.toThrow();
    await expect(rpc(SALES, "archived_leads")).rejects.toThrow();
  });

  it("hides the lead and its history from everyone, admin included, until restored", async () => {
    const id = await newLead();
    const other = await newLead();
    await rpc(SALES, "add_note", { p_request_id: randomUUID(), p_lead_id: id, p_body: "Called" });
    await rpc(ADMIN, "archive_leads", { p_lead_ids: [id] });

    for (const user of [ADMIN, MANAGER, SALES]) {
      expect(await visible(user, id)).toBe(false);
      expect(await searchIds(user)).toEqual([other]);
      expect(await select(user, `select id from public.lead_notes where lead_id = $1`, [id])).toEqual([]);
    }
    const list = await rpc<{ total: number; rows: Row[] }>(ADMIN, "archived_leads");
    expect(list.total).toBe(1);
    expect(list.rows[0]).toMatchObject({ id, owner_name: "Sunil", archived_by_name: "Asha" });

    expect(await rpc(ADMIN, "restore_lead", { p_lead_id: id })).toEqual({ restored: true });
    expect(await visible(SALES, id)).toBe(true);
    expect(await select(SALES, `select id from public.lead_notes where lead_id = $1`, [id])).toHaveLength(1);
    expect((await rpc<{ total: number }>(ADMIN, "archived_leads")).total).toBe(0);
  });

  it("is read-only while archived", async () => {
    const id = await newLead();
    await rpc(ADMIN, "archive_leads", { p_lead_ids: [id] });
    await expect(rpc(SALES, "add_note", { p_request_id: randomUUID(), p_lead_id: id, p_body: "x" })).rejects.toThrow();
    await expect(rpc(ADMIN, "log_call", { p_request_id: randomUUID(), p_lead_id: id, p_outcome: "connected" })).rejects.toThrow();
    expect(await rpc(ADMIN, "assign_leads", { p_request_id: randomUUID(), p_lead_ids: [id], p_owner_id: MANAGER })).toMatchObject({ updated: 0 });
  });

  it("drops out of the leaderboard and the AI dialer", async () => {
    const id = await newLead();
    await rpc(SALES, "log_call", { p_request_id: randomUUID(), p_lead_id: id, p_outcome: "connected" });
    const points = async () => ((await rpc<{ me: Row }>(SALES, "leaderboard", { p_day: today })).me.points as number);
    expect(await points()).toBe(3);
    await rpc(ADMIN, "archive_leads", { p_lead_ids: [id] });
    expect(await points()).toBe(0);

    await createStaff(db, BDE2, "salesperson", "Bina");
    await createStaff(db, BDE3, "salesperson", "Chirag");
    await createStaff(db, BDE4, "salesperson", "Divya");
    await rpc(ADMIN, "update_pipeline", { p_enabled: true, p_desks: { [SALES]: "lead_desk", [BDE2]: "qualification", [BDE3]: "closing", [BDE4]: "operations" } });
    await rpc(ADMIN, "update_ai_calling", { p_patch: { ai_calling_enabled: true } });
    const fresh = await newLead();
    await db.query(`update public.leads set stage = 'new' where id = $1`, [id]);
    await rpc(SALES, "set_ai_dialer", { p_enabled: true });
    const claimed = await asService(db, async (tx) => (await tx.query<{ r: { calls: { lead: { id: string } }[] } }>(`select public.ai_dispatch_claim() as r`)).rows[0].r);
    expect(claimed.calls.map((c) => c.lead.id)).toEqual([fresh]);
  });
});
