/**
 * leaderboard(): daily points per active salesperson, ranked, paged and searchable by name.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { asUser, createDb, createStaff, type Db } from "./pglite";

const MANAGER = "00000000-0000-4000-8000-00000000000b";
const ANIL = "00000000-0000-4000-8000-0000000000a1";
const BINA = "00000000-0000-4000-8000-0000000000b1";
const CHIRAG = "00000000-0000-4000-8000-0000000000c1";
const DIVYA = "00000000-0000-4000-8000-0000000000d1";
const EX = "00000000-0000-4000-8000-0000000000e1";

let db: Db;
let today: string;
let lead: string;
type Row = { rank: number; name: string; points: number; calls: number; connected: number; follow_ups: number; pushed: number; quotes: number; bookings: number };
type Board = { points: Record<string, number>; desks: { desk: string; people: number }[]; people: number; matches: number; me: Row | null; rows: Row[] };

async function board(user: string, args: Record<string, unknown> = {}) {
  const all = { p_day: today, ...args };
  const names = Object.keys(all);
  return asUser(db, user, async (tx) => {
    const res = await tx.query<{ result: Board }>(
      `select public.leaderboard(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) as result`,
      names.map((n) => all[n as keyof typeof all]),
    );
    return res.rows[0].result;
  });
}

const call = (who: string, outcome: string, when = "now()") =>
  db.query(`insert into public.call_logs (lead_id, caller_id, outcome, called_at) values ($1, $2, $3, ${when})`, [lead, who, outcome]);
const stageEvent = (who: string, to: string) =>
  db.query(`insert into public.lead_events (lead_id, actor_id, event_type, payload) values ($1, $2, 'stage_changed', $3)`, [lead, who, JSON.stringify({ to })]);

beforeEach(async () => {
  db = await createDb();
  await createStaff(db, MANAGER, "manager", "Manoj");
  await createStaff(db, ANIL, "salesperson", "Anil");
  await createStaff(db, BINA, "salesperson", "Bina");
  await createStaff(db, CHIRAG, "salesperson", "Chirag");
  await createStaff(db, DIVYA, "salesperson", "Divya");
  await createStaff(db, EX, "salesperson", "Esha");
  today = (await db.query<{ d: string }>(`select to_char((now() at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD') d`)).rows[0].d;
  lead = await asUser(db, MANAGER, async (tx) => {
    const res = await tx.query<{ r: { id: string } }>(`select public.create_lead(p_request_id => $1, p_lead => $2) r`, [
      randomUUID(),
      JSON.stringify({ customer_name: "Customer", phone_e164: "+919300000000" }),
    ]);
    return res.rows[0].r.id;
  });

  // Anil: 3 calls (2 connected) + a booking = 3 + 4 + 20 = 27. A call two days ago doesn't count.
  await call(ANIL, "connected");
  await call(ANIL, "connected");
  await call(ANIL, "no_answer");
  await call(ANIL, "connected", "now() - interval '2 days'");
  await stageEvent(ANIL, "booked");
  // Bina: a quotation, a push to the next desk and a completed follow-up = 5 + 5 + 2 = 12.
  await stageEvent(BINA, "quote_sent");
  await db.query(`insert into public.lead_handoffs (lead_id, from_phase, to_phase, from_owner_id) values ($1, 'qualification', 'closing', $2)`, [lead, BINA]);
  await db.query(
    `insert into public.follow_ups (lead_id, assignee_id, created_by, due_at, purpose, status, completed_at, completed_by)
     values ($1, $2, $2, now(), 'Call back', 'completed', now(), $2)`,
    [lead, BINA],
  );
  // Managers and deactivated salespeople are not on the board.
  await call(MANAGER, "connected");
  await call(EX, "connected");
  await db.query(`update public.profiles set is_active = false where id = $1`, [EX]);
});

describe("leaderboard", () => {
  it("ranks every active salesperson by points, ties sharing a place", async () => {
    const res = await board(BINA);
    expect(res.points).toEqual({ call: 1, connected: 2, follow_up: 2, pushed: 5, quote: 5, booking: 20 });
    expect(res.people).toBe(4);
    expect(res.rows.map((r) => [r.rank, r.name, r.points])).toEqual([
      [1, "Anil", 27],
      [2, "Bina", 12],
      [3, "Chirag", 0],
      [3, "Divya", 0],
    ]);
    expect(res.rows[0]).toMatchObject({ calls: 3, connected: 2, bookings: 1 });
    expect(res.me).toMatchObject({ name: "Bina", rank: 2, quotes: 1, pushed: 1, follow_ups: 1 });
  });

  it("pages and searches by name, keeping the overall rank", async () => {
    const first = await board(MANAGER, { p_limit: 2 });
    expect(first.rows.map((r) => r.name)).toEqual(["Anil", "Bina"]);
    expect(first.me).toBeNull();
    const next = await board(MANAGER, { p_limit: 2, p_offset: 2 });
    expect(next.rows.map((r) => r.name)).toEqual(["Chirag", "Divya"]);
    const found = await board(MANAGER, { p_query: "  DIV " });
    expect(found).toMatchObject({ people: 4, matches: 1, rows: [{ name: "Divya", rank: 3 }] });
  });

  it("ranks one desk on its own and counts people per desk", async () => {
    await db.query(`update public.profiles set desk = 'lead_desk' where id in ($1, $2)`, [ANIL, CHIRAG]);
    await db.query(`update public.profiles set desk = 'qualification' where id = $1`, [BINA]);
    const all = await board(BINA);
    expect(all.desks).toEqual([
      { desk: "lead_desk", people: 2 },
      { desk: "qualification", people: 1 },
    ]);
    const bde1 = await board(BINA, { p_desk: "lead_desk" });
    expect(bde1.people).toBe(2);
    expect(bde1.rows.map((r) => [r.rank, r.name])).toEqual([
      [1, "Anil"],
      [2, "Chirag"],
    ]);
    expect(bde1.me).toBeNull(); // Bina is on BDE 2
    const bde2 = await board(BINA, { p_desk: "qualification" });
    expect(bde2.me).toMatchObject({ name: "Bina", rank: 1 });
  });

  it("only counts the chosen day", async () => {
    const yesterday = (await db.query<{ d: string }>(`select to_char((now() at time zone 'Asia/Kolkata')::date - 2, 'YYYY-MM-DD') d`)).rows[0].d;
    const res = await board(ANIL, { p_day: yesterday });
    expect(res.me).toMatchObject({ points: 3, calls: 1, connected: 1 });
  });
});
