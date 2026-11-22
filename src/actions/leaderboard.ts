"use server";

import { z } from "zod";
import { fromDbError, invalid, ok, type ActionResult } from "@/lib/action-result";
import { getStaffOrNull } from "@/lib/auth/dal";
import { BOARD_PAGE, type Board } from "@/lib/domain/leaderboard";
import { PHASES, type Phase } from "@/lib/domain/stages";
import { getLeaderboard } from "@/lib/leads/queries";
import { rateLimiter } from "@/lib/rate-limit";

const schema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  desk: z.enum(PHASES.map((p) => p.value) as [Phase, ...Phase[]]).nullable().optional(),
  query: z.string().max(100).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
  /** Refresh reloads everything already on screen in one call (max 50). */
  limit: z.number().int().min(1).max(50).optional(),
});

// Search is debounced and refresh runs once a minute in the browser; this stops anything that still floods.
const allow = rateLimiter({ limit: 60, windowMs: 60_000 });

export async function loadLeaderboard(input: z.input<typeof schema>): Promise<ActionResult<Board>> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) return invalid("Check the search and try again.");
  const staff = await getStaffOrNull();
  if (!staff) return { ok: false, code: "unauthenticated", message: "Your session expired. Sign in again to continue." };
  if (!allow(staff.id)) return { ok: false, code: "validation", message: "Too many requests at once. Wait a few seconds and try again." };
  const v = parsed.data;
  try {
    const board = await getLeaderboard(v.day, { desk: v.desk ?? null, query: v.query, offset: v.offset, limit: v.limit ?? BOARD_PAGE });
    if (!board) return { ok: false, code: "unknown", message: "The leaderboard isn't set up in the database yet." };
    return ok(board);
  } catch (error) {
    return fromDbError(error as Parameters<typeof fromDbError>[0]);
  }
}
