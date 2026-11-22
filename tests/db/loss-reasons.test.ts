/**
 * loss_reasons_page(): "why leads were lost", a page per desk, with spellings merged and search.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { pageLossReasons } from "@/lib/domain/loss-reasons";
import { asUser, createDb, createStaff, type Db } from "./pglite";

const ADMIN = "00000000-0000-4000-8000-00000000000a";
const MANAGER = "00000000-0000-4000-8000-00000000000b";
const BDE1 = "00000000-0000-4000-8000-0000000000a1";
const BDE2 = "00000000-0000-4000-8000-0000000000b1";
const BDE3 = "00000000-0000-4000-8000-0000000000c1";
const BDE4 = "00000000-0000-4000-8000-0000000000d1";

let db: Db;
let phone = 9200000000;
type Row = Record<string, unknown>;
type Page = { desk: string; lost: number; reasons: number; matches: number; rows: { reason: string; leads: number }[] }[];

async function rpc<T = Row>(user: string | null, fn: string, args: Record<string, unknown>): Promise<T> {
  const names = Object.keys(args);
  const sql = `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) as result`;
  return asUser(db, user, async (tx) => {
    const res = await tx.query<{ result: T }>(
      sql,
      names.map((n) => (args[n] !== null && typeof args[n] === "object" && !Array.isArray(args[n]) ? JSON.stringify(args[n]) : args[n])),
    );
    return res.rows[0]?.result as T;
  });
}

async function loseLead(reason: string) {
  const { id } = await rpc<{ id: string }>(MANAGER, "create_lead", {
    p_request_id: randomUUID(),
    p_lead: { customer_name: "Customer", phone_e164: `+91${phone++}`, assign: "round_robin" },
  });
  const { version } = (await db.query<{ version: number }>(`select version from public.leads where id = $1`, [id])).rows[0];
  await rpc(BDE1, "change_lead_stage", {
    p_request_id: randomUUID(),
    p_lead_id: id,
    p_expected_version: version,
    p_stage: "unqualified",
    p_reason: reason,
    p_pending_action: "cancel",
  });
}

const REASONS = [
  ...Array(3).fill("NOT ANSWERING"),
  ...Array(2).fill("Not answering."),
  "not  answering",
  ...Array(2).fill("Price too high"),
  ...["R1", "R2", "R3", "R4", "R5", "R6", "R7"],
];

let today: string;
beforeEach(async () => {
  db = await createDb();
  await createStaff(db, ADMIN, "admin", "Asha");
  await createStaff(db, MANAGER, "manager", "Manoj");
  await createStaff(db, BDE1, "salesperson", "Anil");
  await createStaff(db, BDE2, "salesperson", "Bina");
  await createStaff(db, BDE3, "salesperson", "Chirag");
  await createStaff(db, BDE4, "salesperson", "Divya");
  await rpc(ADMIN, "update_pipeline", {
    p_enabled: true,
    p_desks: { [BDE1]: "lead_desk", [BDE2]: "qualification", [BDE3]: "closing", [BDE4]: "operations" },
  });
  for (const r of REASONS) await loseLead(r);
  today = (await db.query<{ d: string }>(`select to_char((now() at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD') d`)).rows[0].d;
});

describe("loss_reasons_page", () => {
  it("returns the top reasons per desk with spellings merged, then the next page", async () => {
    const first = await rpc<Page>(MANAGER, "loss_reasons_page", { p_from: today, p_to: today, p_limit: 5 });
    expect(first).toEqual([
      {
        desk: "lead_desk",
        lost: 15,
        reasons: 9,
        matches: 9,
        rows: [
          { reason: "NOT ANSWERING", leads: 6 },
          { reason: "Price too high", leads: 2 },
          { reason: "R1", leads: 1 },
          { reason: "R2", leads: 1 },
          { reason: "R3", leads: 1 },
        ],
      },
    ]);

    const next = await rpc<Page>(MANAGER, "loss_reasons_page", { p_from: today, p_to: today, p_desk: "lead_desk", p_limit: 5, p_offset: 5 });
    expect(next[0].rows.map((r) => r.reason)).toEqual(["R4", "R5", "R6", "R7"]);
  });

  it("searches the merged reason text", async () => {
    const res = await rpc<Page>(MANAGER, "loss_reasons_page", { p_from: today, p_to: today, p_query: "  Answering " });
    expect(res[0]).toMatchObject({ reasons: 9, matches: 1, rows: [{ reason: "NOT ANSWERING", leads: 6 }] });
    const none = await rpc<Page>(MANAGER, "loss_reasons_page", { p_from: today, p_to: today, p_query: "zzz" });
    expect(none[0]).toMatchObject({ lost: 15, matches: 0, rows: [] });
  });

  it("scopes salespeople to the leads they closed", async () => {
    expect(await rpc<Page>(BDE2, "loss_reasons_page", { p_from: today, p_to: today })).toEqual([]);
    expect((await rpc<Page>(BDE1, "loss_reasons_page", { p_from: today, p_to: today }))[0].lost).toBe(15);
  });

  it("matches the JS fallback used before the migration is applied", async () => {
    const kpis = await rpc<{ loss_reasons: { desk: "lead_desk"; reason: string; leads: number }[] }>(MANAGER, "pipeline_kpis", { p_from: today, p_to: today });
    const sql = await rpc<Page>(MANAGER, "loss_reasons_page", { p_from: today, p_to: today, p_limit: 5 });
    expect(pageLossReasons(kpis.loss_reasons, { limit: 5 })).toEqual(sql);
  });
});
