import { describe, expect, it } from "vitest";
import { aiOutcomeLabel, aiOutcomeTone, callFacts, EXTRACT_FIELDS, formatDuration, suggestedDetails, type AiLead } from "@/lib/voice/map";
import { signBody, verifySignature } from "@/lib/voice/signature";

const lead: AiLead = {
  id: "00000000-0000-4000-8000-000000000001",
  customer_name: "Ravi",
  phone_e164: "+919876543210",
  occasion_code: "birthday",
  menu_code: null,
  guest_range: "10-25",
  event_date: null,
  event_date_raw: "next saturday",
  event_address: null,
  service_type: null,
  budget_inr: null,
};

describe("signature", () => {
  const secret = "s".repeat(40);
  const body = '{"call_id":"x"}';
  const now = 1_764_000_000;

  it("accepts the voice backend's scheme", () => {
    // Same construction as voice-backend crates/server/src/services/crm.rs `sign`.
    expect(signBody(secret, String(now), body)).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifySignature(secret, String(now), signBody(secret, String(now), body), body, now + 10)).toBe(true);
  });

  it("rejects a changed body, a wrong secret, or an old timestamp", () => {
    const sig = signBody(secret, String(now), body);
    expect(verifySignature(secret, String(now), sig, body + " ", now)).toBe(false);
    expect(verifySignature("other".repeat(10), String(now), sig, body, now)).toBe(false);
    expect(verifySignature(secret, String(now), sig, body, now + 301)).toBe(false);
    expect(verifySignature(secret, null, sig, body, now)).toBe(false);
    expect(verifySignature(secret, "abc", sig, body, now)).toBe(false);
  });
});

describe("callFacts", () => {
  it("tells the agent what the form said and what to ask", () => {
    const text = callFacts(lead);
    expect(text).toContain("You are calling Ravi");
    expect(text).toContain("occasion: Birthday");
    expect(text).toContain('event date as they wrote it: "next saturday"');
    expect(text).toContain("guests: 10–25");
    expect(text).toContain("how many guests");
  });

  it("copes with an empty form", () => {
    expect(callFacts({ ...lead, occasion_code: null, guest_range: null, event_date_raw: null })).toContain("told us nothing");
  });
});

describe("suggestedDetails", () => {
  it("lists only what differs from the lead, as the edit form takes it", () => {
    const s = suggestedDetails(
      { occasion: "Birthday", event_date: "2026-12-12", guests: 20, location: "Indiranagar, Bengaluru", service_type: "chef_on_demand", budget: 3000, menu: "" },
      lead,
    );
    expect(s.map((x) => [x.field, x.value])).toEqual([
      ["event_date", "2026-12-12"],
      ["guest_range", "20"],
      ["event_address", "Indiranagar, Bengaluru"],
      ["service_type", "chef_on_demand"],
      ["budget_inr", "3000"],
    ]);
  });

  it("ignores values it can't use", () => {
    expect(suggestedDetails({ event_date: "Saturday", guests: "many", service_type: "party", budget: -5 }, lead)).toEqual([]);
    expect(suggestedDetails(null, lead)).toEqual([]);
  });
});

describe("labels", () => {
  it("reads outcomes in plain words", () => {
    expect(aiOutcomeLabel({ status: "done", outcome: "ANSWERED_QUALIFIED" })).toBe("Interested");
    expect(aiOutcomeLabel({ status: "no_answer", outcome: "NO_ANSWER" })).toBe("No answer");
    expect(aiOutcomeLabel({ status: "dialing", outcome: null })).toBe("Ringing");
    expect(aiOutcomeTone({ status: "done", outcome: "NOT_INTERESTED" })).toBe("bad");
    expect(aiOutcomeTone({ status: "done", outcome: "CALLBACK_REQUESTED" })).toBe("good");
    expect(formatDuration(64)).toBe("1m 04s");
    expect(formatDuration(9)).toBe("9s");
  });
});

describe("extract fields", () => {
  it("fit the voice API's limits (a longer description makes every call fail)", () => {
    for (const f of EXTRACT_FIELDS) {
      expect(f.description.length, f.key).toBeLessThanOrEqual(300);
      expect(f.label.length, f.key).toBeLessThanOrEqual(80);
      if ("options" in f) expect(f.options.length, f.key).toBeLessThanOrEqual(20);
    }
  });
});
