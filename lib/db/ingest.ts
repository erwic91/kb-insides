import { getServiceClient } from "./client";
import type { LeagueRow, ManagerRow, SnapshotRow } from "../ingest/ranking";
import type { TransferRow } from "../ingest/transfers";
import { fetchAllRows } from "./paging";
import type { LeagueSelectionRow } from "../ingest/leaguesSelection";
import type { PlayerRow, MarketLogRow, PlayerMvRow } from "../ingest/market";

/**
 * Idempotente Upserts auf die Primärschlüssel aus der Migration (SPEC §5).
 * Mehrfachläufe am selben Tag aktualisieren dieselben Zeilen statt zu duplizieren.
 *
 * Bewusst NICHT gesetzte Spalten (z. B. `is_me`, `start_budget`, `cash_*`) bleiben
 * bei bestehenden Zeilen unverändert — sie werden in späteren Meilensteinen
 * (M4) befüllt und dürfen hier nicht überschrieben werden.
 */

/** Liest den Monitoring-Startpunkt einer Liga (null = keine Grenze). */
export async function getLeagueTrackingSince(leagueId: string): Promise<string | null> {
  const supabase = getServiceClient();
  const { data } = await supabase
    .from("leagues")
    .select("tracking_since")
    .eq("id", leagueId)
    .maybeSingle();
  return (data?.tracking_since as string) ?? null;
}

/** Budget-Basis einer Liga: Startpunkt + Start-Budget (für Rekonstruktion). */
export async function getLeagueMoneyBasis(
  leagueId: string,
): Promise<{ trackingSince: string | null; startBudget: number | null }> {
  const supabase = getServiceClient();
  const { data } = await supabase
    .from("leagues")
    .select("tracking_since, start_budget")
    .eq("id", leagueId)
    .maybeSingle();
  return {
    trackingSince: (data?.tracking_since as string) ?? null,
    startBudget: (data?.start_budget as number) ?? null,
  };
}

export interface LeagueSettingsInput {
  game_mode?: number | null;
  start_budget?: number | null;
  tracking_since?: string | null;
  include_history?: boolean;
  bonus_mode?: string;
}

/** Aktualisiert die per-Liga-Einstellungen (nur übergebene Felder). */
export async function updateLeagueSettings(
  leagueId: string,
  s: LeagueSettingsInput,
): Promise<void> {
  const patch: Record<string, unknown> = {};
  if (s.game_mode !== undefined) patch.game_mode = s.game_mode;
  if (s.start_budget !== undefined) patch.start_budget = s.start_budget;
  if (s.tracking_since !== undefined) patch.tracking_since = s.tracking_since;
  if (s.include_history !== undefined) patch.include_history = s.include_history;
  if (s.bonus_mode !== undefined) patch.bonus_mode = s.bonus_mode;
  if (Object.keys(patch).length === 0) return;
  const supabase = getServiceClient();
  const { error } = await supabase.from("leagues").update(patch).eq("id", leagueId);
  if (error) throw new Error(`Liga-Einstellungen fehlgeschlagen: ${error.message}`);
}

/** Setzt den Monitoring-Startpunkt einer Liga (ISO-String oder null zum Löschen). */
export async function setLeagueTrackingSince(
  leagueId: string,
  since: string | null,
): Promise<void> {
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("leagues")
    .update({ tracking_since: since })
    .eq("id", leagueId);
  if (error) throw new Error(`tracking_since setzen fehlgeschlagen: ${error.message}`);
}

export interface SquadPlayerRow {
  league_id: string;
  player_id: string;
  manager_id: string;
  points: number | null;
  avg_points: number | null;
  market_value: number | null;
  position: string | null;
  status: number | null;
  /** Startelf-Wahrscheinlichkeit (Kickbase `lst`); Roh-Code, Zuordnung folgt. */
  lineup_status: number | null;
  /** Aufstellungs-Reihenfolge (Kickbase `lo`): 0 = TW, 1..10 = Feld; null = Bank. */
  lineup_order: number | null;
}

/** Täglicher Kaderwert je Manager (kalendertäglich) — Basis für den TV-Trend. */
export interface ManagerTvDailyRow {
  league_id: string;
  manager_id: string;
  snap_date: string; // YYYY-MM-DD
  team_value: number | null;
}

export async function upsertManagerTvDaily(rows: ManagerTvDailyRow[]): Promise<void> {
  if (rows.length === 0) return;
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("manager_tv_daily")
    .upsert(rows, { onConflict: "league_id,manager_id,snap_date" });
  if (error) throw new Error(`manager_tv_daily upsert fehlgeschlagen: ${error.message}`);
}

/** Ersetzt den Kaderbestand einer Liga (delete + insert) — keine Karteileichen. */
export async function replaceSquadPlayers(
  leagueId: string,
  rows: SquadPlayerRow[],
): Promise<void> {
  const supabase = getServiceClient();
  const { error: delErr } = await supabase
    .from("squad_players")
    .delete()
    .eq("league_id", leagueId);
  if (delErr) throw new Error(`squad_players löschen fehlgeschlagen: ${delErr.message}`);
  if (rows.length === 0) return;
  // Dedupe auf (league, player) — ein Spieler gehört genau einem Manager.
  const seen = new Set<string>();
  const unique = rows.filter((r) => {
    if (seen.has(r.player_id)) return false;
    seen.add(r.player_id);
    return true;
  });
  const { error } = await supabase.from("squad_players").insert(unique);
  if (error) throw new Error(`squad_players insert fehlgeschlagen: ${error.message}`);
}

/** Löscht Transfers vor einem Zeitpunkt (saubere Basis beim Tracking-Start). */
export async function deleteTransfersBefore(
  leagueId: string,
  before: string,
): Promise<number> {
  const supabase = getServiceClient();
  const { data, error } = await supabase
    .from("transfers")
    .delete()
    .eq("league_id", leagueId)
    .lt("ts", before)
    .select("id");
  if (error) throw new Error(`Transfers löschen fehlgeschlagen: ${error.message}`);
  return data?.length ?? 0;
}

export async function upsertLeague(league: LeagueRow): Promise<void> {
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("leagues")
    .upsert({ id: league.id, name: league.name }, { onConflict: "id" });
  if (error) throw new Error(`leagues upsert fehlgeschlagen: ${error.message}`);
}

export async function upsertManagers(managers: ManagerRow[]): Promise<void> {
  if (managers.length === 0) return;
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("managers")
    .upsert(managers, { onConflict: "league_id,id" });
  if (error) throw new Error(`managers upsert fehlgeschlagen: ${error.message}`);
}

export async function upsertManagerSnapshots(snapshots: SnapshotRow[]): Promise<void> {
  if (snapshots.length === 0) return;
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("manager_snapshots")
    .upsert(snapshots, { onConflict: "league_id,manager_id,day" });
  if (error) throw new Error(`manager_snapshots upsert fehlgeschlagen: ${error.message}`);
}

/**
 * Basis-Snapshots aus dem Ranking schreiben, OHNE einen bereits vorhandenen
 * Kaderwert zu überschreiben. Hintergrund (an Live-Daten belegt): das Ranking
 * liefert den Kaderwert vom SPIELTAGSBEGINN. Wurde er zuerst über den Live-Wert
 * (Kader-Summe) geschrieben und brach der Lauf danach ab (Timeout), blieb der
 * veraltete Wert tagelang stehen. Bestehende Zeilen bekommen daher nur Punkte/
 * Serie/ts; neue Zeilen starten mit dem Ranking-Kaderwert als Platzhalter, bis
 * die Anreicherung (upsertManagerSnapshots) den Live-Wert schreibt.
 */
export async function upsertBaseSnapshots(snapshots: SnapshotRow[]): Promise<void> {
  if (snapshots.length === 0) return;
  const supabase = getServiceClient();
  const { league_id, day } = snapshots[0]!;
  const { data: existing } = await supabase
    .from("manager_snapshots")
    .select("manager_id")
    .eq("league_id", league_id)
    .eq("day", day);
  const have = new Set((existing ?? []).map((r) => r.manager_id as string));

  const fresh = snapshots.filter((s) => !have.has(s.manager_id));
  const known = snapshots
    .filter((s) => have.has(s.manager_id))
    .map((s) => ({
      league_id: s.league_id,
      manager_id: s.manager_id,
      day: s.day,
      points: s.points,
      points_series: s.points_series,
      ...(s.ts ? { ts: s.ts } : {}),
    }));

  if (fresh.length > 0) await upsertManagerSnapshots(fresh);
  if (known.length > 0) {
    const { error } = await supabase
      .from("manager_snapshots")
      .upsert(known, { onConflict: "league_id,manager_id,day" });
    if (error) throw new Error(`manager_snapshots (Basis) upsert fehlgeschlagen: ${error.message}`);
  }
}

/** Käufe eines Managers ohne Marktwert-zum-Zeitpunkt (für den Overpay-Backfill). */
export async function getBuyTransfersMissingMv(
  leagueId: string,
  managerId: string,
  limit = 40,
): Promise<{ id: string; player_id: string; ts: string; price: number }[]> {
  const supabase = getServiceClient();
  const { data } = await supabase
    .from("transfers")
    .select("id, player_id, ts, price")
    .eq("league_id", leagueId)
    .eq("to_manager", managerId)
    .eq("direction", "buy")
    .is("mv_at_time", null)
    .not("ts", "is", null)
    // Jüngste Käufe zuerst — sie tragen das aktuelle „Panik-Barometer".
    .order("ts", { ascending: false })
    .limit(limit);
  return (data ?? []).map((r) => ({
    id: r.id as string,
    player_id: r.player_id as string,
    ts: r.ts as string,
    price: (r.price as number) ?? 0,
  }));
}

/**
 * Jüngster bereits gespeicherter Transfer-Zeitpunkt je Manager (als Käufer ODER
 * Verkäufer). Basis fürs INKREMENTELLE Nachladen: der Collector muss dann nur
 * neue Transfers ab diesem Zeitpunkt holen statt der vollen Historie.
 */
export async function getLatestTransferTsByManager(leagueId: string): Promise<Map<string, string>> {
  const supabase = getServiceClient();
  // Alle Seiten lesen: mit nur 1000 Zeilen läge der „jüngste" Transfer in großen
  // Ligen Wochen zurück, und jeder Lauf lüde alles seitdem erneut.
  const data = await fetchAllRows<Record<string, unknown>>((from, to) =>
    supabase
      .from("transfers")
      .select("ts, to_manager, from_manager")
      .eq("league_id", leagueId)
      .not("ts", "is", null)
      .order("id", { ascending: true })
      .range(from, to),
  );
  const out = new Map<string, string>();
  for (const r of data) {
    const ts = r.ts as string;
    for (const mid of [r.to_manager as string | null, r.from_manager as string | null]) {
      if (!mid) continue;
      const cur = out.get(mid);
      if (!cur || ts > cur) out.set(mid, ts);
    }
  }
  return out;
}

/**
 * Käufe OHNE Marktwert-zum-Zeitpunkt liga-weit (alle Manager) — für das
 * liga-weite Overpay-/Panik-Barometer. Marktwert ist spielerbezogen, daher
 * unabhängig vom Käufer füllbar. Jüngste zuerst.
 */
export async function getBuyTransfersMissingMvLeague(
  leagueId: string,
  limit = 40,
): Promise<{ id: string; player_id: string; ts: string; price: number }[]> {
  const supabase = getServiceClient();
  const { data } = await supabase
    .from("transfers")
    .select("id, player_id, ts, price")
    .eq("league_id", leagueId)
    .eq("direction", "buy")
    .is("mv_at_time", null)
    .not("ts", "is", null)
    .order("ts", { ascending: false })
    .limit(limit);
  return (data ?? []).map((r) => ({
    id: r.id as string,
    player_id: r.player_id as string,
    ts: r.ts as string,
    price: (r.price as number) ?? 0,
  }));
}

/**
 * Gespeicherte Tages-Marktwerte zu bestimmten Spieler-Tagen, Schlüssel
 * `player_id:YYYY-MM-DD`. Damit braucht das Nachtragen meist keinen Kickbase-Aufruf.
 */
export async function getMvDailyValues(
  leagueId: string,
  wanted: { playerId: string; day: string }[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const supabase = getServiceClient();
  const byDay = new Map<string, string[]>();
  for (const w of wanted) byDay.set(w.day, [...(byDay.get(w.day) ?? []), w.playerId]);
  for (const [day, playerIds] of byDay) {
    const { data } = await supabase
      .from("player_mv_daily")
      .select("player_id, market_value")
      .eq("league_id", leagueId)
      .eq("snap_date", day)
      .in("player_id", [...new Set(playerIds)]);
    for (const r of data ?? []) out.set(`${r.player_id}:${day}`, r.market_value as number);
  }
  return out;
}

/** Setzt den Marktwert zum Transferzeitpunkt (Overpay-Basis). */
export async function updateTransferMvAtTime(
  leagueId: string,
  id: string,
  mv: number,
): Promise<void> {
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("transfers")
    .update({ mv_at_time: mv })
    .eq("league_id", leagueId)
    .eq("id", id);
  if (error) throw new Error(`mv_at_time setzen fehlgeschlagen: ${error.message}`);
}

export async function upsertTransfers(transfers: TransferRow[]): Promise<void> {
  if (transfers.length === 0) return;
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("transfers")
    .upsert(transfers, { onConflict: "league_id,id" });
  if (error) throw new Error(`transfers upsert fehlgeschlagen: ${error.message}`);
}

/** Markiert genau einen Manager als „ich" (is_me) in einer Liga. */
export async function markIsMe(leagueId: string, managerId: string): Promise<void> {
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("managers")
    .update({ is_me: true })
    .eq("league_id", leagueId)
    .eq("id", managerId);
  if (error) throw new Error(`is_me setzen fehlgeschlagen: ${error.message}`);
}

/** Alle Ligen des Nutzers (aus /selection) — Basis für den Liga-Switch. */
export async function upsertLeagues(leagues: LeagueSelectionRow[]): Promise<void> {
  if (leagues.length === 0) return;
  const supabase = getServiceClient();
  // WICHTIG: nur Kickbase-„Fakten" synchronisieren (Name, Default, Spielmodus).
  // start_budget / tracking_since / include_history / bonus_mode sind vom Nutzer
  // konfiguriert und dürfen NICHT bei jedem Sammel-Lauf überschrieben werden.
  // Spalten, die hier fehlen, lässt Supabase auf bestehenden Zeilen unangetastet.
  const facts = leagues.map((l) => ({
    id: l.id,
    name: l.name,
    is_default: l.is_default,
    game_mode: l.game_mode,
  }));
  const { error } = await supabase.from("leagues").upsert(facts, { onConflict: "id" });
  if (error) throw new Error(`leagues upsert fehlgeschlagen: ${error.message}`);
}

export async function upsertPlayers(players: PlayerRow[]): Promise<void> {
  if (players.length === 0) return;
  const supabase = getServiceClient();
  const { error } = await supabase.from("players").upsert(players, { onConflict: "id" });
  if (error) throw new Error(`players upsert fehlgeschlagen: ${error.message}`);
}

export async function upsertMarketLog(rows: MarketLogRow[]): Promise<void> {
  if (rows.length === 0) return;
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("market_log")
    .upsert(rows, { onConflict: "league_id,player_id,expiry_ts" });
  if (error) throw new Error(`market_log upsert fehlgeschlagen: ${error.message}`);
}

/** Angebote, die im Lauf `observedAt` nicht mehr dabei waren, sind beendet. */
export async function closeEndedListings(leagueId: string, observedAt: string): Promise<void> {
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("market_log")
    .update({ on_market: false })
    .eq("league_id", leagueId)
    .eq("on_market", true)
    .lt("ts", observedAt);
  if (error) throw new Error(`Angebote beenden fehlgeschlagen: ${error.message}`);
}

export async function upsertPlayerMv(rows: PlayerMvRow[]): Promise<void> {
  if (rows.length === 0) return;
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("player_mv")
    .upsert(rows, { onConflict: "league_id,player_id,day" });
  if (error) throw new Error(`player_mv upsert fehlgeschlagen: ${error.message}`);
}

export interface PlayerMvDailyRow {
  league_id: string;
  player_id: string;
  snap_date: string; // YYYY-MM-DD
  market_value: number;
}

/** Täglicher Marktwert je Kaderspieler (für „Entwicklung seit gestern" aller Manager). */
export async function upsertPlayerMvDaily(rows: PlayerMvDailyRow[]): Promise<void> {
  if (rows.length === 0) return;
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("player_mv_daily")
    .upsert(rows, { onConflict: "league_id,player_id,snap_date" });
  if (error) throw new Error(`player_mv_daily upsert fehlgeschlagen: ${error.message}`);
}

/** Spieler-IDs im aktuellen Kaderbestand einer Liga (optional je Manager). */
export async function getSquadPlayerIds(
  leagueId: string,
  managerId?: string,
): Promise<string[]> {
  const supabase = getServiceClient();
  let q = supabase.from("squad_players").select("player_id").eq("league_id", leagueId);
  if (managerId) q = q.eq("manager_id", managerId);
  const { data } = await q;
  return [...new Set((data ?? []).map((r) => r.player_id as string))];
}

/**
 * Vorhandene player_mv_daily-Tage je Spieler seit `sinceIso` — Grundlage, um
 * Lücken in der Tageshistorie (z. B. bei frisch geholten Spielern) zu finden.
 */
export async function getMvDailyDatesByPlayer(
  leagueId: string,
  playerIds: string[],
  sinceIso: string,
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (playerIds.length === 0) return out;
  const supabase = getServiceClient();
  // In Batches abfragen, damit `IN (...)` × Tage nicht die 1000-Zeilen-Grenze
  // von PostgREST reißt (sonst würde Coverage fälschlich als lückenhaft gelesen).
  const BATCH = 50;
  for (let i = 0; i < playerIds.length; i += BATCH) {
    const chunk = playerIds.slice(i, i + BATCH);
    const { data } = await supabase
      .from("player_mv_daily")
      .select("player_id, snap_date")
      .eq("league_id", leagueId)
      .in("player_id", chunk)
      .gte("snap_date", sinceIso);
    for (const r of data ?? []) {
      const pid = r.player_id as string;
      const set = out.get(pid) ?? new Set<string>();
      set.add(r.snap_date as string);
      out.set(pid, set);
    }
  }
  return out;
}

/** Kickbase-Manager-ID des Nutzers in einer Liga (league_access). */
export async function getKbManagerId(userId: string, leagueId: string): Promise<string | null> {
  const supabase = getServiceClient();
  const { data } = await supabase
    .from("league_access")
    .select("kb_manager_id")
    .eq("user_id", userId)
    .eq("league_id", leagueId)
    .maybeSingle();
  return (data?.kb_manager_id as string) ?? null;
}

/** Kalibrierungszeile (eigene Rekonstruktion vs. /me/budget). */
export async function upsertCalibration(row: {
  league_id: string;
  day: number;
  my_reconstructed: number | null;
  my_actual: number | null;
  delta: number | null;
}): Promise<void> {
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("calibration")
    .upsert(row, { onConflict: "league_id,day" });
  if (error) throw new Error(`calibration upsert fehlgeschlagen: ${error.message}`);
}

/** Zuletzt gesammelt je Liga (jüngster Snapshot-ts) — für „stalest first". */
export async function getLeagueLastCollected(leagueIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (leagueIds.length === 0) return out;
  const supabase = getServiceClient();
  for (const id of leagueIds) {
    const { data } = await supabase
      .from("manager_snapshots")
      .select("ts")
      .eq("league_id", id)
      .order("ts", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (data?.ts) out.set(id, data.ts as string);
  }
  return out;
}
