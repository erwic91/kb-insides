/**
 * Rückkehr-Prognose: Wann legt Kickbase einen Spieler wieder auf den Markt?
 * Reine Funktionen, keine DB.
 *
 * Gemessen an zwei Ligen (Aug.–Dez. 2026):
 *  - Kein Spieler kam früher zurück als 7,9 Tage nach einem Verkauf bzw. 8,3 Tage
 *    nach Beginn eines Angebots ohne Käufer (0 von 3.690 Abständen).
 *  - Bis zum 90-%-Wert der Rückkehrer der letzten 28 Tage waren ab Woche 6 einer
 *    Runde im Schnitt rund 87 % zurück. Eine engere Untergrenze als das Minimum
 *    taugt nicht: Die Abstände werden im Lauf der Runde kürzer.
 *  - Der Median trifft nach einem Verkauf in 70 % der Fälle auf ±3 Tage, nach
 *    einem Angebot ohne Käufer nur in 35 % — dort wird er nicht gezeigt.
 *  - Ein Liga-Reset mischt neu: Daten davor dürfen nicht einfließen.
 */

const DAY = 86_400_000;

export type ReturnKind = "sold" | "unsold";

/** Kürzester je beobachteter Abstand in Tagen. */
export const MIN_RETURN_DAYS: Record<ReturnKind, number> = { sold: 7.9, unsold: 8.3 };
/** So viele Rückkehrer braucht ein Zeitfenster mindestens. */
export const MIN_SAMPLES = 10;
/** So lange muss die Runde laufen, bevor ein Zeitfenster gezeigt wird. */
export const MIN_ROUND_DAYS = 35;
const SAMPLE_DAYS = 28;
/** Längste beobachtete Laufzeit eines Kickbase-Angebots (57 h) plus Reserve. */
const MAX_LISTING_MS = 60 * 3_600_000;
/** Verkauf und Kauf im selben Moment = Handel zwischen Managern. */
const SAME_DEAL_MS = 2 * 60_000;

export interface KickbaseListing {
  playerId: string;
  /** Beginn des Angebots (ISO). */
  start: string;
  /** Steht das Angebot gerade am Markt? */
  live: boolean;
}

export interface PlayerTrade {
  playerId: string;
  direction: "buy" | "sell";
  ts: string;
}

export interface ReturnEvent {
  playerId: string;
  kind: ReturnKind;
  /** Verkauf an Kickbase bzw. Beginn des Angebots ohne Käufer (ms). */
  at: number;
  /** Beginn des nächsten Kickbase-Angebots (ms), null = noch nicht zurück. */
  returnedAt: number | null;
}

function groupByPlayer<T extends { playerId: string }>(items: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const it of items) {
    const list = out.get(it.playerId);
    if (list) list.push(it);
    else out.set(it.playerId, [it]);
  }
  return out;
}

/** Alle Zeitpunkte, ab denen ein Spieler auf seine Rückkehr „wartet". */
export function buildReturnEvents(
  listings: KickbaseListing[],
  trades: PlayerTrade[],
): ReturnEvent[] {
  const tradesBy = groupByPlayer(trades);
  const listingsBy = groupByPlayer(listings);
  const events: ReturnEvent[] = [];

  for (const playerId of new Set([...tradesBy.keys(), ...listingsBy.keys()])) {
    const own = (listingsBy.get(playerId) ?? []).map((l) => ({ at: Date.parse(l.start), live: l.live }));
    const starts = own.map((l) => l.at).sort((a, b) => a - b);
    const ts = (dir: "buy" | "sell") =>
      (tradesBy.get(playerId) ?? []).filter((t) => t.direction === dir).map((t) => Date.parse(t.ts));
    const buys = ts("buy");
    const nextAfter = (at: number) => starts.find((s) => s > at) ?? null;

    for (const l of own) {
      const bought = buys.some((b) => b >= l.at && b <= l.at + MAX_LISTING_MS);
      if (l.live || bought) continue;
      events.push({ playerId, kind: "unsold", at: l.at, returnedAt: nextAfter(l.at) });
    }
    for (const at of ts("sell")) {
      if (buys.some((b) => Math.abs(b - at) <= SAME_DEAL_MS)) continue;
      events.push({ playerId, kind: "sold", at, returnedAt: nextAfter(at) });
    }
  }
  return events;
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export interface ReturnForecast {
  kind: ReturnKind;
  since: string;
  /** Davor kam bisher nie jemand zurück. */
  earliest: string;
  /** Bis dahin sind die meisten zurück; null = noch zu wenig Daten in dieser Runde. */
  likelyBy: string | null;
  /** Typischer Termin (nur nach einem Verkauf und solange er in der Zukunft liegt). */
  typical: string | null;
}

/**
 * Prognose für einen freien, gerade nicht angebotenen Spieler. `null`, wenn er
 * in dieser Runde weder angeboten noch verkauft wurde.
 */
export function forecastReturn(
  playerId: string,
  events: ReturnEvent[],
  opts: { now: number; roundStart: number | null },
): ReturnForecast | null {
  const last = events
    .filter((e) => e.playerId === playerId && e.returnedAt == null)
    .sort((a, b) => b.at - a.at)[0];
  if (!last) return null;

  const { now, roundStart } = opts;
  const earliest = last.at + MIN_RETURN_DAYS[last.kind] * DAY;
  const gaps = events
    .filter(
      (e) =>
        e.kind === last.kind &&
        e.returnedAt != null &&
        e.returnedAt <= now &&
        e.returnedAt > now - SAMPLE_DAYS * DAY,
    )
    .map((e) => e.returnedAt! - e.at)
    .sort((a, b) => a - b);
  const roundOldEnough = roundStart != null && now - roundStart >= MIN_ROUND_DAYS * DAY;

  let likelyBy: string | null = null;
  let typical: string | null = null;
  if (roundOldEnough && gaps.length >= MIN_SAMPLES) {
    likelyBy = new Date(Math.max(earliest, last.at + quantile(gaps, 0.9))).toISOString();
    const mid = Math.max(earliest, last.at + quantile(gaps, 0.5));
    if (last.kind === "sold" && mid > now) typical = new Date(mid).toISOString();
  }
  return {
    kind: last.kind,
    since: new Date(last.at).toISOString(),
    earliest: new Date(earliest).toISOString(),
    likelyBy,
    typical,
  };
}
