import type { Phase } from "./stages";

/** People shown at first, and how many each "Show more" adds. */
export const BOARD_PAGE = 10;

export type BoardPoints = { call: number; connected: number; follow_up: number; pushed: number; quote: number; booking: number };

export type BoardRow = {
  rank: number;
  person_id: string;
  name: string;
  desk: Phase | null;
  points: number;
  calls: number;
  connected: number;
  follow_ups: number;
  pushed: number;
  quotes: number;
  bookings: number;
};

export type Board = {
  /** Points per action, as the database scores them (supabase/migrations/20261122110000_leaderboard.sql). */
  points: BoardPoints;
  /** Active salespeople per desk, for the desk tabs (people with no desk are only under All). */
  desks: { desk: Phase; people: number }[];
  /** Active salespeople on the board (on the chosen desk, if any). */
  people: number;
  /** People matching the search (= people when not searching). */
  matches: number;
  /** The signed-in person's row, wherever they rank; null for managers. */
  me: BoardRow | null;
  rows: BoardRow[];
};

export type BoardQuery = { desk?: Phase | null; query?: string | null; limit?: number; offset?: number };

/** "12 calls · 5 connected · 2 quotes · 1 booking": only what they did. */
export function activityLine(r: BoardRow) {
  const part = (n: number, one: string, many = `${one}s`) => (n ? `${n} ${n === 1 ? one : many}` : null);
  return (
    [
      part(r.calls, "call"),
      part(r.connected, "connected", "connected"),
      part(r.follow_ups, "follow-up"),
      part(r.pushed, "pushed", "pushed"),
      part(r.quotes, "quote"),
      part(r.bookings, "booking"),
    ]
      .filter(Boolean)
      .join(" · ") || "No activity yet"
  );
}

export const POINT_LABELS: [keyof BoardPoints, string][] = [
  ["call", "Call logged"],
  ["connected", "Connected call (extra)"],
  ["follow_up", "Follow-up completed"],
  ["pushed", "Lead pushed to next desk"],
  ["quote", "Quotation sent"],
  ["booking", "Booking confirmed"],
];
