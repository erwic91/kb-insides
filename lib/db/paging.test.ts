import { describe, it, expect } from "vitest";
import { fetchAllRows } from "./paging";

describe("fetchAllRows", () => {
  it("liest über die 1000-Zeilen-Grenze hinaus", async () => {
    const all = Array.from({ length: 2707 }, (_, i) => i);
    const rows = await fetchAllRows<number>(async (from, to) => ({
      data: all.slice(from, to + 1),
      error: null,
    }));
    expect(rows).toEqual(all);
  });
});
