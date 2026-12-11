/**
 * Fills occasion, guest range and event date on leads whose form answers were synced before the
 * column mapper knew the form's headers. The answers are re-read from leads.source_raw with the
 * same mapper and normaliser a new sync uses. Only empty fields are filled: nothing a person
 * already entered is overwritten.
 *   pnpm tsx scripts/backfill-event-details.ts --target live            # dry run
 *   pnpm tsx scripts/backfill-event-details.ts --target live --apply    # write
 * Prints counts and answer values only — no names or phone numbers.
 */
import { createClient } from "@supabase/supabase-js";
import type { RawCell } from "../src/lib/import/cells";
import { normalizeRow } from "../src/lib/import/normalize";
import { autoMapHeaders } from "../src/lib/import/template";
import { projectKeys } from "./supabase/keys";
import { parseTarget, projectRef } from "./supabase/mgmt";

// Forms whose questions the mapper missed until it learnt these headers.
const FORM_HEADERS = ["what_is_the_occasion?", "how_many_guests_are_you_expecting?", "when_is_your_event?", "when_is_your_event?_pls_mention_the_date_"];

type Lead = {
  id: string;
  source_raw: Record<string, unknown> | null;
  occasion_code: string | null;
  guest_range: string | null;
  event_date: string | null;
  event_date_raw: string | null;
  review_flags: string[] | null;
};

const target = parseTarget(process.argv);
const apply = process.argv.includes("--apply");
const keys = await projectKeys(projectRef(target));
const db = createClient(keys.url, keys.secret, { auth: { persistSession: false, autoRefreshToken: false } });

const leads: Lead[] = [];
for (const header of FORM_HEADERS) {
  const { data, error } = await db
    .from("leads")
    .select("id, source_raw, occasion_code, guest_range, event_date, event_date_raw, review_flags")
    .not(`source_raw->>${header}`, "is", null)
    .limit(5000);
  if (error) throw new Error(`Couldn't read leads: ${error.message}`);
  for (const l of data as Lead[]) if (!leads.some((x) => x.id === l.id)) leads.push(l);
}

const counts = { leads: leads.length, occasion: 0, guests: 0, event: 0, needsReview: 0, untouched: 0, written: 0 };
const samples = { occasion: new Map<string, number>(), guests: new Map<string, number>(), event: new Map<string, number>() };
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

for (const lead of leads) {
  const raw = lead.source_raw ?? {};
  const headers = Object.keys(raw);
  const cells: Record<string, RawCell> = {};
  for (const h of headers) {
    const v = raw[h];
    cells[h] = v === null || v === undefined || v === "" ? { t: "z", v: null } : { t: "s", v: String(v) };
  }
  const row = { rowNumber: 1, cells };
  const n = normalizeRow(row, autoMapHeaders(headers, [row]), { mode: "after_created" }).lead;

  const patch: Record<string, unknown> = {};
  if (lead.occasion_code === null && n.occasion_code) {
    patch.occasion_code = n.occasion_code;
    counts.occasion++;
    bump(samples.occasion, n.occasion_code);
  }
  if (lead.guest_range === null && n.guest_range) {
    patch.guest_range = n.guest_range;
    counts.guests++;
    bump(samples.guests, n.guest_range);
  }
  if (lead.event_date === null && lead.event_date_raw === null && n.event_date_raw) {
    patch.event_date = n.event_date;
    patch.event_date_raw = n.event_date_raw;
    patch.event_date_status = n.event_date_status;
    counts.event++;
    bump(samples.event, n.event_date ? "(date) " + n.event_date : `${n.event_date_status}: ${n.event_date_raw}`);
    if (n.review_flags.includes("date_needs_review")) {
      counts.needsReview++;
      patch.review_flags = [...new Set([...(lead.review_flags ?? []), "date_needs_review"])];
    }
  }
  if (!Object.keys(patch).length) {
    counts.untouched++;
    continue;
  }
  if (!apply) continue;

  // Guard every field being filled so a value someone saved meanwhile is never overwritten.
  let q = db.from("leads").update(patch).eq("id", lead.id);
  if ("occasion_code" in patch) q = q.is("occasion_code", null);
  if ("guest_range" in patch) q = q.is("guest_range", null);
  if ("event_date_raw" in patch) q = q.is("event_date_raw", null).is("event_date", null);
  const { error } = await q;
  if (error) throw new Error(`Update failed for lead ${lead.id}: ${error.message}`);
  counts.written++;
}

const top = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v}× ${k}`);
console.log(`${apply ? "Applied" : "Dry run"} on ${target}:`, counts);
console.log("Occasion:", top(samples.occasion).join(", "));
console.log("Guests:", top(samples.guests).join(", "));
console.log("Event:", top(samples.event).slice(0, 40).join(" | "));

const { count } = await db.from("leads").select("id", { count: "exact", head: true }).is("owner_id", null).is("archived_at", null);
console.log(`Unassigned (active) leads: ${count}`);
