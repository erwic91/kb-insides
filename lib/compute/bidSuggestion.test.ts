import { describe, it, expect } from "vitest";
import { suggestBid } from "./bidSuggestion";

const M = 1_000_000;
// Aufschläge 0 % … 20 % auf 10 Mio
const buys = Array.from({ length: 21 }, (_, i) => ({
  price: 10 * M * (1 + i / 100),
  marketValue: 10 * M,
}));
const target = { marketValue: 10 * M, floor: 10 * M, myMaxBid: 50 * M, topRivalMaxBid: 40 * M };

describe("suggestBid", () => {
  it("knapp = Median, sicher = oberes Viertel der Aufschläge", () => {
    const s = suggestBid(buys.slice(0, 20), target)!;
    expect(s.close).toBe(10_950_000);
    expect(s.safe).toBe(11_425_000);
    expect(s.beatsAll).toBe(false);
  });

  it("bietet nie mehr als den stärksten Gegner plus 1 €", () => {
    const s = suggestBid(buys, { ...target, topRivalMaxBid: 10_500_000 })!;
    expect(s.safe).toBe(10_500_001);
    expect(s.beatsAll).toBe(true);
  });

  it("unterschreitet das Mindestgebot nicht", () => {
    const s = suggestBid(buys, { ...target, floor: 13 * M })!;
    expect(s.close).toBe(13 * M);
  });

  it("markiert Beträge über dem eigenen Limit", () => {
    const s = suggestBid(buys.slice(0, 20), { ...target, myMaxBid: 11 * M })!;
    expect(s.closeAffordable).toBe(true);
    expect(s.safeAffordable).toBe(false);
  });

  it("ignoriert Startkader (0 €) und zu unähnliche Marktwerte", () => {
    const free = buys.map((b) => ({ ...b, price: 0 }));
    const far = buys.map((b) => ({ price: b.price / 10, marketValue: M }));
    expect(suggestBid([...free, ...far], target)).toBeNull();
  });
});
