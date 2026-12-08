import { describe, expect, it } from "vitest";
import type { ExistingLead } from "@/lib/import/duplicates";
import { findAllMatches, MATCH_RESULT_CAP } from "@/lib/import/prepare";

// Every phone belongs to 3 existing leads (repeat customers), so a part's response grows 3x its keys.
const leadsFor = (phone: string) =>
  [0, 1, 2].map((i) => ({ lead_id: `${phone}-${i}`, phone_e164: phone }) as unknown as ExistingLead);

describe("findAllMatches", () => {
  it("never loses leads to the API's 1,000-row response cap", async () => {
    const phones = Array.from({ length: 3000 }, (_, i) => `+9190000${String(i).padStart(5, "0")}`);
    let requests = 0;
    const capped = async (part: { phones: string[] }) => {
      requests++;
      return part.phones.flatMap(leadsFor).slice(0, MATCH_RESULT_CAP); // what Supabase does
    };
    const found = await findAllMatches({ phones, externalIds: [], rawIds: [] }, capped, 1000);
    expect(found).toHaveLength(9000);
    expect(requests).toBeGreaterThan(3); // the oversized parts were split and asked again
  });

  it("makes no request when there is nothing to look up", async () => {
    let requests = 0;
    const found = await findAllMatches({ phones: [], externalIds: [], rawIds: [] }, async () => (requests++, []));
    expect(found).toEqual([]);
    expect(requests).toBe(0);
  });
});
