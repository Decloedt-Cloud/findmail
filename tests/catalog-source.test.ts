import { describe, expect, it } from "vitest";
import { resolveCatalogSource } from "@/lib/youtube/catalog-source";

describe("catalog source", () => {
  const both = { youtube: true, invidious: true };

  it("stays on YouTube until an admin chooses Invidious", () => {
    expect(resolveCatalogSource(null, both)).toBe("youtube");
    expect(resolveCatalogSource("youtube", both)).toBe("youtube");
    expect(resolveCatalogSource("invidious", both)).toBe("invidious");
  });

  it("ignores a saved source whose provider is not configured", () => {
    expect(resolveCatalogSource("invidious", { youtube: true, invidious: false })).toBe("youtube");
    expect(resolveCatalogSource("invidious", { youtube: false, invidious: true })).toBe("invidious");
  });
});
