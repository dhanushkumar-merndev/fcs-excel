"use client";

import { ChevronDown } from "lucide-react";
import { useRef, useState } from "react";
import { loadLossReasons } from "@/actions/targets";
import { SearchInput } from "@/components/leads/search-input";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { LOSS_PAGE, type LossReasonDesk } from "@/lib/domain/loss-reasons";
import { PHASES, type Phase } from "@/lib/domain/stages";
import { cn } from "@/lib/utils";

/**
 * "Why leads were lost": the server sends the top reasons per desk; "Show more" and search fetch
 * one page at a time (search is debounced in the input and rate-limited in the action).
 */
export function LossReasons({ initial, from, to }: { initial: LossReasonDesk[]; from: string; to: string }) {
  const [desks, setDesks] = useState(initial);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState<"search" | Phase | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped on every search, so a slow response for an older search (or its "Show more") is dropped.
  const seq = useRef(0);

  async function search(q: string) {
    const mine = ++seq.current;
    setQuery(q);
    setError(null);
    if (!q) {
      setDesks(initial);
      setLoading(null);
      return;
    }
    setLoading("search");
    const res = await loadLossReasons({ from, to, query: q });
    if (mine !== seq.current) return;
    setLoading(null);
    if (res.ok) setDesks(res.data);
    else setError(res.message);
  }

  async function more(desk: LossReasonDesk) {
    const mine = seq.current;
    setLoading(desk.desk);
    setError(null);
    const res = await loadLossReasons({ from, to, desk: desk.desk, query: query || undefined, offset: desk.rows.length });
    if (mine !== seq.current) return;
    setLoading(null);
    if (!res.ok) return setError(res.message);
    const page = res.data.find((d) => d.desk === desk.desk);
    if (!page) return;
    setDesks((all) => all.map((d) => (d.desk === desk.desk ? { ...page, rows: [...d.rows, ...page.rows] } : d)));
  }

  if (!initial.length) return null;
  const byDesk = new Map(desks.map((d) => [d.desk, d]));
  const searchable = initial.some((d) => d.reasons > LOSS_PAGE);

  return (
    <Card>
      <CardHeader title="Why leads were lost" description="By the desk where they closed, most common first. Check these to keep qualification honest." />
      <CardBody>
        {searchable ? (
          <div className="mb-4 flex">
            <SearchInput defaultValue="" onSearch={search} label="Search loss reasons" placeholder="Search reasons, e.g. price, not answering" />
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="mb-3 text-sm text-danger">
            {error}
          </p>
        ) : null}
        <div
          aria-busy={loading === "search"}
          className={cn("grid gap-x-8 gap-y-6 transition-opacity sm:grid-cols-2 xl:grid-cols-4", loading === "search" && "opacity-50")}
        >
          {PHASES.map((p) => {
            const desk = byDesk.get(p.value);
            if (!desk) return null;
            const rest = desk.matches - desk.rows.length;
            return (
              <div key={p.value} className="min-w-0">
                <p className="mb-1.5 flex items-baseline justify-between gap-3 text-sm font-semibold">
                  {p.label}
                  <span className="tabular text-xs font-normal text-fg-muted">
                    {desk.lost} lost · {desk.reasons} reasons
                  </span>
                </p>
                {desk.rows.length ? (
                  <ul className="flex flex-col gap-1 text-sm">
                    {desk.rows.map((r) => (
                      <li key={r.reason} className="flex justify-between gap-3">
                        <span className="min-w-0 truncate" title={r.reason}>
                          {r.reason}
                        </span>
                        <span className="tabular text-fg-muted">{r.leads}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-fg-subtle">No reason matches “{query}”.</p>
                )}
                {rest > 0 ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-1.5 -ml-3"
                    loading={loading === p.value}
                    disabled={loading !== null}
                    onClick={() => more(desk)}
                  >
                    {loading === p.value ? null : <ChevronDown />} Show {Math.min(rest, LOSS_PAGE)} more
                    <span className="text-fg-subtle">· {rest} left</span>
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
      </CardBody>
    </Card>
  );
}
