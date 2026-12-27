/**
 * Gebotsvorschlag aus den echten Kaufpreisen der Liga. Reine Funktion, keine DB.
 *
 * Verglichen wird mit den 20 Käufen, deren Marktwert am nächsten liegt (höchstens
 * Faktor 3 entfernt) — bei billigen Spielern sind die Aufschläge viel höher.
 * Rückblick über drei Ligen: „knapp" (Median) hätte bei 48–53 % der Käufe
 * gereicht, „sicher" (oberes Viertel) bei 69–72 %. Unterlegene Gebote zeigt
 * Kickbase nicht, deshalb bleibt es eine Schätzung.
 */
const NEIGHBOURS = 20;
const MAX_FACTOR = 3;
export const MIN_BUYS = 8;
const STEP = 1000;

export interface LeagueBuy {
  price: number;
  /** Marktwert am Kauftag. */
  marketValue: number;
}

export interface BidSuggestion {
  close: number;
  safe: number;
  /** Anzahl der Vergleichskäufe. */
  samples: number;
  /** true = kein Gegner kann höher bieten als `safe`. */
  beatsAll: boolean;
  closeAffordable: boolean;
  safeAffordable: boolean;
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export function suggestBid(
  buys: LeagueBuy[],
  target: {
    marketValue: number | null;
    /** Mindestgebot (Angebotspreis). */
    floor: number | null;
    myMaxBid: number | null;
    topRivalMaxBid: number | null;
  },
): BidSuggestion | null {
  const mv = target.marketValue;
  if (mv == null || mv <= 0) return null;
  const ratios = buys
    // Preis 0 = zugeloster Startkader, kein Gebot.
    .filter((b) => b.price > 0 && b.marketValue > 0)
    .map((b) => ({ ratio: b.price / b.marketValue, dist: Math.abs(Math.log(b.marketValue / mv)) }))
    .filter((b) => b.dist <= Math.log(MAX_FACTOR))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, NEIGHBOURS)
    .map((b) => b.ratio)
    .sort((a, b) => a - b);
  if (ratios.length < MIN_BUYS) return null;

  const floor = target.floor ?? mv;
  // Mehr als „stärkster Gegner + 1 €" zu bieten bringt nichts.
  const ceiling =
    target.topRivalMaxBid != null ? Math.max(floor, target.topRivalMaxBid + 1) : Infinity;
  const bid = (q: number) =>
    Math.min(ceiling, Math.max(floor, Math.ceil((mv * quantile(ratios, q)) / STEP - 1e-6) * STEP));
  const close = bid(0.5);
  const safe = bid(0.75);
  const affordable = (n: number) => target.myMaxBid == null || n <= target.myMaxBid;
  return {
    close,
    safe,
    samples: ratios.length,
    beatsAll: safe === ceiling,
    closeAffordable: affordable(close),
    safeAffordable: affordable(safe),
  };
}
