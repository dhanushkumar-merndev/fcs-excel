import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { Leaderboard } from "@/components/leaderboard/leaderboard";
import { PageContainer, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/card";
import { Input } from "@/components/ui/field";
import { getCurrentStaff } from "@/lib/auth/dal";
import { addDays, formatCalendarDate, todayIST } from "@/lib/domain/format";
import { PHASES, type Phase } from "@/lib/domain/stages";
import { getLeaderboard } from "@/lib/leads/queries";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Leaderboard" };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export default function LeaderboardPage(props: PageProps<"/leaderboard">) {
  return (
    <PageContainer className="max-w-3xl">
      <Suspense
        fallback={
          <div>
            <Skeleton className="mb-2 h-8 w-48" />
            <Skeleton className="mb-5 h-5 w-64" />
            <Skeleton className="mb-4 h-28 w-full rounded-2xl" />
            <Skeleton className="h-96 w-full rounded-2xl" />
            <span className="sr-only" role="status">
              Loading leaderboard…
            </span>
          </div>
        }
      >
        <Content searchParams={props.searchParams} />
      </Suspense>
    </PageContainer>
  );
}

async function Content({ searchParams }: { searchParams: PageProps<"/leaderboard">["searchParams"] }) {
  const [staff, sp] = await Promise.all([getCurrentStaff(), searchParams]);
  const today = todayIST();
  const day = typeof sp.day === "string" && DAY.test(sp.day) && sp.day <= today ? sp.day : today;
  const desk = PHASES.find((p) => p.value === sp.desk)?.value ?? null;
  const board = await getLeaderboard(day, { desk });
  const isToday = day === today;
  const href = (d: Phase | null) => {
    const p = new URLSearchParams();
    if (!isToday) p.set("day", day);
    if (d) p.set("desk", d);
    const q = p.toString();
    return q ? `/leaderboard?${q}` : "/leaderboard";
  };
  const deskHref = (d: string) => `/leaderboard?day=${d}${desk ? `&desk=${desk}` : ""}`;

  return (
    <>
      <PageHeader
        title="Leaderboard"
        description={isToday ? "Today's points · updates every minute" : `Points for ${formatCalendarDate(day)}`}
        actions={
          <form className="flex items-center gap-1.5" action="/leaderboard">
            {desk ? <input type="hidden" name="desk" value={desk} /> : null}
            <a
              href={deskHref(addDays(day, -1))}
              className="rounded-lg px-2 py-1 text-sm text-fg-muted hover:bg-hover hover:text-fg"
              aria-label="Previous day"
            >
              ‹
            </a>
            <Input type="date" name="day" defaultValue={day} max={today} aria-label="Day" className="w-40" />
            {isToday ? null : (
              <a
                href={deskHref(addDays(day, 1))}
                className="rounded-lg px-2 py-1 text-sm text-fg-muted hover:bg-hover hover:text-fg"
                aria-label="Next day"
              >
                ›
              </a>
            )}
            <Button type="submit" variant="secondary" size="sm">
              Show
            </Button>
          </form>
        }
      />
      {board ? (
        <>
          <nav aria-label="Desks" className="-mx-4 mb-4 flex gap-1.5 overflow-x-auto px-4 md:mx-0 md:px-0">
            {[{ value: null, short: "All" }, ...PHASES].map((p) => {
              const count = p.value ? (board.desks.find((d) => d.desk === p.value)?.people ?? 0) : null;
              const active = desk === p.value;
              return (
                <Link
                  key={p.value ?? "all"}
                  href={href(p.value)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex h-9 shrink-0 items-center gap-2 rounded-full px-3.5 text-[13px] font-medium transition-colors",
                    active ? "bg-fg text-canvas" : "bg-subtle text-fg-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  {p.short}
                  {count !== null ? <span className={cn("tabular text-[11px]", active ? "opacity-70" : "text-fg-subtle")}>{count}</span> : null}
                </Link>
              );
            })}
          </nav>
          <Leaderboard key={`${day}-${desk ?? "all"}`} day={day} desk={desk} isToday={isToday} initial={board} userId={staff.id} />
        </>
      ) : (
        <p className="rounded-2xl border border-line p-6 text-center text-sm text-fg-muted">
          The leaderboard needs a database update before it can show points. Ask an admin to run the latest migration.
        </p>
      )}
    </>
  );
}
