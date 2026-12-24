/**
 * Tabellenplatz nach Saisonpunkten (wie die Kickbase-Tabelle). Punktgleiche
 * teilen sich den Platz; inaktive Manager und solche ohne Punkte fehlen.
 */
export function tablePositions(
  rows: { id: string; active: boolean; points: number | null }[],
): Map<string, number> {
  const out = new Map<string, number>();
  const pool = rows
    .filter((r) => r.active && r.points != null)
    .sort((a, b) => (b.points ?? 0) - (a.points ?? 0));
  pool.forEach((r, i) => {
    const prev = pool[i - 1];
    out.set(r.id, prev && prev.points === r.points ? out.get(prev.id)! : i + 1);
  });
  return out;
}
