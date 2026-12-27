import { getServiceClient } from "./client";
import { createSupabaseServerClient } from "../supabase/server";

/**
 * Scouting-Liste je Nutzer und Liga. Lesen läuft RLS-gebunden (nur eigene
 * Zeilen), Schreiben über den Service-Client nach Zugriffsprüfung im Aufrufer.
 */

/** Spieler-IDs der sichtbaren eigenen Liste. */
export async function getScoutingIds(leagueId: string): Promise<string[]> {
  try {
    const supabase = await createSupabaseServerClient();
    const { data } = await supabase
      .from("scouting_list")
      .select("player_id")
      .eq("league_id", leagueId)
      .eq("hidden", false)
      .or("starred.eq.true,in_kickbase.eq.true")
      .order("created_at", { ascending: true });
    return (data ?? []).map((r) => r.player_id as string);
  } catch {
    return [];
  }
}

/** Nur Spieler, die es im Spielerstamm gibt (sonst scheitert der Fremdschlüssel). */
async function knownPlayers(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { data, error } = await getServiceClient().from("players").select("id").in("id", ids);
  if (error) throw new Error(`Spieler prüfen fehlgeschlagen: ${error.message}`);
  return (data ?? []).map((r) => r.id as string);
}

/** Merkt Spieler in einer oder mehreren Ligen. */
export async function starPlayers(
  userId: string,
  leagueIds: string[],
  playerIds: string[],
): Promise<void> {
  const known = await knownPlayers(playerIds);
  const rows = leagueIds.flatMap((league_id) =>
    known.map((player_id) => ({
      user_id: userId,
      league_id,
      player_id,
      starred: true,
      hidden: false,
    })),
  );
  if (rows.length === 0) return;
  const { error } = await getServiceClient()
    .from("scouting_list")
    .upsert(rows, { onConflict: "user_id,league_id,player_id" });
  if (error) throw new Error(`Merken fehlgeschlagen: ${error.message}`);
}

/**
 * Entfernt einen Spieler. Steht er noch in der Kickbase-Liste, bleibt die Zeile
 * ausgeblendet erhalten — sonst käme er beim nächsten Abgleich zurück.
 */
export async function unstarPlayer(
  userId: string,
  leagueId: string,
  playerId: string,
): Promise<void> {
  const supabase = getServiceClient();
  const own = (patch: { starred?: boolean; hidden?: boolean }) =>
    supabase
      .from("scouting_list")
      .update(patch)
      .eq("user_id", userId)
      .eq("league_id", leagueId)
      .eq("player_id", playerId);
  // Nur Kickbase-Einträge ausblenden: Setzt der Nutzer den Spieler dort später
  // neu auf die Liste, soll er hier wieder auftauchen.
  const { error: hideErr } = await own({ hidden: true }).eq("in_kickbase", true);
  const { error } = await own({ starred: false });
  if (hideErr || error) {
    throw new Error(`Entfernen fehlgeschlagen: ${(hideErr ?? error)!.message}`);
  }
}

/** Gleicht `in_kickbase` mit der gelesenen Kickbase-Liste ab. */
export async function applyKickbaseScouting(
  userId: string,
  leagueId: string,
  playerIds: string[],
): Promise<void> {
  const supabase = getServiceClient();
  const known = await knownPlayers(playerIds);
  if (known.length > 0) {
    const { error } = await supabase.from("scouting_list").upsert(
      known.map((player_id) => ({
        user_id: userId,
        league_id: leagueId,
        player_id,
        in_kickbase: true,
      })),
      { onConflict: "user_id,league_id,player_id" },
    );
    if (error) throw new Error(`Kickbase-Liste speichern fehlgeschlagen: ${error.message}`);
  }
  const { data, error } = await supabase
    .from("scouting_list")
    .select("player_id")
    .eq("user_id", userId)
    .eq("league_id", leagueId)
    .eq("in_kickbase", true);
  if (error) throw new Error(`Scouting-Liste lesen fehlgeschlagen: ${error.message}`);
  const keep = new Set(known);
  const gone = (data ?? []).map((r) => r.player_id as string).filter((id) => !keep.has(id));
  if (gone.length === 0) return;
  const { error: updErr } = await supabase
    .from("scouting_list")
    .update({ in_kickbase: false, hidden: false })
    .eq("user_id", userId)
    .eq("league_id", leagueId)
    .in("player_id", gone);
  if (updErr) throw new Error(`Scouting-Liste abgleichen fehlgeschlagen: ${updErr.message}`);
}
