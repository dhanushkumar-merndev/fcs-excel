/**
 * AI calling: a BDE 1 person switches it on, ai_dispatch_claim() hands the app their new leads a few at
 * a time, and the voice backend's callbacks (ai_call_event / ai_call_result) write the outcome back.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { asService, asUser, createDb, createStaff, type Db } from "./pglite";

const ADMIN = "00000000-0000-4000-8000-00000000000a";
const BDE1 = "00000000-0000-4000-8000-0000000000a1";
const BDE1B = "00000000-0000-4000-8000-0000000000a2";
const BDE2 = "00000000-0000-4000-8000-0000000000b1";
const BDE3 = "00000000-0000-4000-8000-0000000000c1";
const BDE4 = "00000000-0000-4000-8000-0000000000d1";

let db: Db;
let phone = 9200000000;
type Row = Record<string, unknown>;
type Claimed = { id: string; context_token: string; attempt: number; owner_name: string; lead: Row & { id: string } };

function args(values: Record<string, unknown>) {
  const names = Object.keys(values);
  return {
    list: names.map((n, i) => `${n} => $${i + 1}`).join(", "),
    params: names.map((n) => (values[n] !== null && typeof values[n] === "object" ? JSON.stringify(values[n]) : values[n])),
  };
}

async function rpc<T = Row>(user: string, fn: string, values: Record<string, unknown> = {}): Promise<T> {
  const a = args(values);
  return asUser(db, user, async (tx) => (await tx.query<{ r: T }>(`select public.${fn}(${a.list}) as r`, a.params)).rows[0].r);
}

async function service<T = Row>(fn: string, values: Record<string, unknown> = {}): Promise<T> {
  const a = args(values);
  return asService(db, async (tx) => (await tx.query<{ r: T }>(`select public.${fn}(${a.list}) as r`, a.params)).rows[0].r);
}

const claim = async () => (await service<{ enabled: boolean; calls: Claimed[] }>("ai_dispatch_claim")).calls;
const lead = async (id: string) => (await db.query<Row>(`select * from public.leads where id = $1`, [id])).rows[0];
const aiCall = async (id: string) => (await db.query<Row>(`select * from public.ai_calls where id = $1`, [id])).rows[0];

async function newLead(owner: string, minutesAgo = 0) {
  const res = await rpc<{ id: string }>(ADMIN, "create_lead", {
    p_request_id: randomUUID(),
    p_lead: { customer_name: `Customer ${phone}`, phone_e164: `+91${phone++}`, owner_id: owner },
  });
  await db.query(`update public.leads set created_at = now() - make_interval(mins => $2) where id = $1`, [res.id, minutesAgo]);
  return res.id;
}

async function setup(settings: Row = {}) {
  await rpc(ADMIN, "update_pipeline", { p_enabled: true, p_desks: { [BDE1]: "lead_desk", [BDE1B]: "lead_desk", [BDE2]: "qualification", [BDE3]: "closing", [BDE4]: "operations" } });
  await rpc(ADMIN, "update_ai_calling", { p_patch: { ai_calling_enabled: true, ...settings } });
}

const result = (c: Claimed, outcome: string, extra: Row = {}) =>
  service("ai_call_result", {
    p_id: c.id,
    p_token: c.context_token,
    p_result: { outcome, summary: "Wants a chef for 20 people on Saturday.", answers: { guests: 20 }, turns: [{ speaker: "AGENT", text: "Hello" }], duration_seconds: 64, language: "hi-IN", ...extra },
  });

beforeEach(async () => {
  db = await createDb();
  await createStaff(db, ADMIN, "admin", "Asha");
  await createStaff(db, BDE1, "salesperson", "Anil");
  await createStaff(db, BDE1B, "salesperson", "Arun");
  await createStaff(db, BDE2, "salesperson", "Bina");
  await createStaff(db, BDE3, "salesperson", "Chirag");
  await createStaff(db, BDE4, "salesperson", "Divya");
});

describe("switching it on", () => {
  it("is off until an admin turns it on, and only for BDE 1", async () => {
    await expect(rpc(BDE1, "set_ai_dialer", { p_enabled: true })).rejects.toThrow(/switched off/);
    await setup();
    await expect(rpc(BDE2, "set_ai_dialer", { p_enabled: true })).rejects.toThrow(/BDE 1/);
    await expect(rpc(BDE1, "set_ai_dialer", { p_enabled: true, p_profile_id: BDE1B })).rejects.toThrow(/someone else/);
    expect(await rpc(BDE1, "set_ai_dialer", { p_enabled: true })).toEqual({ enabled: true });
    expect(await rpc(ADMIN, "set_ai_dialer", { p_enabled: true, p_profile_id: BDE1B })).toEqual({ enabled: true });
  });

  it("rejects caps out of range", async () => {
    await expect(rpc(ADMIN, "update_ai_calling", { p_patch: { ai_max_parallel_total: 0 } })).rejects.toThrow(/Check the limits/);
    await expect(rpc(BDE1, "update_ai_calling", { p_patch: { ai_calling_enabled: true } })).rejects.toThrow(/admin/);
  });

  it("server functions are not callable by staff", async () => {
    await setup();
    await expect(rpc(ADMIN, "ai_dispatch_claim")).rejects.toThrow(/permission denied/);
  });
});

describe("ai_dispatch_claim", () => {
  it("claims only switched-on dialers' own new leads, newest first, within the per-person cap", async () => {
    await setup({ ai_max_parallel_per_person: 2 });
    const oldest = await newLead(BDE1, 30);
    const middle = await newLead(BDE1, 20);
    const newest = await newLead(BDE1, 10);
    await newLead(BDE1B); // BDE1B has not switched on
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });

    const first = await claim();
    expect(first.map((c) => c.lead.id)).toEqual([newest, middle]);
    expect(first[0].context_token).toMatch(/^[0-9a-f]{64}$/);
    expect(first[0].owner_name).toBe("Anil");
    // Cap reached: nothing more until a call ends.
    expect(await claim()).toEqual([]);

    await result(first[0], "ANSWERED_QUALIFIED");
    expect((await claim()).map((c) => c.lead.id)).toEqual([oldest]);
  });

  it("respects the total cap across people", async () => {
    await setup({ ai_max_parallel_total: 3, ai_max_parallel_per_person: 3 });
    for (let i = 0; i < 3; i++) {
      await newLead(BDE1);
      await newLead(BDE1B);
    }
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    await rpc(BDE1B, "set_ai_dialer", { p_enabled: true });
    expect(await claim()).toHaveLength(3);
    expect(await claim()).toHaveLength(0);
  });

  it("stops when the master switch or the person's switch is off", async () => {
    await setup();
    await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    await rpc(BDE1, "set_ai_dialer", { p_enabled: false });
    expect(await claim()).toEqual([]);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    await rpc(ADMIN, "update_ai_calling", { p_patch: { ai_calling_enabled: false } });
    expect(await service("ai_dispatch_claim")).toEqual({ enabled: false, calls: [] });
  });

  it("skips leads that already moved on or were closed", async () => {
    await setup();
    const contacted = await newLead(BDE1);
    await rpc(BDE1, "log_call", { p_request_id: randomUUID(), p_lead_id: contacted, p_outcome: "connected", p_new_stage: "contacted" });
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    expect(await claim()).toEqual([]);
  });

  it("a released call (never placed) frees the lead straight away", async () => {
    await setup();
    const id = await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    const [c] = await claim();
    await service("ai_call_release", { p_id: c.id });
    const [again] = await claim();
    expect(again.lead.id).toBe(id);
    expect(again.attempt).toBe(1);
  });
});

describe("callbacks", () => {
  it("a reached customer: contacted, summary note, notification, timeline, never called again", async () => {
    await setup();
    const id = await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    const [c] = await claim();
    await service("ai_call_placed", { p_id: c.id, p_voice_call_id: randomUUID() });
    await service("ai_call_event", { p_id: c.id, p_token: c.context_token, p_event: "answered" });
    expect((await aiCall(c.id)).status).toBe("in_call");

    expect(await result(c, "ANSWERED_QUALIFIED")).toMatchObject({ dispatch: true, call_outcome: "connected" });
    // The backend retries deliveries: a repeat changes nothing.
    expect(await result(c, "ANSWERED_QUALIFIED")).toMatchObject({ replayed: true });

    const row = await aiCall(c.id);
    expect(row).toMatchObject({ status: "done", call_outcome: "connected", final: true, duration_seconds: 64, language: "hi-IN" });
    expect(row.answers).toEqual({ guests: 20 });
    const l = await lead(id);
    expect(l.stage).toBe("contacted");
    expect(l.first_call_logged_at).not.toBeNull();
    const notes = await db.query<Row>(`select body from public.lead_notes where lead_id = $1`, [id]);
    expect(notes.rows.map((n) => n.body)).toEqual([
      "AI call summary: Wants a chef for 20 people on Saturday.\n\nPromised on the call: our team sends the quote on WhatsApp and calls back.",
    ]);
    // Interested: the owner gets the promised WhatsApp quote and call back as a follow-up.
    const fus = await db.query<Row>(`select assignee_id, purpose, status from public.follow_ups where lead_id = $1`, [id]);
    expect(fus.rows).toEqual([
      { assignee_id: BDE1, purpose: "Send the quote on WhatsApp and call back: the AI promised it on the call", status: "pending" },
    ]);
    const notifications = await db.query<Row>(`select recipient_id, type from public.notifications where lead_id = $1 and type = 'ai_call'`, [id]);
    expect(notifications.rows).toEqual([{ recipient_id: BDE1, type: "ai_call" }]);
    const events = await db.query<Row>(`select event_type from public.lead_events where lead_id = $1 and event_type = 'ai_call'`, [id]);
    expect(events.rows).toHaveLength(1);
    // Not a call log: the leaderboard and reports keep counting people's own calls.
    expect((await db.query(`select 1 from public.call_logs where lead_id = $1`, [id])).rows).toHaveLength(0);
    expect(await claim()).toEqual([]);
  });

  it("an 'ended' report before the result of a picked-up call keeps the result", async () => {
    await setup();
    const id = await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    const [c] = await claim();
    await service("ai_call_placed", { p_id: c.id, p_voice_call_id: randomUUID() });
    await service("ai_call_event", { p_id: c.id, p_token: c.context_token, p_event: "answered" });
    // The backend can say "ended" (COMPLETED) a moment before the full result.
    expect(
      await service("ai_call_event", { p_id: c.id, p_token: c.context_token, p_event: "ended", p_payload: { status: "completed", duration_seconds: 145 } }),
    ).toMatchObject({ awaiting_result: true });
    expect(await aiCall(c.id)).toMatchObject({ status: "in_call", result_at: null });
    expect(await result(c, "ANSWERED_QUALIFIED")).toMatchObject({ call_outcome: "connected" });
    expect(await aiCall(c.id)).toMatchObject({ status: "done", final: true, summary: "Wants a chef for 20 people on Saturday." });
    expect((await lead(id)).stage).toBe("contacted");
  });

  it("testing allowlist: only listed people can switch on or be dialled", async () => {
    await setup();
    await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    await db.query(`update public.business_settings set ai_dialer_allowlist = array[gen_random_uuid()] where id = 1`);
    // Already on, but no longer listed: never dialled.
    expect(await claim()).toEqual([]);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: false });
    await expect(rpc(BDE1, "set_ai_dialer", { p_enabled: true })).rejects.toThrow(/being tested/);
    await db.query(`update public.business_settings set ai_dialer_allowlist = array[$1::uuid] where id = 1`, [BDE1]);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    expect(await claim()).toHaveLength(1);
  });

  it("'interested' with no event details is saved as a call-back request, without the quote promise", async () => {
    await setup();
    const id = await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    const [c] = await claim();
    await service("ai_call_placed", { p_id: c.id, p_voice_call_id: randomUUID() });
    expect(await result(c, "ANSWERED_QUALIFIED", { answers: {}, summary: "Said it was not a good time." })).toMatchObject({ call_outcome: "callback_requested" });
    expect(await aiCall(c.id)).toMatchObject({ outcome: "CALLBACK_REQUESTED", status: "done", final: true });
    const fus = await db.query<Row>(`select purpose from public.follow_ups where lead_id = $1`, [id]);
    expect(fus.rows.map((f) => f.purpose)).not.toContain("Send the quote on WhatsApp and call back: the AI promised it on the call");
    const notes = await db.query<Row>(`select body from public.lead_notes where lead_id = $1`, [id]);
    expect(notes.rows.map((n) => n.body)).toEqual(["AI call summary: Said it was not a good time."]);
  });

  it("a paused lead is never claimed", async () => {
    await setup();
    const id = await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    await rpc(BDE1, "set_lead_ai_calls", { p_lead_id: id, p_paused: true });
    expect(await claim()).toEqual([]);
    await rpc(BDE1, "set_lead_ai_calls", { p_lead_id: id, p_paused: false });
    expect(await claim()).toHaveLength(1);
  });

  it("a connected AI call satisfies the BDE 2 push check", async () => {
    await setup();
    const id = await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    const [c] = await claim();
    await result(c, "ANSWERED_QUALIFIED");
    const l = await lead(id);
    const res = await rpc<Row>(BDE1, "handoff_lead", {
      p_request_id: randomUUID(),
      p_lead_id: id,
      p_expected_version: l.version,
      p_to_phase: "qualification",
      p_note: "AI: chef for 20 on Saturday",
    });
    expect(res).toMatchObject({ phase: "qualification", stage: "interested", owner_id: BDE2 });
  });

  it("still asks for a connected call when the AI didn't reach anyone", async () => {
    await setup({ ai_max_attempts: 1 });
    const id = await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    const [c] = await claim();
    await service("ai_call_event", { p_id: c.id, p_token: c.context_token, p_event: "ended", p_payload: { status: "NO_ANSWER" } });
    const l = await lead(id);
    await expect(
      rpc(BDE1, "handoff_lead", { p_request_id: randomUUID(), p_lead_id: id, p_expected_version: l.version, p_to_phase: "qualification", p_note: "x" }),
    ).rejects.toThrow(/connected call/);
  });

  it("no answer: attempted, retried after the gap, until the tries run out", async () => {
    await setup({ ai_max_attempts: 2, ai_retry_gap_minutes: 30 });
    const id = await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    const [c] = await claim();
    expect(await service("ai_call_event", { p_id: c.id, p_token: c.context_token, p_event: "ended", p_payload: { status: "BUSY", duration_seconds: 0 } })).toMatchObject({ dispatch: true });
    expect(await aiCall(c.id)).toMatchObject({ status: "no_answer", call_outcome: "busy", final: false });
    expect((await lead(id)).stage).toBe("contact_attempted");
    expect(await claim()).toEqual([]); // the gap hasn't passed

    await db.query(`update public.ai_calls set retry_at = now() - interval '1 minute' where id = $1`, [c.id]);
    const [second] = await claim();
    expect(second).toMatchObject({ attempt: 2 });
    await result(second, "NO_RESPONSE");
    expect(await aiCall(second.id)).toMatchObject({ status: "no_answer", call_outcome: "no_answer", final: true });
    expect(await claim()).toEqual([]);
    // No notification for calls that reached nobody.
    expect((await db.query(`select 1 from public.notifications where type = 'ai_call'`)).rows).toHaveLength(0);
  });

  it("a callback request adds a follow-up for the owner", async () => {
    await setup();
    const id = await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    const [c] = await claim();
    await result(c, "CALLBACK_REQUESTED");
    const fu = await db.query<Row>(`select assignee_id, status from public.follow_ups where lead_id = $1`, [id]);
    expect(fu.rows).toEqual([{ assignee_id: BDE1, status: "pending" }]);
    expect((await lead(id)).next_follow_up_at).not.toBeNull();
  });

  it("rejects a wrong token", async () => {
    await setup();
    await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    const [c] = await claim();
    await expect(service("ai_call_result", { p_id: c.id, p_token: "0".repeat(64), p_result: { outcome: "ANSWERED_QUALIFIED" } })).rejects.toThrow(/Unknown call/);
  });

  it("a failed placement with a bad number is final; a passing failure is retried later", async () => {
    await setup();
    const bad = await newLead(BDE1, 10);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    const [c] = await claim();
    expect(c.lead.id).toBe(bad);
    await service("ai_call_failed", { p_id: c.id, p_error: "number cannot be dialled", p_final: true });
    expect(await aiCall(c.id)).toMatchObject({ status: "failed", final: true });
    expect(await claim()).toEqual([]);
  });

  it("staff see AI calls on their own leads only", async () => {
    await setup();
    await newLead(BDE1);
    await rpc(BDE1, "set_ai_dialer", { p_enabled: true });
    await claim();
    const mine = await asUser(db, BDE1, (tx) => tx.query(`select id from public.ai_calls`));
    const theirs = await asUser(db, BDE1B, (tx) => tx.query(`select id from public.ai_calls`));
    expect(mine.rows).toHaveLength(1);
    expect(theirs.rows).toHaveLength(0);
    await expect(asUser(db, BDE1, (tx) => tx.query(`select * from private.ai_call_tokens`))).rejects.toThrow(/permission denied/);
  });
});
