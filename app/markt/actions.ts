"use server";

import { revalidatePath } from "next/cache";
import { getCurrentUser } from "../../lib/supabase/server";
import { getUserLeagues, userHasLeagueAccess } from "../../lib/db/connections";
import { starPlayers, unstarPlayer } from "../../lib/db/scouting";

/** Spieler auf die eigene Scouting-Liste setzen oder davon entfernen. */
export async function setScouted(
  leagueId: string,
  playerId: string,
  on: boolean,
): Promise<{ ok: boolean }> {
  const user = await getCurrentUser();
  if (!user || typeof leagueId !== "string" || typeof playerId !== "string") return { ok: false };
  if (!(await userHasLeagueAccess(user.id, leagueId))) return { ok: false };
  try {
    if (on) await starPlayers(user.id, [leagueId], [playerId]);
    else await unstarPlayer(user.id, leagueId, playerId);
  } catch {
    return { ok: false };
  }
  revalidatePath("/markt");
  return { ok: true };
}

/**
 * Übernimmt die früher nur im Browser gespeicherten Favoriten. Sie galten für
 * alle Ligen, deshalb landen sie in jeder aktiven Liga des Nutzers.
 */
export async function importLocalFavorites(playerIds: string[]): Promise<{ ok: boolean }> {
  const user = await getCurrentUser();
  if (!user || !Array.isArray(playerIds)) return { ok: false };
  const ids = [...new Set(playerIds.filter((id) => typeof id === "string"))].slice(0, 300);
  try {
    const leagues = await getUserLeagues(user.id);
    if (leagues.length === 0) return { ok: false };
    await starPlayers(user.id, leagues.map((l) => l.leagueId), ids);
  } catch {
    return { ok: false };
  }
  revalidatePath("/markt");
  return { ok: true };
}
