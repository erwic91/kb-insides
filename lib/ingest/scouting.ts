import { fetchScoutedPlayers } from "../kickbase/endpoints";
import { applyKickbaseScouting } from "../db/scouting";
import { setSetting } from "../db/settings";

/**
 * Übernimmt die Kickbase-Scouting-Liste des Nutzers (nur lesend). Best-effort:
 * Scheitert der Abruf, bleibt die gespeicherte Liste unverändert.
 */
export async function syncKickbaseScouting(
  userId: string,
  leagueId: string,
  token: string,
): Promise<void> {
  const status: { at: string; count?: number; error?: string } = { at: new Date().toISOString() };
  try {
    const res = await fetchScoutedPlayers(leagueId, { token });
    const ids = [...new Set(res.it.map((p) => p.pi))];
    await applyKickbaseScouting(userId, leagueId, ids);
    status.count = ids.length;
  } catch (e) {
    status.error = (e as Error).message.slice(0, 300);
  }
  try {
    await setSetting(`__scouting_sync:${leagueId}:${userId}`, JSON.stringify(status));
  } catch {
    // Diagnose-Eintrag ist verzichtbar.
  }
}
