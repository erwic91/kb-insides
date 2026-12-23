/**
 * Aktuelle Manager-Snapshots eines Spieltags bereinigen.
 *
 * 1) Ehemalige Mitglieder ausblenden: Jeder Collector-Lauf frischt `ts` ALLER
 *    Manager auf, die gerade im Ranking stehen. Wer die Liga verlassen hat
 *    (z. B. Auf-/Abstieg beim Liga-Reset), behält seine Zeile mit altem `ts`
 *    und alten Werten — bisher erschien er weiter ganz oben in der Tabelle.
 *    Zeilen, die deutlich älter als der jüngste Lauf sind oder vor dem
 *    Tracking-Start (Reset) liegen, gehören nicht mehr zur Liga.
 * 2) Leerer Kader nach dem Reset: Kickbase liefert dann weder Kaderwert noch
 *    Punkte (null). Ist der Kader bekanntermaßen leer (squad_size 0), ist der
 *    Kaderwert 0 € — nicht „unbekannt" (sonst gilt der Manager als inaktiv und
 *    Gesamtwert/Max-Gebot bleiben leer). Mit bekanntem Kaderwert zählen fehlende
 *    Punkte als 0.
 */

/** Toleranz zum jüngsten Lauf: alle Manager eines Laufs teilen denselben `ts`. */
export const STALE_SNAPSHOT_MS = 6 * 3_600_000;

export interface SnapshotLike {
  ts?: string | null;
  team_value?: number | null;
  points?: number | null;
  squad_size?: number | null;
}

export function currentSnapshotRows<T extends SnapshotLike>(
  rows: T[],
  trackingSince?: string | null,
): T[] {
  const ms = (r: T) => (r.ts ? Date.parse(r.ts) : Number.NaN);
  let maxTs = Number.NaN;
  for (const r of rows) {
    const t = ms(r);
    if (!Number.isNaN(t) && (Number.isNaN(maxTs) || t > maxTs)) maxTs = t;
  }
  if (Number.isNaN(maxTs)) return rows;
  const since = trackingSince ? Date.parse(trackingSince) : Number.NaN;
  // Reset-Grenze nur anwenden, wenn es schon Daten nach dem Reset gibt.
  const useSince = !Number.isNaN(since) && maxTs >= since;
  return rows.filter((r) => {
    const t = ms(r);
    if (Number.isNaN(t)) return true; // Zeile ohne Zeitstempel (Altbestand) behalten
    if (maxTs - t > STALE_SNAPSHOT_MS) return false;
    if (useSince && t < since) return false;
    return true;
  });
}

/** Kaderwert/Punkte für einen bekanntermaßen leeren Kader auf 0 setzen. */
export function normalizeEmptySquad(s: SnapshotLike): {
  teamValue: number | null;
  points: number | null;
} {
  const teamValue = s.team_value ?? (s.squad_size === 0 ? 0 : null);
  // Mit bekanntem Kaderwert ist der Manager im Spiel: fehlende Punkte (Saison-
  // start, Kickbase liefert null) zählen als 0 — auch wenn schon gekauft wurde.
  const points = s.points ?? (teamValue != null ? 0 : null);
  return { teamValue, points };
}
