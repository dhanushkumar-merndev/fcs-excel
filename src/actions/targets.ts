"use server";

import { z } from "zod";
import { fromDbError, invalid, ok, type ActionResult } from "@/lib/action-result";
import { requireRole } from "@/lib/auth/dal";
import { LOSS_PAGE, type LossReasonDesk } from "@/lib/domain/loss-reasons";
import { PHASES, type Phase } from "@/lib/domain/stages";
import { getLossReasons } from "@/lib/leads/queries";
import { rateLimiter } from "@/lib/rate-limit";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const schema = z.object({
  from: day,
  to: day,
  desk: z.enum(PHASES.map((p) => p.value) as [Phase, ...Phase[]]).nullable().optional(),
  query: z.string().max(100).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
});

// Search is debounced in the browser; this catches anything that still floods (60 a minute each).
const allow = rateLimiter({ limit: 60, windowMs: 60_000 });

/** The next page of loss reasons for one desk, or the first page of every desk for a search. */
export async function loadLossReasons(input: z.input<typeof schema>): Promise<ActionResult<LossReasonDesk[]>> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) return invalid("Check the search and try again.");
  const staff = await requireRole("admin", "manager");
  if (!staff) return { ok: false, code: "forbidden", message: "You don't have permission to do that." };
  if (!allow(staff.id)) return { ok: false, code: "validation", message: "Too many searches at once. Wait a few seconds and try again." };
  const v = parsed.data;
  try {
    return ok(await getLossReasons(v.from, v.to, { desk: v.desk ?? null, query: v.query, offset: v.offset, limit: LOSS_PAGE }));
  } catch (error) {
    return fromDbError(error as Parameters<typeof fromDbError>[0]);
  }
}
