import { describe, expect, it } from "vitest";
import { mapPool } from "@/lib/icp/map-pool";

describe("mapPool", () => {
  it("keeps the input order and caps how many run at once", async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await mapPool([0, 1, 2, 3, 4, 5], 2, async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return item * 2;
    });
    expect(results).toEqual([0, 2, 4, 6, 8, 10]);
    expect(peak).toBe(2);
  });
});
