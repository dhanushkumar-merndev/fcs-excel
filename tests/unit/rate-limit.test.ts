import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { rateLimiter } = await import("@/lib/rate-limit");

describe("rateLimiter", () => {
  it("allows up to the limit per key within the window, then frees up", () => {
    const allow = rateLimiter({ limit: 2, windowMs: 1000 });
    expect([allow("a", 0), allow("a", 10), allow("a", 20)]).toEqual([true, true, false]);
    expect(allow("b", 20)).toBe(true);
    expect(allow("a", 1001)).toBe(true);
  });
});
