"use client";

import { ChevronDown, RefreshCw, Trophy } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { loadLeaderboard } from "@/actions/leaderboard";
import { SearchInput } from "@/components/leads/search-input";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { formatTime } from "@/lib/domain/format";
import { BOARD_PAGE, POINT_LABELS, activityLine, type Board, type BoardRow } from "@/lib/domain/leaderboard";
import { phaseShort, type Phase } from "@/lib/domain/stages";
import { cn } from "@/lib/utils";

const REFRESH_MS = 60_000;

/**
 * The server renders the top 10. "Show more" and search fetch one page at a time through a
 * rate-limited action (search is debounced in the input); today's board refreshes what's on
 * screen once a minute while the tab is visible.
 */
export function Leaderboard({
  day,
  desk,
  isToday,
  initial,
  userId,
}: {
  day: string;
  desk: Phase | null;
  isToday: boolean;
  initial: Board;
  userId: string;
}) {
  const [board, setBoard] = useState(initial);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState<"search" | "more" | "refresh" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState(() => new Date());
  // Bumped on every search/refresh, so an older in-flight response is dropped.
  const seq = useRef(0);
  // Latest values for the refresh timer, without restarting it on every change.
  const shown = useRef(board.rows.length);
  const queryRef = useRef(query);
  const updatedAtRef = useRef(0);
  useEffect(() => {
    shown.current = board.rows.length;
    queryRef.current = query;
    updatedAtRef.current = updatedAt.getTime();
  });

  async function search(q: string) {
    const mine = ++seq.current;
    setQuery(q);
    setError(null);
    setLoading("search");
    const res = await loadLeaderboard({ day, desk, query: q || undefined });
    if (mine !== seq.current) return;
    setLoading(null);
    if (!res.ok) return setError(res.message);
    setBoard(res.data);
    setUpdatedAt(new Date());
  }

  async function more() {
    const mine = seq.current;
    setLoading("more");
    setError(null);
    const res = await loadLeaderboard({ day, desk, query: query || undefined, offset: board.rows.length });
    if (mine !== seq.current) return;
    setLoading(null);
    if (!res.ok) return setError(res.message);
    setBoard((b) => ({ ...res.data, rows: [...b.rows, ...res.data.rows] }));
  }

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    setLoading("refresh");
    const res = await loadLeaderboard({
      day,
      desk,
      query: queryRef.current || undefined,
      limit: Math.min(Math.max(shown.current, BOARD_PAGE), 50),
    });
    if (mine !== seq.current) return;
    setLoading(null);
    if (!res.ok) return setError(res.message);
    setError(null);
    setBoard(res.data);
    setUpdatedAt(new Date());
  }, [day, desk]);

  useEffect(() => {
    if (!isToday) return;
    const tick = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const id = window.setInterval(tick, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - updatedAtRef.current > REFRESH_MS) void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [isToday, refresh]);

  const rest = board.matches - board.rows.length;

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px] xl:grid-rows-[auto_1fr] [&>*]:min-w-0">
      {board.me ? <MyPlace me={board.me} people={board.people} className="xl:col-start-2 xl:row-start-1" /> : null}

      <Card className="xl:col-start-1 xl:row-span-2 xl:row-start-1 xl:self-start">
        <CardHeader
          title={`${board.people} ${desk ? `on ${phaseShort(desk)}` : "salespeople"}`}
          description={`Updated ${formatTime(updatedAt)}`}
          action={
            <Button variant="ghost" size="sm" onClick={() => void refresh()} loading={loading === "refresh"} disabled={loading !== null}>
              {loading === "refresh" ? null : <RefreshCw />} Refresh
            </Button>
          }
        />
        <CardBody className="px-2 sm:px-3">
          {board.people > BOARD_PAGE ? (
            <div className="mb-3 flex px-1">
              <SearchInput defaultValue="" onSearch={search} label="Search salespeople" placeholder="Search by name" />
            </div>
          ) : null}
          {error ? (
            <p role="alert" className="mb-2 px-2 text-sm text-danger">
              {error}
            </p>
          ) : null}
          {board.rows.length ? <ColumnHeads /> : null}
          {board.rows.length ? (
            <ol aria-busy={loading === "search"} className={cn("flex flex-col transition-opacity", loading === "search" && "opacity-50")}>
              {board.rows.map((r) => (
                <PersonRow key={r.person_id} row={r} me={r.person_id === userId} />
              ))}
            </ol>
          ) : (
            <p className="px-2 py-6 text-center text-sm text-fg-muted">{query ? `No one called “${query}”.` : desk ? `No one is on ${phaseShort(desk)} yet.` : "No salespeople yet."}</p>
          )}
          {rest > 0 ? (
            <Button
              variant="ghost"
              className="mt-1 w-full"
              onClick={() => void more()}
              loading={loading === "more"}
              disabled={loading !== null}
            >
              {loading === "more" ? null : <ChevronDown />} Show {Math.min(rest, BOARD_PAGE)} more
              <span className="text-fg-subtle">· {rest} left</span>
            </Button>
          ) : null}
        </CardBody>
      </Card>

      <Card className={cn("xl:col-start-2 xl:self-start", board.me ? "xl:row-start-2" : "xl:row-start-1")}>
        <CardHeader title="How points work" description="Counted for the day shown, in IST." />
        <CardBody>
          <ul className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2 xl:grid-cols-1">
            {POINT_LABELS.map(([key, label]) => (
              <li key={key} className="flex justify-between gap-3">
                <span className="text-fg-muted">{label}</span>
                <span className="tabular font-medium">+{board.points[key]}</span>
              </li>
            ))}
          </ul>
        </CardBody>
      </Card>
    </div>
  );
}

const MEDALS = ["text-[#d4a017]", "text-[#a8a9ad]", "text-[#cd7f32]"];

function RankBadge({ rank, points }: { rank: number; points: number }) {
  if (rank <= 3 && points > 0) {
    return (
      <span className="flex size-9 shrink-0 items-center justify-center" aria-label={`Rank ${rank}`}>
        <Trophy className={cn("size-5", MEDALS[rank - 1])} />
      </span>
    );
  }
  return <span className="tabular flex size-9 shrink-0 items-center justify-center text-sm font-semibold text-fg-muted">{rank}</span>;
}

/** Rank · name · (md+: one column per activity) · points. */
const ROW_GRID = "grid grid-cols-[36px_minmax(0,1fr)_auto] items-center gap-x-3 md:grid-cols-[36px_minmax(0,1fr)_repeat(6,64px)_80px]";

const COLUMNS: [keyof BoardRow, string][] = [
  ["calls", "Calls"],
  ["connected", "Connected"],
  ["follow_ups", "Follow-ups"],
  ["pushed", "Pushed"],
  ["quotes", "Quotes"],
  ["bookings", "Bookings"],
];

function ColumnHeads() {
  return (
    <div aria-hidden className={cn(ROW_GRID, "hidden px-2 pb-1.5 text-xs text-fg-muted md:grid")}>
      <span className="text-center">#</span>
      <span>Name</span>
      {COLUMNS.map(([key, label]) => (
        <span key={key} className="truncate text-right">
          {label}
        </span>
      ))}
      <span className="text-right">Points</span>
    </div>
  );
}

function PersonRow({ row, me }: { row: BoardRow; me: boolean }) {
  return (
    <li className={cn(ROW_GRID, "rounded-xl px-2 py-2.5", me && "bg-subtle")}>
      <RankBadge rank={row.rank} points={row.points} />
      <div className="min-w-0">
        <p className="truncate text-[15px] font-medium">
          {row.name}
          {me ? <span className="ml-1.5 text-xs font-normal text-fg-muted">(you)</span> : null}
        </p>
        <p className="truncate text-xs text-fg-subtle">
          {row.desk ? phaseShort(row.desk) : null}
          <span className="md:hidden">
            {row.desk ? " · " : ""}
            {activityLine(row)}
          </span>
        </p>
      </div>
      {COLUMNS.map(([key, label]) => {
        const n = row[key] as number;
        return (
          <span key={key} className={cn("tabular hidden text-right text-sm md:block", n ? "" : "text-fg-subtle")}>
            <span className="sr-only">{label}: </span>
            {n || "–"}
          </span>
        );
      })}
      <span className="tabular text-right text-[15px] font-semibold">
        {row.points.toLocaleString("en-IN")}
        <span className="ml-1 text-xs font-normal text-fg-muted">pts</span>
      </span>
    </li>
  );
}

function MyPlace({ me, people, className }: { me: BoardRow; people: number; className?: string }) {
  return (
    <div className={cn("flex items-center gap-4 rounded-2xl border border-line bg-surface px-4 py-3.5 xl:self-start", className)}>
      <div className="flex size-12 shrink-0 items-center justify-center rounded-full bg-subtle">
        <span className="tabular text-lg font-semibold">#{me.rank}</span>
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm text-fg-muted">Your place · of {people}</p>
        <p className="truncate text-[13px] text-fg-subtle">{activityLine(me)}</p>
      </div>
      <p className="tabular text-2xl font-semibold">
        {me.points.toLocaleString("en-IN")}
        <span className="ml-1 text-sm font-normal text-fg-muted">pts</span>
      </p>
    </div>
  );
}
