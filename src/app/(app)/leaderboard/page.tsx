import type { Metadata } from "next";
import { Suspense } from "react";
import { Leaderboard } from "@/components/leaderboard/leaderboard";
import { PageContainer, PageHeader } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/card";
import { Input } from "@/components/ui/field";
import { getCurrentStaff } from "@/lib/auth/dal";
import { addDays, formatCalendarDate, todayIST } from "@/lib/domain/format";
import { getLeaderboard } from "@/lib/leads/queries";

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
  const board = await getLeaderboard(day);
  const isToday = day === today;

  return (
    <>
      <PageHeader
        title="Leaderboard"
        description={isToday ? "Today's points · updates every minute" : `Points for ${formatCalendarDate(day)}`}
        actions={
          <form className="flex items-center gap-1.5" action="/leaderboard">
            <a
              href={`/leaderboard?day=${addDays(day, -1)}`}
              className="rounded-lg px-2 py-1 text-sm text-fg-muted hover:bg-hover hover:text-fg"
              aria-label="Previous day"
            >
              ‹
            </a>
            <Input type="date" name="day" defaultValue={day} max={today} aria-label="Day" className="w-40" />
            {isToday ? null : (
              <a
                href={`/leaderboard?day=${addDays(day, 1)}`}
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
        <Leaderboard key={day} day={day} isToday={isToday} initial={board} userId={staff.id} />
      ) : (
        <p className="rounded-2xl border border-line p-6 text-center text-sm text-fg-muted">
          The leaderboard needs a database update before it can show points. Ask an admin to run the latest migration.
        </p>
      )}
    </>
  );
}
