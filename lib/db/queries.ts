import { fetchAllRows } from "./paging";
import { cache } from "react";
import { createSupabaseServerClient } from "../supabase/server";
import {
  reconstructCash,
  maxBid,
  realizedProfitFIFO,
  dropRevertedTransfers,
} from "../compute/reconstruct";
import { buildIncomeModel, type ManagerFin, type IncomeMode, type OwnAnchorInput } from "../compute/income";
import { loginBonusSinceReset } from "../compute/loginBonus";
import { getAdjustmentSums } from "./adjustments";
import { computeBidAdvice, type BidAdvice } from "../compute/bidadvisor";
import { suggestBid, type BidSuggestion, type LeagueBuy } from "../compute/bidSuggestion";
import { buildReturnEvents, forecastReturn, type ReturnForecast } from "../compute/returnForecast";
import { getScoutingIds } from "./scouting";
import { START_BUDGET } from "../compute/constants";
import { pickMvAnchorDay } from "../compute/mvAnchor";
import { currentSnapshotRows, normalizeEmptySquad } from "../compute/currentSnapshots";
import type { Direction } from "../ingest/transfers";
import { ensureToken } from "../kickbase/session";
import { fetchPlayerMarketValue } from "../kickbase/endpoints";

/**
 * Server-seitiger Read-Layer fürs Frontend (M5). Alle Zugriffe laufen über den
 * Service-Client (RLS-bypass, nur Server). Defensiv: fehlt die Konfiguration
 * (SUPABASE_URL/KEY), liefern die Funktionen leere Ergebnisse statt zu werfen —
 * die Seiten zeigen dann einen leeren Zustand.
 */

export interface LeagueLite {
  id: string;
  name: string;
  startBudget: number;
  isDefault: boolean;
  /** Kickbase-Spielmodus: 2 = 200 Mio/Nullspieler, 1 = 50 Mio/zugeloste Spieler. */
  gameMode: number | null;
  /** Monitoring-Startpunkt (ISO) — Daten davor werden nicht geladen. null = alles. */
  trackingSince: string | null;
  /** Historische Daten vor trackingSince einbeziehen? */
  includeHistory: boolean;
  /** Bonusmodell: "matchday" (Spieltagsboni) oder "lockin" (nur Lock-In). */
  bonusMode: string;
}

export interface ManagerTableRow {
  id: string;
  name: string;
  isMe: boolean;
  teamValue: number | null;
  /** Kaderwert-Veränderung zum Vortag in % (0.05 = +5 %); null wenn unbekannt. */
  teamValueDeltaPct: number | null;
  /**
   * Kader-Momentum: Summe der heutigen Marktwert-Änderungen aller Kaderspieler
   * (jeder Spieler wird ~22 Uhr aktualisiert). Zeigt, wie viel Marktwert der
   * Kader gerade gewinnt/verliert. null, solange < 2 MV-Snapshots vorliegen.
   */
  squadMvGrowth: number | null;
  /** Kaderwert am Vortag (letzter Snapshot vor heute) — für sortier-reaktive Rang-Pfeile. */
  prevTeamValue: number | null;
  /** Rekonstruiertes Konto am Vortag — für sortier-reaktive Rang-Pfeile. */
  prevCash: number | null;
  /** Punkte am Vortag — für sortier-reaktive Rang-Pfeile. */
  prevPoints: number | null;
  points: number | null;
  streak: number | null;
  squadSize: number | null;
  /** Kontostand: exakt (eigener Manager, /me/budget) oder rekonstruiert. */
  cash: number | null;
  /** true = cash ist der exakte /me/budget-Wert (nur eigener Manager). */
  cashExact: boolean;
  /** Maximalgebot — nur wenn cash & Kaderwert bekannt. */
  maxBid: number | null;
  /** Gesamtwert = Kontostand + Kaderwert (nur wenn beide bekannt). */
  total: number | null;
  /** Liquidität = Kontostand / Gesamt (0..1, nur wenn Gesamt > 0). */
  liquidity: number | null;
  /** Tage seit dem letzten Transfer; null = keine Transfers erfasst. */
  lastActiveDays: number | null;
  /** Anzahl erfasster Transfers dieses Managers. */
  transferCount: number;
  /** Punkte je Spieltag (Formkurve) — null/[] wenn noch nicht erfasst. */
  pointsSeries: (number | null)[] | null;
  /** Geschätzter kumulierter Login-Bonus ab Reset (null = kein Reset-Anker). */
  loginBonus: number | null;
  active: boolean;
}

export interface TransferLite {
  id: string;
  playerId: string;
  /** Klartext-Name des Spielers (Fallback `#<id>`, wenn unbekannt). */
  playerName: string;
  direction: Direction;
  price: number;
  ts: string | null;
  mvAtTime: number | null;
}

/**
 * RLS-gebundener Lese-Client (JWT des angemeldeten Nutzers). Sieht via RLS nur
 * die Ligen, auf die der Nutzer über league_access Zugriff hat. Null, wenn kein
 * Request-Kontext / keine Session vorhanden ist (dann leere Ergebnisse).
 */
async function getReadClient() {
  try {
    return await createSupabaseServerClient();
  } catch {
    return null;
  }
}

/** Eigener Liga-Zugang des Nutzers (RLS liefert nur die eigene Zeile). */
export interface MyAccess {
  leagueId: string;
  kbManagerId: string;
}
export async function getMyAccess(): Promise<MyAccess | null> {
  const supabase = await getReadClient();
  if (!supabase) return null;
  const { data } = await supabase
    .from("league_access")
    .select("league_id, kb_manager_id")
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  return { leagueId: data.league_id as string, kbManagerId: data.kb_manager_id as string };
}

/** In DIESER Liga ausgeblendete Manager-IDs (hidden_managers, pro Liga). */
export async function getHiddenManagerIds(leagueId: string): Promise<Set<string>> {
  const supabase = await getReadClient();
  if (!supabase) return new Set();
  const { data } = await supabase
    .from("hidden_managers")
    .select("manager_id")
    .eq("league_id", leagueId);
  return new Set((data ?? []).map((r) => r.manager_id as string));
}

/** Ist dieser Manager in DIESER Liga ausgeblendet? */
export async function isManagerHidden(leagueId: string, managerId: string): Promise<boolean> {
  const supabase = await getReadClient();
  if (!supabase) return false;
  const { data } = await supabase
    .from("hidden_managers")
    .select("manager_id")
    .eq("league_id", leagueId)
    .eq("manager_id", managerId)
    .maybeSingle();
  return data != null;
}

/**
 * Kaderwert-Veränderung zum Vortag je Manager (in %). Aus manager_tv_daily:
 * die zwei jüngsten Kalendertage vergleichen. Null, solange < 2 Tage vorliegen.
 */
async function getTeamValueDeltas(
  leagueId: string,
  sinceDate?: string | null,
): Promise<Map<string, number>> {
  const supabase = await getReadClient();
  const out = new Map<string, number>();
  if (!supabase) return out;
  // Nie über einen Liga-Reset hinweg vergleichen (sonst „−100 %" am Tag danach).
  const data = await fetchAllRows<Record<string, unknown>>((from, to) =>
    supabase
      .from("manager_tv_daily")
      .select("manager_id, snap_date, team_value")
      .eq("league_id", leagueId)
      .gte("snap_date", sinceDate ?? "0001-01-01")
      .order("snap_date", { ascending: false })
      .order("manager_id", { ascending: true })
      .range(from, to),
  );
  if (data.length === 0) return out;

  // Je Manager die zwei jüngsten Werte (Daten sind absteigend sortiert).
  const byMgr = new Map<string, { date: string; tv: number }[]>();
  for (const r of data) {
    const mid = r.manager_id as string;
    const tv = r.team_value as number | null;
    if (tv == null) continue;
    const arr = byMgr.get(mid) ?? [];
    if (arr.length < 2) arr.push({ date: r.snap_date as string, tv });
    byMgr.set(mid, arr);
  }
  for (const [mid, arr] of byMgr) {
    if (arr.length < 2) continue;
    const [today, prev] = arr; // [0] jüngster, [1] Vortag
    if (prev!.tv > 0) out.set(mid, (today!.tv - prev!.tv) / prev!.tv);
  }
  return out;
}

/**
 * Kennzahlen-Stand am Vortag je Manager (Kaderwert, rekonstruiertes Konto,
 * Punkte) aus manager_tv_daily — der jüngste Snapshot VOR heute. Grundlage für
 * die sortier-reaktiven Platzierungs-Pfeile: der Client vergleicht den Rang der
 * aktuell sortierten Spalte gegen den Rang, den derselbe Wert gestern ergab.
 * Leer, solange kein Snapshot mit snap_date < heute vorliegt.
 */
interface PrevMetric {
  teamValue: number | null;
  cash: number | null;
  points: number | null;
}
async function getPrevManagerMetrics(
  leagueId: string,
  sinceDate?: string | null,
): Promise<Map<string, PrevMetric>> {
  const supabase = await getReadClient();
  const out = new Map<string, PrevMetric>();
  if (!supabase) return out;
  const today = new Date().toISOString().slice(0, 10);
  const data = await fetchAllRows<Record<string, unknown>>((from, to) =>
    supabase
      .from("manager_tv_daily")
      .select("manager_id, snap_date, team_value, cash, points")
      .eq("league_id", leagueId)
      .gte("snap_date", sinceDate ?? "0001-01-01")
      .lt("snap_date", today)
      .order("snap_date", { ascending: false })
      .order("manager_id", { ascending: true })
      .range(from, to),
  );
  // Daten absteigend → je Manager der erste (jüngste) Treffer vor heute.
  for (const r of data) {
    const mid = r.manager_id as string;
    if (out.has(mid)) continue;
    out.set(mid, {
      teamValue: (r.team_value as number) ?? null,
      cash: (r.cash as number) ?? null,
      points: (r.points as number) ?? null,
    });
  }
  return out;
}

/**
 * Kader-Momentum je Manager: Summe der heutigen Marktwert-Änderungen aller
 * seiner Kaderspieler (jüngster player_mv_daily-Snapshot minus Vortags-Snapshot).
 * Jeder Spieler wird täglich ~22 Uhr aktualisiert; die Summe zeigt, wie viel
 * Marktwert der Kader gerade gewinnt/verliert. Leer, solange < 2 Snapshot-Tage
 * vorliegen.
 */
/**
 * Jüngstes ECHTES Marktwert-Tagespaar einer Liga. Ein Snapshot-Tag, an dem sich
 * ligaweit (fast) kein Marktwert gegenüber dem Vortag geändert hat, wurde vor
 * dem nächtlichen Kickbase-Update aufgenommen (Duplikat des Vortags) — er wird
 * übersprungen, sonst zeigen Kader-Momentum und „Entwicklung seit gestern"
 * überall 0. Liefert den Ankertag D (mit D−1 vorhanden) und alle Werte der
 * letzten Tage (player_id → mv je Datum). Je Request gecacht.
 */
interface MvDayAnchor {
  day: string;
  prev: string;
  byDate: Map<string, Map<string, number>>;
}
const isoMinusDays = (iso: string, n: number) =>
  new Date(Date.parse(iso + "T00:00:00Z") - n * 86_400_000).toISOString().slice(0, 10);

const getMvDayAnchor = cache(async (leagueId: string): Promise<MvDayAnchor | null> => {
  const supabase = await getReadClient();
  if (!supabase) return null;
  const { data: latestRow } = await supabase
    .from("player_mv_daily")
    .select("snap_date")
    .eq("league_id", leagueId)
    .order("snap_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  const latest = latestRow?.snap_date as string | undefined;
  if (!latest) return null;

  // Die letzten 8 Tage laden (paginiert: ~250 Spieler × 8 Tage > 1000 Zeilen).
  const rows = await fetchAllRows<Record<string, unknown>>((from, to) =>
    supabase
      .from("player_mv_daily")
      .select("player_id, market_value, snap_date")
      .eq("league_id", leagueId)
      .gte("snap_date", isoMinusDays(latest, 8))
      .order("snap_date", { ascending: false })
      .order("player_id", { ascending: true })
      .range(from, to),
  );
  const byDate = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const mv = r.market_value as number | null;
    if (mv == null) continue;
    const d = r.snap_date as string;
    const m = byDate.get(d) ?? new Map<string, number>();
    m.set(r.player_id as string, mv);
    byDate.set(d, m);
  }

  const pick = pickMvAnchorDay(byDate);
  return pick ? { ...pick, byDate } : null;
});

async function getSquadMvGrowth(leagueId: string): Promise<Map<string, number>> {
  const supabase = await getReadClient();
  const out = new Map<string, number>();
  if (!supabase) return out;

  const anchor = await getMvDayAnchor(leagueId);
  if (!anchor) return out;
  const cur = anchor.byDate.get(anchor.day)!;
  const old = anchor.byDate.get(anchor.prev)!;

  // Spieler → Manager zuordnen und die Deltas je Manager aufsummieren.
  const { data: sq } = await supabase
    .from("squad_players")
    .select("manager_id, player_id")
    .eq("league_id", leagueId);
  for (const s of sq ?? []) {
    const pid = s.player_id as string;
    const c = cur.get(pid);
    const o = old.get(pid);
    if (c == null || o == null) continue;
    const mid = s.manager_id as string;
    out.set(mid, (out.get(mid) ?? 0) + (c - o));
  }
  return out;
}

/** Eigener exakter Kontostand je Spieltag (aus user_budget; RLS = nur eigene). */
async function getMyBudget(leagueId: string): Promise<Map<number, number>> {
  const supabase = await getReadClient();
  const out = new Map<number, number>();
  if (!supabase) return out;
  const { data } = await supabase
    .from("user_budget")
    .select("day, cash_actual")
    .eq("league_id", leagueId);
  for (const r of data ?? []) {
    if (r.cash_actual != null) out.set(r.day as number, r.cash_actual as number);
  }
  return out;
}

export async function getLeagues(): Promise<LeagueLite[]> {
  const supabase = await getReadClient();
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("leagues")
    .select(
      "id, name, start_budget, is_default, game_mode, tracking_since, include_history, bonus_mode",
    )
    .order("name");
  if (error || !data) return [];
  return data.map((l) => ({
    id: l.id as string,
    name: l.name as string,
    startBudget: (l.start_budget as number) ?? START_BUDGET,
    isDefault: Boolean(l.is_default),
    gameMode: (l.game_mode as number) ?? null,
    trackingSince: (l.tracking_since as string) ?? null,
    includeHistory: l.include_history == null ? true : Boolean(l.include_history),
    bonusMode: (l.bonus_mode as string) ?? "matchday",
  }));
}

export async function resolveLeague(requested?: string): Promise<LeagueLite | null> {
  const leagues = await getLeagues();
  if (leagues.length === 0) return null;
  if (requested) {
    const hit = leagues.find((l) => l.id === requested);
    if (hit) return hit;
  }
  return leagues.find((l) => l.isDefault) ?? leagues[0] ?? null;
}

async function getLatestDay(leagueId: string): Promise<number | null> {
  const supabase = await getReadClient();
  if (!supabase) return null;
  // Nach jüngstem Snapshot (ts) ordnen, NICHT nach Spieltagsnummer: bei einem
  // Saisonwechsel startet die Nummerierung neu bei 1, und MAX(day) würde den
  // veralteten Vorsaison-Spieltag (34) statt des aktuellen (1) liefern.
  const { data, error } = await supabase
    .from("manager_snapshots")
    .select("day")
    .eq("league_id", leagueId)
    .order("ts", { ascending: false })
    .limit(1);
  if (error || !data || data.length === 0) return null;
  return (data[0]?.day as number) ?? null;
}

/** Alle Transfers einer Liga, gebündelt nach „besitzendem" Manager. */
async function getTransfersByManager(
  leagueId: string,
): Promise<Map<string, TransferLite[]>> {
  const supabase = await getReadClient();
  const byManager = new Map<string, TransferLite[]>();
  if (!supabase) return byManager;
  // Alle Transfers paginiert laden (sonst kappt PostgREST bei 1000 Zeilen und
  // die Konto-Rekonstruktion würde ab dem 1001. Ligatransfer verfälscht).
  const data = await fetchAllRows<Record<string, unknown>>((from, to) =>
    supabase
      .from("transfers")
      .select("id, player_id, from_manager, to_manager, direction, price, ts, mv_at_time")
      .eq("league_id", leagueId)
      .order("ts", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to),
  );
  if (data.length === 0) return byManager;

  // Spielernamen für alle referenzierten IDs auflösen (Fallback `#<id>`).
  const pids = [...new Set(data.map((r) => r.player_id as string))];
  const names = new Map<string, string>();
  if (pids.length > 0) {
    const { data: pdata } = await supabase
      .from("players")
      .select("id, name")
      .in("id", pids);
    for (const p of pdata ?? []) names.set(p.id as string, p.name as string);
  }

  for (const t of data) {
    const direction = (t.direction as Direction) ?? "buy";
    const owner = direction === "buy" ? (t.to_manager as string) : (t.from_manager as string);
    if (!owner) continue;
    const pid = t.player_id as string;
    const row: TransferLite = {
      id: t.id as string,
      playerId: pid,
      playerName: names.get(pid) ?? `#${pid}`,
      direction,
      price: (t.price as number) ?? 0,
      ts: (t.ts as string) ?? null,
      mvAtTime: (t.mv_at_time as number) ?? null,
    };
    const arr = byManager.get(owner) ?? [];
    arr.push(row);
    byManager.set(owner, arr);
  }
  // Rückgängig gemachte Transfers (doppelte Aktion ohne Gegenbuchung) entfernen.
  for (const [mid, list] of byManager) {
    byManager.set(
      mid,
      dropRevertedTransfers(list, (t) => ({ player: t.playerId, direction: t.direction, ts: t.ts })),
    );
  }
  return byManager;
}

/**
 * Prüf-Anker des eigenen Managers für das Prämien-Modell (income.ts):
 * Käufe/Verkäufe (seit Tracking), Punkte, Korrekturen und der EXAKTE
 * Kontostand aus /me/budget. Null, wenn kein eigener Manager/exakter Wert
 * bekannt ist. `transfers` kann durchgereicht werden (keine Doppel-Ladung).
 */
async function getOwnAnchor(
  league: LeagueLite,
  opts: { transfers?: Map<string, TransferLite[]>; myAccess?: MyAccess | null } = {},
): Promise<OwnAnchorInput | null> {
  const supabase = await getReadClient();
  if (!supabase) return null;
  const myAccess = opts.myAccess ?? (await getMyAccess());
  if (!myAccess) return null;
  const mid = myAccess.kbManagerId;
  const day = await getLatestDay(league.id);
  if (day == null) return null;
  const actual = (await getMyBudget(league.id)).get(day) ?? null;
  if (actual == null) return null;

  const { data: snap } = await supabase
    .from("manager_snapshots")
    .select("points")
    .eq("league_id", league.id)
    .eq("manager_id", mid)
    .eq("day", day)
    .maybeSingle();
  const adjustment = (await getAdjustmentSums(league.id)).get(mid) ?? 0;

  const transfers = opts.transfers ?? (await getTransfersByManager(league.id));
  const sinceMs = league.trackingSince ? Date.parse(league.trackingSince) : null;
  const mine = (transfers.get(mid) ?? []).filter(
    (t) => sinceMs == null || (t.ts != null && Date.parse(t.ts) >= sinceMs),
  );
  let buys = 0;
  let sells = 0;
  for (const t of mine) {
    if (t.direction === "buy") buys += t.price;
    else sells += t.price;
  }
  return {
    buys,
    sells,
    points: (snap?.points as number) ?? null,
    adjustment,
    actual,
  };
}

export interface HiddenManagerLite {
  id: string;
  name: string;
}

export interface ManagerTable {
  day: number | null;
  rows: ManagerTableRow[];
  /** Global ausgeblendete Manager dieser Liga (aus rows entfernt) — für die Wiederherstellungs-Liste. */
  hidden: HiddenManagerLite[];
}

export async function getManagerTable(
  league: LeagueLite,
): Promise<ManagerTable> {
  const supabase = await getReadClient();
  if (!supabase) return { day: null, rows: [], hidden: [] };
  const day = await getLatestDay(league.id);
  if (day == null) return { day: null, rows: [], hidden: [] };

  const { data: rawSnaps, error } = await supabase
    .from("manager_snapshots")
    .select("manager_id, team_value, points, streak, squad_size, points_series, ts")
    .eq("league_id", league.id)
    .eq("day", day);
  if (error || !rawSnaps) return { day, rows: [], hidden: [] };
  // Nur Manager, die aktuell in der Liga sind (ehemalige Mitglieder nach einem
  // Reset ausblenden); leerer Kader nach dem Reset = 0 € Kaderwert, 0 Punkte.
  const data = currentSnapshotRows(rawSnaps, league.trackingSince).map((s) => {
    const n = normalizeEmptySquad(s);
    return { ...s, team_value: n.teamValue, points: n.points };
  });

  // Manager separat laden und im Code mergen (robuster als PostgREST-Embed
  // über den zusammengesetzten FK).
  const { data: mgrData } = await supabase
    .from("managers")
    .select("id, name, is_me")
    .eq("league_id", league.id);
  const mgrMap = new Map<string, { name?: string; is_me?: boolean }>();
  for (const m of mgrData ?? []) {
    mgrMap.set(m.id as string, { name: m.name as string, is_me: Boolean(m.is_me) });
  }

  const transfers = await getTransfersByManager(league.id);
  const resetDate = league.trackingSince ? league.trackingSince.slice(0, 10) : null;
  // „Ich" + exakter Kontostand kommen jetzt pro Nutzer aus league_access /
  // user_budget (nicht mehr aus managers.is_me / snapshots.cash_actual).
  const [myAccess, myBudget, adjustments, tvDeltas, hiddenIds, prevMetrics, mvGrowth] =
    await Promise.all([
      getMyAccess(),
      getMyBudget(league.id),
      getAdjustmentSums(league.id),
      getTeamValueDeltas(league.id, resetDate),
      getHiddenManagerIds(league.id),
      getPrevManagerMetrics(league.id, resetDate),
      getSquadMvGrowth(league.id),
    ]);
  const myCashActual = myBudget.get(day) ?? null;
  const now = Date.now();
  // Täglicher Login-Bonus als Tages-Summe ab Reset (10k → 100k/Tag), Annahme
  // täglich aktiv — für ALLE Gegner gleich. Fließt in die Rekonstruktion; das
  // eigene Konto bleibt exakt aus user_budget.
  const loginBonus = loginBonusSinceReset(league.trackingSince, now);
  // Ab Startzeitpunkt rechnen: Kontostand/Aktivität nur aus Transfers seit dem
  // Tracking-Start (start_budget ist die Budget-Basis genau zu diesem Zeitpunkt).
  const sinceMs = league.trackingSince ? Date.parse(league.trackingSince) : null;

  // Prämien nach der verifizierten Kickbase-Regel: Login-Bonus + 1.000 € je
  // Saisonpunkt (Manager-Modus) + Korrekturen. Der eigene exakte Kontostand dient
  // nur als Prüfung (Rest-Differenz im Kalibrierungs-Panel).
  const finByMid = new Map<string, ManagerFin>();
  for (const s of data) {
    const mid = s.manager_id as string;
    const allT = transfers.get(mid);
    const myT =
      sinceMs != null && allT ? allT.filter((t) => t.ts != null && Date.parse(t.ts) >= sinceMs) : allT ?? [];
    let buys = 0;
    let sells = 0;
    for (const t of myT) {
      if (t.direction === "buy") buys += t.price;
      else sells += t.price;
    }
    finByMid.set(mid, {
      buys,
      sells,
      points: (s.points as number) ?? null,
      adjustment: adjustments.get(mid) ?? 0,
    });
  }
  const ownMid = myAccess?.kbManagerId ?? null;
  const ownFin = ownMid ? finByMid.get(ownMid) ?? null : null;
  const income = buildIncomeModel({
    startBudget: league.startBudget,
    loginBonus,
    gameMode: league.gameMode,
    anchor: ownFin && myCashActual != null ? { ...ownFin, actual: myCashActual } : null,
  });

  const rows: ManagerTableRow[] = data.map((s) => {
    const mid = s.manager_id as string;
    const mgr = mgrMap.get(mid);
    // is_me: der Manager, dessen ID = kb_manager_id des Nutzers (aus league_access).
    // Fallback auf managers.is_me nur, wenn kein Liga-Zugang bekannt ist.
    const isMe = myAccess ? mid === myAccess.kbManagerId : Boolean(mgr?.is_me);
    const teamValue = (s.team_value as number) ?? null;
    const allTransfers = transfers.get(mid);
    const myTransfers =
      sinceMs != null && allTransfers
        ? allTransfers.filter((t) => t.ts != null && Date.parse(t.ts) >= sinceMs)
        : allTransfers;

    // Jüngster Transfer → Aktivität (Tage seit letztem Transfer).
    let latestTransferMs: number | null = null;
    if (myTransfers) {
      for (const t of myTransfers) {
        const ms = t.ts ? Date.parse(t.ts) : NaN;
        if (!Number.isNaN(ms) && (latestTransferMs == null || ms > latestTransferMs)) {
          latestTransferMs = ms;
        }
      }
    }
    const lastActiveDays =
      latestTransferMs != null ? Math.max(0, Math.floor((now - latestTransferMs) / 86_400_000)) : null;

    // Kontostand: für den EIGENEN Manager der exakte Wert aus /me/budget
    // (user_budget, nutzer-privat), sonst Rekonstruktion aus Transfers (Näherung)
    // inkl. vollem Login-Bonus (Tages-Summe ab Reset, für alle Gegner gleich).
    const cashActual = isMe ? myCashActual : null;
    const fin = finByMid.get(mid) ?? {
      buys: 0,
      sells: 0,
      points: (s.points as number) ?? null,
      adjustment: adjustments.get(mid) ?? 0,
    };
    const reconstructed =
      league.startBudget > 0
        ? reconstructCash(myTransfers ?? [], {
            startBudget: league.startBudget,
            prizes: income.prizesFor(fin),
          })
        : null;
    const cash = cashActual ?? reconstructed;
    const cashExact = cashActual != null;
    const bid = cash != null && teamValue != null ? maxBid(cash, teamValue) : null;
    const total = cash != null && teamValue != null ? cash + teamValue : null;
    const liquidity = total != null && total > 0 && cash != null ? cash / total : null;
    const prev = prevMetrics.get(mid);

    return {
      id: mid,
      name: mgr?.name ?? mid,
      isMe,
      teamValue,
      teamValueDeltaPct: tvDeltas.get(mid) ?? null,
      squadMvGrowth: mvGrowth.get(mid) ?? null,
      prevTeamValue: prev?.teamValue ?? null,
      prevCash: prev?.cash ?? null,
      prevPoints: prev?.points ?? null,
      points: (s.points as number) ?? null,
      streak: (s.streak as number) ?? null,
      squadSize: (s.squad_size as number) ?? null,
      cash,
      cashExact,
      maxBid: bid,
      total,
      liquidity,
      lastActiveDays,
      transferCount: myTransfers?.length ?? 0,
      pointsSeries: (s.points_series as (number | null)[]) ?? null,
      loginBonus: league.trackingSince ? loginBonus : null,
      active: teamValue != null || (s.points as number) != null,
    };
  });

  // Global ausgeblendete Manager (z. B. nicht mitspielende Admins) aus der
  // Auswertung entfernen — dadurch fallen sie automatisch aus Ranking, Ø-Werten
  // und allen Insights, die auf `rows` aufbauen. Für die Wiederherstellung
  // werden sie separat als `hidden` zurückgegeben.
  const hidden: HiddenManagerLite[] = [];
  const visible = rows.filter((r) => {
    if (!hiddenIds.has(r.id)) return true;
    hidden.push({ id: r.id, name: r.name });
    return false;
  });

  // Platzierungs-Pfeile werden jetzt im Client (ManagerTable) berechnet — sie
  // reagieren auf die aktuell sortierte Spalte (Gesamtwert, Kaderwert, Konto, …)
  // und vergleichen den heutigen Rang gegen den Rang, den der Vortags-Snapshot
  // (prevTeamValue/prevCash/prevPoints) für dieselbe Kennzahl ergibt.

  // Sortierung: aktive nach Saisonpunkten, inaktive ans Ende.
  visible.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    return (b.points ?? -1) - (a.points ?? -1);
  });

  hidden.sort((a, b) => a.name.localeCompare(b.name));
  return { day, rows: visible, hidden };
}

export interface ManagerDetail {
  id: string;
  name: string;
  isMe: boolean;
  day: number | null;
  teamValue: number | null;
  points: number | null;
  streak: number | null;
  squadSize: number | null;
  cash: number | null;
  maxBid: number | null;
  /** Summe der manuellen Korrekturen (Strafen/Boni), die ins Konto einfließen. */
  adjustment: number;
  transfers: TransferLite[];
  trade: ReturnType<typeof realizedProfitFIFO>;
  bought: number;
  sold: number;
  history: { day: number; teamValue: number | null; points: number | null }[];
}

export async function getManagerDetail(
  league: LeagueLite,
  managerId: string,
): Promise<ManagerDetail | null> {
  const supabase = await getReadClient();
  if (!supabase) return null;

  const { data: mgrData } = await supabase
    .from("managers")
    .select("id, name, is_me")
    .eq("league_id", league.id)
    .eq("id", managerId)
    .limit(1);
  const mgr = mgrData?.[0];
  if (!mgr) return null;

  const { data: snaps } = await supabase
    .from("manager_snapshots")
    .select("day, team_value, points, streak, squad_size")
    .eq("league_id", league.id)
    .eq("manager_id", managerId)
    // Chronologisch nach ts (nicht nach Spieltagsnummer) — sonst gilt beim
    // Saisonwechsel der veraltete Vorsaison-Spieltag als „aktuell".
    .order("ts", { ascending: true });

  const history = (snaps ?? []).map((s) => {
    // Leerer Kader (nach Reset liefert Kickbase null) = 0 € Kaderwert, 0 Punkte.
    const n = normalizeEmptySquad(s);
    return {
      day: s.day as number,
      teamValue: n.teamValue,
      points: n.points,
      streak: (s.streak as number) ?? null,
      squadSize: (s.squad_size as number) ?? null,
    };
  });
  const latest = history.length > 0 ? history[history.length - 1] : null;

  // „Ich" pro Nutzer (league_access); exakter Kontostand aus user_budget.
  const myAccess = await getMyAccess();
  const isMe = myAccess ? managerId === myAccess.kbManagerId : Boolean(mgr.is_me);
  const cashActual =
    isMe && latest?.day != null ? ((await getMyBudget(league.id)).get(latest.day) ?? null) : null;
  const sinceMs = league.trackingSince ? Date.parse(league.trackingSince) : null;
  const transfersByManager = await getTransfersByManager(league.id);
  const transfers = (transfersByManager.get(managerId) ?? [])
    .filter((t) => sinceMs == null || (t.ts != null && Date.parse(t.ts) >= sinceMs))
    .sort((a, b) => (b.ts ?? "").localeCompare(a.ts ?? ""));

  // Eigener Manager: exakter Kontostand aus /me/budget, sonst Rekonstruktion nach
  // der Kickbase-Regel (Login-Bonus + 1.000 €/Saisonpunkt + Korrekturen).
  const loginBonus = loginBonusSinceReset(league.trackingSince, Date.now());
  const adjustment = (await getAdjustmentSums(league.id)).get(managerId) ?? 0;
  const income = buildIncomeModel({
    startBudget: league.startBudget,
    loginBonus,
    gameMode: league.gameMode,
  });
  let buysSince = 0;
  let sellsSince = 0;
  for (const t of transfers) {
    if (t.direction === "buy") buysSince += t.price;
    else sellsSince += t.price;
  }
  const finThis: ManagerFin = {
    buys: buysSince,
    sells: sellsSince,
    points: latest?.points ?? null,
    adjustment,
  };
  const reconstructed =
    league.startBudget > 0
      ? reconstructCash(transfers, {
          startBudget: league.startBudget,
          prizes: income.prizesFor(finThis),
        })
      : null;
  const cash = cashActual != null ? cashActual : reconstructed;
  const teamValue = latest?.teamValue ?? null;
  const bid = cash != null && teamValue != null ? maxBid(cash, teamValue) : null;

  const bought = transfers
    .filter((t) => t.direction === "buy")
    .reduce((s, t) => s + t.price, 0);
  const sold = transfers
    .filter((t) => t.direction === "sell")
    .reduce((s, t) => s + t.price, 0);

  const trade = realizedProfitFIFO(
    transfers.map((t) => ({
      player_id: t.playerId,
      direction: t.direction,
      price: t.price,
      ts: t.ts ?? "",
    })),
  );

  return {
    id: managerId,
    name: (mgr.name as string) ?? managerId,
    isMe,
    day: latest?.day ?? null,
    teamValue,
    points: latest?.points ?? null,
    streak: latest?.streak ?? null,
    squadSize: latest?.squadSize ?? null,
    cash,
    maxBid: bid,
    adjustment,
    transfers,
    trade,
    bought,
    sold,
    history,
  };
}

// ---------- M6: Markt ----------

export interface MarketListing {
  playerId: string;
  playerName: string;
  position: string | null;
  team: string | null;
  marketValue: number | null;
  price: number | null;
  offeredBy: string | null;
  offeredByName: string | null;
  /** Beginn des Angebots. */
  start: string | null;
  /** Ende des Angebots; null = Kickbase hat keine Restzeit geliefert. */
  end: string | null;
  /** Marktwert-Trend: 1 = steigend, 2 = fallend, null = unbekannt. */
  trend: number | null;
}

export async function getMarket(league: LeagueLite): Promise<MarketListing[]> {
  const supabase = await getReadClient();
  if (!supabase) return [];
  const { data: all, error } = await supabase
    .from("market_log")
    .select(
      "player_id, price, market_value, offered_by, offered_by_name, expiry_ts, ends_at, on_market, trend",
    )
    .eq("league_id", league.id)
    .eq("on_market", true)
    .order("market_value", { ascending: false });
  if (error || !all) return [];
  // Zwischen zwei Läufen abgelaufene Angebote sofort ausblenden.
  const now = Date.now();
  const data = all.filter((r) => r.ends_at == null || Date.parse(r.ends_at as string) > now);

  const ids = [...new Set(data.map((r) => r.player_id as string))];
  const players = new Map<string, { name?: string; position?: string; team?: string }>();
  if (ids.length > 0) {
    const { data: pdata } = await supabase
      .from("players")
      .select("id, name, position, team")
      .in("id", ids);
    for (const p of pdata ?? []) {
      players.set(p.id as string, {
        name: p.name as string,
        position: p.position as string,
        team: p.team as string,
      });
    }
  }

  return data.map((r) => {
    const p = players.get(r.player_id as string);
    return {
      playerId: r.player_id as string,
      playerName: p?.name ?? `#${r.player_id}`,
      position: p?.position ?? null,
      team: p?.team ?? null,
      marketValue: (r.market_value as number) ?? null,
      price: (r.price as number) ?? null,
      offeredBy: (r.offered_by as string) ?? null,
      offeredByName: (r.offered_by_name as string) ?? null,
      start: (r.expiry_ts as string) ?? null,
      end: (r.ends_at as string) ?? null,
      trend: (r.trend as number) ?? null,
    };
  });
}

export interface TopPlayer {
  playerId: string;
  name: string;
  position: string | null;
  team: string | null;
  points: number | null;
  avgPoints: number | null;
  marketValue: number | null;
  ownerId: string;
  ownerName: string;
}

/** Top-Spieler der Liga (aus dem Kaderbestand), sortiert nach Saisonpunkten. */
export async function getTopPlayers(league: LeagueLite, limit = 50): Promise<TopPlayer[]> {
  const supabase = await getReadClient();
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("squad_players")
    .select("player_id, manager_id, points, avg_points, market_value, position")
    .eq("league_id", league.id)
    .order("points", { ascending: false, nullsFirst: false })
    .limit(limit);
  if (error || !data || data.length === 0) return [];

  const pids = [...new Set(data.map((r) => r.player_id as string))];
  const mids = [...new Set(data.map((r) => r.manager_id as string))];
  const [pRes, mRes] = await Promise.all([
    supabase.from("players").select("id, name, position, team").in("id", pids),
    supabase.from("managers").select("id, name").eq("league_id", league.id).in("id", mids),
  ]);
  const pmap = new Map<string, { name?: string; position?: string; team?: string }>();
  for (const p of pRes.data ?? [])
    pmap.set(p.id as string, { name: p.name as string, position: p.position as string, team: p.team as string });
  const mmap = new Map<string, string>();
  for (const m of mRes.data ?? []) mmap.set(m.id as string, (m.name as string) ?? (m.id as string));

  return data.map((r) => {
    const pid = r.player_id as string;
    const meta = pmap.get(pid);
    return {
      playerId: pid,
      name: meta?.name ?? `#${pid}`,
      position: meta?.position ?? (r.position as string) ?? null,
      team: meta?.team ?? null,
      points: (r.points as number) ?? null,
      avgPoints: (r.avg_points as number) ?? null,
      marketValue: (r.market_value as number) ?? null,
      ownerId: r.manager_id as string,
      ownerName: mmap.get(r.manager_id as string) ?? (r.manager_id as string),
    };
  });
}

export interface SquadLandscape {
  /** Wie viele der Top-N-Spieler (nach Punkten) hält jeder Manager. */
  starHolders: {
    managerId: string;
    managerName: string;
    isMe: boolean;
    count: number;
    points: number;
    marketValue: number;
  }[];
  /** Meine wertvollsten/punktbesten Spieler (nur eigener Kader). */
  myAssets: {
    playerId: string;
    name: string;
    position: string | null;
    points: number | null;
    marketValue: number | null;
  }[];
  /** Wie viele Top-N-Spieler ich selbst halte (Schnellblick). */
  myStars: number;
  topN: number;
  /** true, wenn ein eigener Manager (is_me) in dieser Liga bekannt ist. */
  hasMe: boolean;
}

/**
 * Spieler-Landschaft: Wo sitzen die Stars der Liga? In Kickbase gehört jeder
 * Spieler genau einem Manager — daher zählen wir, wie viele der Top-N-Spieler
 * (nach Saisonpunkten) jeder Manager hält, plus die eigenen Top-Assets.
 */
export async function getSquadLandscape(
  league: LeagueLite,
  topN = 20,
): Promise<SquadLandscape | null> {
  const supabase = await getReadClient();
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("squad_players")
    .select("player_id, manager_id, points, avg_points, market_value, position")
    .eq("league_id", league.id);
  if (error || !data || data.length === 0) return null;

  const mids = [...new Set(data.map((r) => r.manager_id as string))];
  const pids = [...new Set(data.map((r) => r.player_id as string))];
  const [mRes, pRes] = await Promise.all([
    supabase.from("managers").select("id, name, is_me").eq("league_id", league.id).in("id", mids),
    supabase.from("players").select("id, name, position").in("id", pids),
  ]);
  const mmap = new Map<string, { name: string; isMe: boolean }>();
  for (const m of mRes.data ?? [])
    mmap.set(m.id as string, { name: (m.name as string) ?? (m.id as string), isMe: Boolean(m.is_me) });
  const pmap = new Map<string, { name?: string; position?: string }>();
  for (const p of pRes.data ?? [])
    pmap.set(p.id as string, { name: p.name as string, position: p.position as string });
  const meId = [...mmap.entries()].find(([, v]) => v.isMe)?.[0] ?? null;

  // Top-N-Spieler nach Punkten → Verteilung auf Manager.
  const byPoints = [...data].sort((a, b) => ((b.points as number) ?? -1) - ((a.points as number) ?? -1));
  const top = byPoints.slice(0, topN);
  const holders = new Map<string, { count: number; points: number; marketValue: number }>();
  for (const r of top) {
    const mid = r.manager_id as string;
    const h = holders.get(mid) ?? { count: 0, points: 0, marketValue: 0 };
    h.count += 1;
    h.points += (r.points as number) ?? 0;
    h.marketValue += (r.market_value as number) ?? 0;
    holders.set(mid, h);
  }
  const starHolders = [...holders.entries()]
    .map(([mid, h]) => ({
      managerId: mid,
      managerName: mmap.get(mid)?.name ?? mid,
      isMe: Boolean(mmap.get(mid)?.isMe),
      count: h.count,
      points: h.points,
      marketValue: h.marketValue,
    }))
    .sort((a, b) => b.count - a.count || b.points - a.points);

  const myAssets = meId
    ? data
        .filter((r) => (r.manager_id as string) === meId)
        .map((r) => ({
          playerId: r.player_id as string,
          name: pmap.get(r.player_id as string)?.name ?? `#${r.player_id}`,
          position: pmap.get(r.player_id as string)?.position ?? (r.position as string) ?? null,
          points: (r.points as number) ?? null,
          marketValue: (r.market_value as number) ?? null,
        }))
        .sort((a, b) => (b.points ?? -1) - (a.points ?? -1))
        .slice(0, 6)
    : [];
  const myStars = meId ? (holders.get(meId)?.count ?? 0) : 0;

  return { starHolders, myAssets, myStars, topN, hasMe: meId != null };
}

export interface MySquadPlayer {
  playerId: string;
  name: string;
  position: string | null;
  team: string | null;
  marketValue: number | null;
  points: number | null;
  avgPoints: number | null;
  /** Status aus dem squad-Endpunkt: 0 = fit, >0 = angeschlagen/Ausfall. */
  status: number | null;
  /** Startelf-Wahrscheinlichkeit (Kickbase `lst`); Roh-Code, Zuordnung folgt. */
  lineupStatus: number | null;
  /** Aufstellungs-Reihenfolge (0 = TW, 1..10 = Feld); null = nicht aufgestellt (Bank). */
  lineupOrder: number | null;
  /** Startelf-Wahrscheinlichkeit (Kickbase `prob`, 1 = sicher … 5 = spielt nicht). */
  prob: number | null;
  /** Letzter Kaufpreis (aus Transfers) — null, wenn nicht erfasst. */
  buyPrice: number | null;
  /** Unrealisierter Transfergewinn = Marktwert − Kaufpreis. */
  profit: number | null;
  /** Marktwert-Änderung seit gestern (heute − gestern) + Prozent (Basis gestern). */
  mvChangeDay: number | null;
  mvChangeDayPct: number | null;
  /** Marktwert-Änderung vorgestern→gestern + Prozent (Basis vorgestern). */
  mvChangePrev: number | null;
  mvChangePrevPct: number | null;
}

export interface MySquad {
  managerId: string;
  rows: MySquadPlayer[];
  teamValue: number;
  totalProfit: number;
}

/**
 * Eigener Kader mit allen erfassten Infos (Marktwert, Punkte, Ø, Status) plus
 * berechnetem Transfergewinn je Spieler (Marktwert − letzter Kaufpreis).
 */
export async function getMySquad(league: LeagueLite): Promise<MySquad | null> {
  const access = await getMyAccess();
  if (!access) return null;
  return getManagerSquad(league, access.kbManagerId);
}

/**
 * Kader EINES beliebigen Managers (für die Manager-Detailseite). Gleiche Infos
 * wie getMySquad: Marktwert, Punkte, Ø, Status, letzter Kaufpreis & Gewinn aus
 * der Transferhistorie dieses Managers. Marktwert-Momentum (mv_prev*) ist nur
 * für den eigenen Kader befüllt → bei Gegnern dort „—".
 */
export async function getManagerSquad(
  league: LeagueLite,
  managerId: string,
): Promise<MySquad | null> {
  const supabase = await getReadClient();
  if (!supabase) return null;
  const mid = managerId;

  const { data } = await supabase
    .from("squad_players")
    .select("player_id, points, avg_points, market_value, position, status, lineup_status, lineup_order")
    .eq("league_id", league.id)
    .eq("manager_id", mid)
    .order("market_value", { ascending: false, nullsFirst: false });
  if (!data || data.length === 0) return { managerId: mid, rows: [], teamValue: 0, totalProfit: 0 };

  const pids = [...new Set(data.map((r) => r.player_id as string))];
  const { data: pdata } = await supabase
    .from("players")
    .select("id, name, position, team, lineup_prob")
    .in("id", pids);
  const pmap = new Map<string, { name?: string; position?: string; team?: string; prob?: number | null }>();
  for (const p of pdata ?? [])
    pmap.set(p.id as string, {
      name: p.name as string,
      position: p.position as string,
      team: p.team as string,
      prob: (p.lineup_prob as number) ?? null,
    });

  // Marktwert-Tagesentwicklung für ALLE Kaderspieler aus den nächtlichen
  // player_mv_daily-Snapshots: die DREI jüngsten Snapshots je Spieler.
  //   „seit gestern"  = jüngster − vorletzter Snapshot
  //   „vorgestern"    = vorletzter − drittletzter Snapshot
  // Wir vergleichen bewusst Snapshot-gegen-Snapshot (nicht den Live-Marktwert
  // aus squad_players gegen den jüngsten Snapshot): der Live-Wert stammt aus
  // demselben Sammel-Lauf wie der jüngste Snapshot und wäre damit identisch →
  // ergäbe fälschlich „0 €".
  const mvAnchor = await getMvDayAnchor(league.id);
  // player_id → jüngste Snapshots [{date, mv}] (neu→alt), bis zu 8 Tage.
  const mvHist = new Map<string, { date: string; mv: number }[]>();
  if (pids.length > 0) {
    const { data: mvDaily } = await supabase
      .from("player_mv_daily")
      .select("player_id, market_value, snap_date")
      .eq("league_id", league.id)
      .in("player_id", pids)
      .order("snap_date", { ascending: false });
    for (const r of mvDaily ?? []) {
      const pid = r.player_id as string;
      const arr = mvHist.get(pid) ?? [];
      if (arr.length < 8) {
        arr.push({ date: r.snap_date as string, mv: r.market_value as number });
        mvHist.set(pid, arr);
      }
    }
  }

  // Letzter Kaufpreis je Spieler aus den eigenen Transfers.
  const transfers = await getTransfersByManager(league.id);
  const mine = transfers.get(mid) ?? [];
  const lastBuy = new Map<string, { ts: string | null; price: number }>();
  for (const t of mine) {
    if (t.direction !== "buy") continue;
    const cur = lastBuy.get(t.playerId);
    if (!cur || (t.ts ?? "") > (cur.ts ?? "")) lastBuy.set(t.playerId, { ts: t.ts, price: t.price });
  }

  let teamValue = 0;
  let totalProfit = 0;
  const rows: MySquadPlayer[] = data.map((r) => {
    const pid = r.player_id as string;
    const meta = pmap.get(pid);
    const mv = (r.market_value as number) ?? null;
    const buy = lastBuy.get(pid)?.price ?? null;
    const profit = mv != null && buy != null ? mv - buy : null;
    if (mv != null) teamValue += mv;
    if (profit != null) totalProfit += profit;

    // Marktwert-Tagesentwicklung: NUR echte Kalendertag-Nachbarn vergleichen.
    // Der jüngste Snapshot (d0) ist der Anker; „seit gestern" = d0 − (d0−1 Tag),
    // „vorgestern" = (d0−1) − (d0−2). Fehlt der Vortags-Snapshot (Spieler wurde
    // z. B. erst kürzlich in den Kader geholt → Lücke in der Historie), bleibt der
    // Wert leer, statt einen Mehr-Tages-Sprung fälschlich als „seit gestern"
    // auszuweisen.
    const hist = mvHist.get(pid) ?? [];
    const mvOn = (iso: string): number | null => hist.find((e) => e.date === iso)?.mv ?? null;
    let mvChangeDay: number | null = null;
    let mvChangeDayPct: number | null = null;
    let mvChangePrev: number | null = null;
    let mvChangePrevPct: number | null = null;
    // Anker = jüngster ECHTER Snapshot-Tag der Liga (Duplikat-Tage vor dem
    // Kickbase-Update werden übersprungen), sonst der jüngste eigene Snapshot.
    const anchorDay = mvAnchor?.day ?? hist[0]?.date ?? null;
    const v0 = anchorDay ? mvOn(anchorDay) : null;
    if (anchorDay && v0 != null) {
      const base = Date.parse(anchorDay + "T00:00:00Z");
      const dayIso = (offset: number) =>
        new Date(base - offset * 86_400_000).toISOString().slice(0, 10);
      const v1 = mvOn(dayIso(1));
      const v2 = mvOn(dayIso(2));
      if (v1 != null) {
        mvChangeDay = v0 - v1;
        mvChangeDayPct = v1 ? mvChangeDay / v1 : null;
      }
      if (v1 != null && v2 != null) {
        mvChangePrev = v1 - v2;
        mvChangePrevPct = v2 ? mvChangePrev / v2 : null;
      }
    }

    return {
      playerId: pid,
      name: meta?.name ?? `#${pid}`,
      position: meta?.position ?? (r.position as string) ?? null,
      team: meta?.team ?? null,
      marketValue: mv,
      points: (r.points as number) ?? null,
      avgPoints: (r.avg_points as number) ?? null,
      status: (r.status as number) ?? null,
      lineupStatus: (r.lineup_status as number) ?? null,
      lineupOrder: (r.lineup_order as number) ?? null,
      prob: meta?.prob ?? null,
      buyPrice: buy,
      profit,
      mvChangeDay,
      mvChangeDayPct,
      mvChangePrev,
      mvChangePrevPct,
    };
  });
  return { managerId: mid, rows, teamValue, totalProfit };
}

// ---------- News / Signale ----------

/** Kickbase-Statuscodes → lesbares Label (best-effort, konservativ). */
const STATUS_LABELS: Record<number, string> = {
  1: "Verletzt",
  2: "Angeschlagen",
  4: "Aufbautraining",
  8: "Gesperrt",
  16: "Gelb-gesperrt",
  32: "Nicht im Kader",
};
export function statusLabel(status: number | null): string {
  if (status == null || status === 0) return "Fit";
  return STATUS_LABELS[status] ?? "Ausfall/fraglich";
}

export interface InjuryNews {
  playerId: string;
  name: string;
  position: string | null;
  team: string | null;
  status: number;
  label: string;
  managerId: string;
  managerName: string;
  isMine: boolean;
}

export interface MoverNews {
  playerId: string;
  name: string;
  marketValue: number | null;
  change: number;
  changePct: number | null;
}

export interface ExternalInjuryNews {
  playerName: string;
  teamName: string | null;
  type: string | null;
  reason: string | null;
  fixtureDate: string | null;
  kbPlayerId: string | null;
}

export interface LeagueNews {
  injuries: InjuryNews[];
  risers: MoverNews[];
  fallers: MoverNews[];
  externalInjuries: ExternalInjuryNews[];
}

/**
 * Kickbase-interne Signale für die News-Seite:
 *  - Verletzungen/Ausfälle liga-weit (squad_players.status > 0),
 *  - eigene Marktwert-Gewinner/-Verlierer seit gestern (aus der MV-Historie).
 * Externe Quellen (Transfermarkt, Ligainsider, …) folgen separat.
 */
export async function getLeagueNews(league: LeagueLite): Promise<LeagueNews> {
  const supabase = await getReadClient();
  if (!supabase) return { injuries: [], risers: [], fallers: [], externalInjuries: [] };

  const access = await getMyAccess();
  const myManagerId = access?.kbManagerId ?? null;

  // 1) Ausfälle liga-weit: Kaderspieler mit status > 0.
  const { data: hurt } = await supabase
    .from("squad_players")
    .select("player_id, manager_id, status")
    .eq("league_id", league.id)
    .gt("status", 0);

  const rows = hurt ?? [];
  const pids = [...new Set(rows.map((r) => r.player_id as string))];
  const mids = [...new Set(rows.map((r) => r.manager_id as string))];

  const pmap = new Map<string, { name?: string; position?: string; team?: string }>();
  if (pids.length > 0) {
    const { data } = await supabase.from("players").select("id, name, position, team").in("id", pids);
    for (const p of data ?? [])
      pmap.set(p.id as string, {
        name: p.name as string,
        position: p.position as string,
        team: p.team as string,
      });
  }
  const nmap = new Map<string, string>();
  if (mids.length > 0) {
    const { data } = await supabase.from("managers").select("id, name").eq("league_id", league.id).in("id", mids);
    for (const m of data ?? []) nmap.set(m.id as string, m.name as string);
  }

  const injuries: InjuryNews[] = rows
    .map((r) => {
      const pid = r.player_id as string;
      const mid = r.manager_id as string;
      const status = (r.status as number) ?? 0;
      return {
        playerId: pid,
        name: pmap.get(pid)?.name ?? `#${pid}`,
        position: pmap.get(pid)?.position ?? null,
        team: pmap.get(pid)?.team ?? null,
        status,
        label: statusLabel(status),
        managerId: mid,
        managerName: nmap.get(mid) ?? mid,
        isMine: myManagerId != null && mid === myManagerId,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  // 2) Eigene Marktwert-Bewegungen seit gestern.
  const squad = await getMySquad(league);
  const movers = (squad?.rows ?? [])
    .filter((p) => p.mvChangeDay != null && p.mvChangeDay !== 0)
    .map((p) => ({
      playerId: p.playerId,
      name: p.name,
      marketValue: p.marketValue,
      change: p.mvChangeDay as number,
      changePct: p.mvChangeDayPct,
    }));
  const risers = movers.filter((m) => m.change > 0).sort((a, b) => b.change - a.change).slice(0, 5);
  const fallers = movers.filter((m) => m.change < 0).sort((a, b) => a.change - b.change).slice(0, 5);

  // 3) Externe Ausfälle (api-football), global gespeichert. Kickbase-Treffer
  //    (kb_player_id gesetzt) zuerst — die sind für die Liga am relevantesten.
  const { data: ext } = await supabase
    .from("external_injuries")
    .select("player_name, team_name, type, reason, fixture_date, kb_player_id")
    .order("fixture_date", { ascending: false })
    .limit(60);
  const externalInjuries: ExternalInjuryNews[] = (ext ?? [])
    .map((r) => ({
      playerName: (r.player_name as string) ?? "—",
      teamName: (r.team_name as string) ?? null,
      type: (r.type as string) ?? null,
      reason: (r.reason as string) ?? null,
      fixtureDate: (r.fixture_date as string) ?? null,
      kbPlayerId: (r.kb_player_id as string) ?? null,
    }))
    .sort((a, b) => Number(Boolean(b.kbPlayerId)) - Number(Boolean(a.kbPlayerId)));

  return { injuries, risers, fallers, externalInjuries };
}

export interface OverpayStat {
  /** Ø Overpay je Kauf (Kaufpreis − Marktwert am Kauftag). */
  avg: number | null;
  /** Summe Overpay über alle erfassten Käufe. */
  total: number;
  /** Anzahl Käufe mit bekanntem Marktwert-zum-Zeitpunkt. */
  count: number;
}

/**
 * Overpay-Statistik eines Managers: gezahlter Aufpreis über dem Marktwert je
 * Kauf. Basis ist `transfers.mv_at_time` (im Collector aus der MV-Kurve
 * gebackfillt). Positiv = über Marktwert gekauft.
 */
export async function getOverpay(league: LeagueLite, managerId: string): Promise<OverpayStat> {
  const supabase = await getReadClient();
  if (!supabase) return { avg: null, total: 0, count: 0 };
  const { data } = await supabase
    .from("transfers")
    .select("price, mv_at_time")
    .eq("league_id", league.id)
    .eq("to_manager", managerId)
    .eq("direction", "buy")
    .gt("price", 0) // 0 € = zugeloster Startkader, kein Kauf
    .not("mv_at_time", "is", null);
  let total = 0;
  let count = 0;
  for (const r of data ?? []) {
    const mv = r.mv_at_time as number | null;
    if (mv == null) continue;
    total += ((r.price as number) ?? 0) - mv;
    count += 1;
  }
  return { avg: count > 0 ? Math.round(total / count) : null, total, count };
}

// ---------- Panik-Barometer (Overpay-Stimmung der Liga) ----------

/** Wählbare Zeitfenster (Tage) und der Overpay-Anteil für „volle Panik". */
export const PANIC_WINDOWS = [1, 3, 7];
const PANIC_FULL_RATIO = 0.4; // 40 % über Marktwert im Schnitt = rot
/** Panik-Verlauf: Anzahl Tagespunkte und rollierendes Fenster je Punkt. */
const PANIC_SERIES_DAYS = 14;
const PANIC_SERIES_ROLL = 3;

export interface PanicBuy {
  playerId: string;
  playerName: string;
  managerId: string;
  managerName: string;
  price: number;
  mv: number;
  overpay: number; // price − mv
  overpayPct: number; // overpay / mv
  ts: string | null;
}

export interface PanicBarometer {
  /** Wertgewichteter Overpay-Anteil der Liga: Σ Overpay ÷ Σ Marktwert. null = keine Daten. */
  ratio: number | null;
  /** 0..1 Panik-Score (für den Tacho). 0 = ruhig/grün, 1 = Panik/rot. */
  score: number;
  /** Anzahl Käufe im Fenster (mit Marktwert-Basis). */
  count: number;
  windowDays: number;
  /** Ø €-Overpay je Kauf im Fenster. */
  avgOverpay: number | null;
  /** Größte Overpay-Käufe (in %) im Fenster. */
  topBuys: PanicBuy[];
}

/** Ein Punkt der Panik-Verlaufskurve (rollierender Overpay-Anteil je Tag). */
export interface PanicPoint {
  date: string;
  /** Wertgewichteter Overpay-Anteil im rollierenden Fenster; null = keine Käufe. */
  ratio: number | null;
}

export interface PanicBarometerSet {
  /** Barometer je wählbarem Zeitfenster (1/3/7 Tage). */
  byWindow: Record<number, PanicBarometer>;
  /** Panik-Verlauf: rollierender Tages-Overpay-Anteil (für die Sparkline). */
  series: PanicPoint[];
}

function emptyPanic(windowDays: number): PanicBarometer {
  return { ratio: null, score: 0, count: 0, windowDays, avgOverpay: null, topBuys: [] };
}

/** Reine Berechnung des Barometers aus einer Kauf-Zeilenmenge (mv > 0). */
function computePanic(
  rows: { playerId: string; managerId: string; price: number; mv: number; ts: string | null }[],
  windowDays: number,
  pmap: Map<string, string>,
  nmap: Map<string, string>,
): PanicBarometer {
  if (rows.length === 0) return emptyPanic(windowDays);
  let sumOverpay = 0;
  let sumMv = 0;
  for (const r of rows) {
    sumOverpay += r.price - r.mv;
    sumMv += r.mv;
  }
  const ratio = sumMv > 0 ? sumOverpay / sumMv : null;
  const score = ratio == null ? 0 : Math.max(0, Math.min(1, ratio / PANIC_FULL_RATIO));
  const avgOverpay = Math.round(sumOverpay / rows.length);
  const topBuys: PanicBuy[] = rows
    .map((r) => ({
      playerId: r.playerId,
      playerName: pmap.get(r.playerId) ?? `#${r.playerId}`,
      managerId: r.managerId,
      managerName: nmap.get(r.managerId) ?? r.managerId,
      price: r.price,
      mv: r.mv,
      overpay: r.price - r.mv,
      overpayPct: (r.price - r.mv) / r.mv,
      ts: r.ts,
    }))
    .filter((b) => b.overpay > 0)
    .sort((a, b) => b.overpayPct - a.overpayPct)
    .slice(0, 5);
  return { ratio, score, count: rows.length, windowDays, avgOverpay, topBuys };
}

/**
 * Panik-Barometer für mehrere Zeitfenster (1/3/7 Tage) in EINER Abfrage: misst
 * die wertgewichteten Transfer-Overpays der Liga (Σ Overpay ÷ Σ Marktwert),
 * damit teure Käufe nicht durch prozentuale Ausreißer bei billigen Spielern
 * verzerrt werden. Viel Overpay = überhitzt/panisch (rot), wenig/negativ = ruhig
 * (grün). Die Käufe des größten Fensters werden einmal geladen und je Fenster
 * clientseitig gefiltert — der Nutzer schaltet ohne Server-Roundtrip um.
 */
export async function getPanicBarometers(
  league: LeagueLite,
  windows: number[] = PANIC_WINDOWS,
): Promise<PanicBarometerSet> {
  const byWindow: Record<number, PanicBarometer> = {};
  for (const w of windows) byWindow[w] = emptyPanic(w);
  const out: PanicBarometerSet = { byWindow, series: [] };
  const supabase = await getReadClient();
  if (!supabase) return out;

  // Genug Historie laden, dass auch der älteste Verlaufspunkt sein rollierendes
  // Fenster füllen kann.
  const lookback = Math.max(...windows, PANIC_SERIES_DAYS + PANIC_SERIES_ROLL);
  const sinceIso = new Date(Date.now() - lookback * 86_400_000).toISOString();
  const data = await fetchAllRows<Record<string, unknown>>((from, to) =>
    supabase
      .from("transfers")
      .select("id, player_id, to_manager, price, mv_at_time, ts")
      .eq("league_id", league.id)
      .eq("direction", "buy")
      .gt("price", 0) // 0 € = zugeloster Startkader, kein Kauf
      .not("mv_at_time", "is", null)
      .gte("ts", sinceIso)
      .order("ts", { ascending: false })
      .order("id", { ascending: true })
      .range(from, to),
  );
  const all = data
    .filter((r) => ((r.mv_at_time as number) ?? 0) > 0)
    .map((r) => ({
      playerId: r.player_id as string,
      managerId: r.to_manager as string,
      price: (r.price as number) ?? 0,
      mv: r.mv_at_time as number,
      ts: (r.ts as string) ?? null,
    }));
  if (all.length === 0) return out;

  // Namen einmalig für alle Käufe im größten Fenster auflösen.
  const pids = [...new Set(all.map((r) => r.playerId))];
  const mids = [...new Set(all.map((r) => r.managerId))];
  const pmap = new Map<string, string>();
  if (pids.length > 0) {
    const { data: pd } = await supabase.from("players").select("id, name").in("id", pids);
    for (const p of pd ?? []) pmap.set(p.id as string, p.name as string);
  }
  const nmap = new Map<string, string>();
  if (mids.length > 0) {
    const { data: md } = await supabase
      .from("managers")
      .select("id, name")
      .eq("league_id", league.id)
      .in("id", mids);
    for (const m of md ?? []) nmap.set(m.id as string, m.name as string);
  }

  const now = Date.now();
  const DAY = 86_400_000;
  for (const w of windows) {
    const cut = now - w * DAY;
    const rws = all.filter((r) => r.ts != null && Date.parse(r.ts) >= cut);
    byWindow[w] = computePanic(rws, w, pmap, nmap);
  }

  // Verlauf: je Tag der letzten PANIC_SERIES_DAYS ein rollierender
  // (PANIC_SERIES_ROLL Tage) wertgewichteter Overpay-Anteil. Der jüngste Punkt
  // endet „jetzt" und entspricht damit dem 3-Tage-Barometer.
  const series: PanicPoint[] = [];
  for (let k = PANIC_SERIES_DAYS - 1; k >= 0; k--) {
    const end = now - k * DAY;
    const start = end - PANIC_SERIES_ROLL * DAY;
    let sumOverpay = 0;
    let sumMv = 0;
    for (const r of all) {
      if (r.ts == null) continue;
      const t = Date.parse(r.ts);
      if (t > start && t <= end) {
        sumOverpay += r.price - r.mv;
        sumMv += r.mv;
      }
    }
    series.push({
      date: new Date(end).toISOString().slice(0, 10),
      ratio: sumMv > 0 ? sumOverpay / sumMv : null,
    });
  }
  out.series = series;
  return out;
}

// ---------- Markt-Potenzial (freier Marktwert vs. Kaufkraft) ----------

export interface MarketPotential {
  /** Gesamter Bundesliga-Marktwert (Σ aller Team-Pools). null = noch nicht erfasst. */
  poolMV: number | null;
  /** In der Liga gebundener Kaderwert (Σ Kaderwerte aller aktiven Manager). */
  ownedMV: number;
  /** Freier Marktwert = Pool − gebunden (nicht besessene Spieler). */
  freeMV: number | null;
  /** Gesamt-Kontostände aller aktiven Manager (Kaufkraft). */
  totalCash: number;
  /** Kaufkraft-Deckung = Kontostände ÷ freier Marktwert (0..1+; null wenn n/a). */
  coverage: number | null;
  /** Anteil des Pools, der bereits gebunden ist (0..1). */
  ownedShare: number | null;
  /** Anzahl erfasster Teams (Vollständigkeit; 18 = komplett). */
  teamCount: number;
}

/**
 * Markt-Potenzial: wie viel Spieler-Wert noch frei im Markt „schlummert"
 * (Bundesliga-Pool − in der Liga gebundene Kaderwerte) und wie er sich zur
 * Kaufkraft (Summe der Kontostände) verhält. Pool aus market_pool (Voll-Pool-
 * Sync), gebundener Wert & Kontostände aus getManagerTable.
 */
export async function getMarketPotential(league: LeagueLite): Promise<MarketPotential | null> {
  const supabase = await getReadClient();
  if (!supabase) return null;

  const { data: pool } = await supabase.from("market_pool").select("total_mv").eq("competition_id", "1");
  const teamCount = (pool ?? []).length;
  const poolMV = teamCount > 0 ? (pool ?? []).reduce((s, r) => s + ((r.total_mv as number) ?? 0), 0) : null;

  const { rows } = await getManagerTable(league);
  const active = rows.filter((r) => r.active);
  const ownedMV = active.reduce((s, r) => s + (r.teamValue ?? 0), 0);
  const totalCash = active.reduce((s, r) => s + (r.cash ?? 0), 0);

  const freeMV = poolMV != null ? Math.max(0, poolMV - ownedMV) : null;
  const coverage = freeMV != null && freeMV > 0 ? totalCash / freeMV : null;
  const ownedShare = poolMV != null && poolMV > 0 ? ownedMV / poolMV : null;

  return { poolMV, ownedMV, freeMV, totalCash, coverage, ownedShare, teamCount };
}

/**
 * Bid-Advisor: Marktangebote + Gebotsberatung (stärkstes konkurrierendes
 * Max-Gebot je Spieler). `advice` ist leer/„unknown", wenn keine belastbaren
 * Max-Gebote vorliegen (z. B. vor dem Reset).
 */
export async function getBidAdvisor(
  league: LeagueLite,
): Promise<{
  listings: MarketListing[];
  advice: Map<string, BidAdvice>;
  suggestions: Map<string, BidSuggestion>;
}> {
  const [{ rows }, listings, buys] = await Promise.all([
    getManagerTable(league),
    getMarket(league),
    getLeagueBuys(league),
  ]);
  const advice = computeBidAdvice(
    rows.map((r) => ({ id: r.id, name: r.name, isMe: r.isMe, maxBid: r.maxBid })),
    listings.map((l) => ({
      playerId: l.playerId,
      floor: l.price ?? l.marketValue ?? null,
      offeredBy: l.offeredBy,
    })),
  );
  const suggestions = new Map<string, BidSuggestion>();
  for (const l of listings) {
    const a = advice.get(l.playerId);
    const s = suggestBid(buys, {
      marketValue: l.marketValue,
      floor: l.price,
      myMaxBid: a?.myMaxBid ?? null,
      topRivalMaxBid: a?.topRivalMaxBid ?? null,
    });
    if (s) suggestions.set(l.playerId, s);
  }
  return { listings, advice, suggestions };
}

/** Echte Käufe der laufenden Runde mit Marktwert am Kauftag. */
async function getLeagueBuys(league: LeagueLite): Promise<LeagueBuy[]> {
  const supabase = await getReadClient();
  if (!supabase) return [];
  const data = await fetchAllRows<Record<string, unknown>>((from, to) =>
    supabase
      .from("transfers")
      .select("id, price, mv_at_time")
      .eq("league_id", league.id)
      .eq("direction", "buy")
      .gt("price", 0)
      .gt("mv_at_time", 0)
      .gte("ts", league.trackingSince ?? "1970-01-01")
      .order("id", { ascending: true })
      .range(from, to),
  );
  return data.map((r) => ({ price: r.price as number, marketValue: r.mv_at_time as number }));
}

// ---------- Scouting-Liste ----------

export interface ScoutingEntry {
  playerId: string;
  playerName: string;
  position: string | null;
  /** Gerade am Markt? */
  listing: { end: string | null; offeredByName: string | null } | null;
  holder: { managerId: string; managerName: string } | null;
  /** Nur für freie Spieler ohne Angebot; null = in dieser Runde noch nie am Markt. */
  forecast: ReturnForecast | null;
}

/** Eigene Scouting-Liste mit Marktstatus, Besitzer oder Rückkehr-Prognose. */
export async function getScouting(
  league: LeagueLite,
  market: MarketListing[],
): Promise<ScoutingEntry[]> {
  const supabase = await getReadClient();
  const ids = await getScoutingIds(league.id);
  if (!supabase || ids.length === 0) return [];
  const since = league.trackingSince ?? "1970-01-01";

  const [players, squad, managers, listings, trades] = await Promise.all([
    supabase.from("players").select("id, name, position").in("id", ids),
    supabase
      .from("squad_players")
      .select("player_id, manager_id")
      .eq("league_id", league.id)
      .in("player_id", ids),
    supabase.from("managers").select("id, name").eq("league_id", league.id),
    fetchAllRows<Record<string, unknown>>((from, to) =>
      supabase
        .from("market_log")
        .select("player_id, expiry_ts, on_market")
        .eq("league_id", league.id)
        .is("offered_by", null)
        .gte("expiry_ts", since)
        .order("expiry_ts", { ascending: true })
        .order("player_id", { ascending: true })
        .range(from, to),
    ),
    fetchAllRows<Record<string, unknown>>((from, to) =>
      supabase
        .from("transfers")
        .select("id, player_id, direction, ts")
        .eq("league_id", league.id)
        .gte("ts", since)
        .order("id", { ascending: true })
        .range(from, to),
    ),
  ]);

  const events = buildReturnEvents(
    listings.map((r) => ({
      playerId: r.player_id as string,
      start: r.expiry_ts as string,
      live: Boolean(r.on_market),
    })),
    trades.map((r) => ({
      playerId: r.player_id as string,
      direction: r.direction as Direction,
      ts: r.ts as string,
    })),
  );
  const firstListing = listings[0]?.expiry_ts as string | undefined;
  const round = league.trackingSince ?? firstListing;
  const opts = { now: Date.now(), roundStart: round ? Date.parse(round) : null };

  const pmap = new Map((players.data ?? []).map((p) => [p.id as string, p]));
  const holders = new Map(
    (squad.data ?? []).map((s) => [s.player_id as string, s.manager_id as string]),
  );
  const mnames = new Map((managers.data ?? []).map((m) => [m.id as string, m.name as string]));
  const live = new Map(market.map((l) => [l.playerId, l]));

  const entries = ids.map((id): ScoutingEntry => {
    const l = live.get(id);
    const managerId = holders.get(id);
    return {
      playerId: id,
      playerName: (pmap.get(id)?.name as string) ?? `#${id}`,
      position: (pmap.get(id)?.position as string) ?? null,
      listing: l ? { end: l.end, offeredByName: l.offeredByName } : null,
      holder: managerId ? { managerId, managerName: mnames.get(managerId) ?? managerId } : null,
      forecast: l || managerId ? null : forecastReturn(id, events, opts),
    };
  });
  // Am Markt zuerst (bald endende oben), dann nach frühester Rückkehr, Rest zuletzt.
  const key = (e: ScoutingEntry) =>
    e.listing
      ? `0${e.listing.end ?? "9"}`
      : e.holder
        ? "3"
        : e.forecast
          ? `1${e.forecast.earliest}`
          : "2";
  return entries.sort((a, b) => key(a).localeCompare(key(b)));
}

export interface PlayerHolder {
  managerId: string;
  managerName: string;
  points: number | null;
  marketValue: number | null;
}

/** Aktueller Besitzer eines Spielers in dieser Liga (aus dem Kaderbestand). */
export async function getPlayerHolder(
  league: LeagueLite,
  playerId: string,
): Promise<PlayerHolder | null> {
  const supabase = await getReadClient();
  if (!supabase) return null;
  const { data } = await supabase
    .from("squad_players")
    .select("manager_id, points, market_value")
    .eq("league_id", league.id)
    .eq("player_id", playerId)
    .maybeSingle();
  if (!data) return null;
  const { data: m } = await supabase
    .from("managers")
    .select("name")
    .eq("league_id", league.id)
    .eq("id", data.manager_id as string)
    .maybeSingle();
  return {
    managerId: data.manager_id as string,
    managerName: (m?.name as string) ?? (data.manager_id as string),
    points: (data.points as number) ?? null,
    marketValue: (data.market_value as number) ?? null,
  };
}

export interface PlayerDetail {
  id: string;
  name: string;
  position: string | null;
  team: string | null;
  mvHistory: { day: number; marketValue: number | null }[];
  latestMv: number | null;
  transfers: {
    managerId: string;
    managerName: string;
    direction: Direction;
    price: number;
    ts: string | null;
  }[];
}

export async function getPlayerDetail(
  league: LeagueLite,
  playerId: string,
): Promise<PlayerDetail | null> {
  const supabase = await getReadClient();
  if (!supabase) return null;

  const { data: pdata } = await supabase
    .from("players")
    .select("id, name, position, team")
    .eq("id", playerId)
    .maybeSingle();

  const { data: mv } = await supabase
    .from("player_mv")
    .select("day, market_value")
    .eq("league_id", league.id)
    .eq("player_id", playerId)
    .order("day", { ascending: true });
  const mvHistory = (mv ?? []).map((r) => ({
    day: r.day as number,
    marketValue: (r.market_value as number) ?? null,
  }));

  const { data: tr } = await supabase
    .from("transfers")
    .select("from_manager, to_manager, direction, price, ts")
    .eq("league_id", league.id)
    .eq("player_id", playerId)
    .order("ts", { ascending: false });

  // Managernamen auflösen.
  const mgrIds = new Set<string>();
  for (const t of tr ?? []) {
    const owner = (t.direction as Direction) === "buy" ? t.to_manager : t.from_manager;
    if (owner) mgrIds.add(owner as string);
  }
  const names = new Map<string, string>();
  if (mgrIds.size > 0) {
    const { data: mdata } = await supabase
      .from("managers")
      .select("id, name")
      .eq("league_id", league.id)
      .in("id", [...mgrIds]);
    for (const m of mdata ?? []) names.set(m.id as string, (m.name as string) ?? (m.id as string));
  }

  const transfers = dropRevertedTransfers(
    (tr ?? []).map((t) => {
      const direction = (t.direction as Direction) ?? "buy";
      const owner = (direction === "buy" ? t.to_manager : t.from_manager) as string | null;
      return {
        managerId: owner ?? "",
        managerName: owner ? (names.get(owner) ?? owner) : "Markt",
        direction,
        price: (t.price as number) ?? 0,
        ts: (t.ts as string) ?? null,
      };
    }),
    // Ein Spieler → Schlüssel je Manager (Rückabwicklungen ohne Gegenbuchung).
    (t) => ({ player: t.managerId, direction: t.direction, ts: t.ts }),
  );

  if (!pdata && mvHistory.length === 0 && transfers.length === 0) return null;

  return {
    id: playerId,
    name: (pdata?.name as string) ?? `#${playerId}`,
    position: (pdata?.position as string) ?? null,
    team: (pdata?.team as string) ?? null,
    mvHistory,
    latestMv: mvHistory.length > 0 ? mvHistory[mvHistory.length - 1]!.marketValue : null,
    transfers,
  };
}

export interface PlayerMarketValueCurve {
  points: { date: string; mv: number }[];
  low: number | null;
  high: number | null;
}

/**
 * Live-Marktwert-Kurve eines Spielers direkt von Kickbase (365 Tage). Holt sich
 * ein Token via `ensureToken` und ruft den Endpoint auf. Bei JEDEM Fehler (kein
 * Token/Env/HTTP/Parse) `null` — die Seite hat einen Fallback aus der DB.
 */
export async function getPlayerMarketValueCurve(
  league: LeagueLite,
  playerId: string,
): Promise<PlayerMarketValueCurve | null> {
  try {
    const token = await ensureToken();
    const raw = await fetchPlayerMarketValue(league.id, playerId, "365", { token });

    const points = (raw.it ?? [])
      .map((p) => {
        if (p.dt == null || p.mv == null) return null;
        const d = new Date(p.dt * 86_400_000);
        if (Number.isNaN(d.getTime())) return null;
        return { date: d.toISOString(), mv: p.mv };
      })
      .filter((p): p is { date: string; mv: number } => p != null)
      .sort((a, b) => a.date.localeCompare(b.date));

    return {
      points,
      low: raw.lmv ?? null,
      high: raw.hmv ?? null,
    };
  } catch {
    return null;
  }
}

// ---------- Spielerkarte (Modal / Detailseite) ----------

export interface PlayerCardTransfer {
  managerId: string;
  managerName: string;
  direction: Direction;
  price: number;
  ts: string | null;
}

export interface PlayerCard {
  id: string;
  name: string;
  position: string | null;
  team: string | null;
  /** Kickbase-Status (0 = fit, >0 = Ausfall) — nur wenn der Spieler im Kader ist. */
  status: number | null;
  statusLabel: string;
  /** Startelf-Wahrscheinlichkeit (Kickbase `prob`, 1 = sicher … 5 = spielt nicht). */
  prob: number | null;
  latestMv: number | null;
  high: number | null;
  low: number | null;
  /** Tages-Marktwertkurve (365 T, aufsteigend) für den Chart mit Zeitfenstern. */
  curve: { date: string; mv: number }[];
  /** Absolute €-Veränderung 24 h / 7 Tage; Prozent über 14 Tage. */
  trend24h: number | null;
  trend7d: number | null;
  trend14dPct: number | null;
  /** Jüngste tägliche MV-Änderungen (neu → alt) für „Letzte Änderungen". */
  dailyChanges: { date: string; delta: number }[];
  points: number | null;
  avgPoints: number | null;
  /** Punkte je Mio € Marktwert (Effizienz). */
  pointsPerMillion: number | null;
  /** Eigene Fair-Value-Schätzung (Ø Punkte × Liga-Median MV/Punkt). null = keine Basis. */
  fairValue: number | null;
  /** Fair Value − aktueller Marktwert (+ = unterbewertet). */
  fairValueDelta: number | null;
  holder: { managerId: string; managerName: string; points: number | null } | null;
  buyPrice: number | null;
  profit: number | null;
  transfers: PlayerCardTransfer[];
  transferCount: number;
  /** Bietrechner: aktive Manager (ohne Besitzer) nach Max-Gebot, wer den MW packt. */
  bidders: { managerId: string; managerName: string; maxBid: number; canAfford: boolean }[];
  /** Externe Ausfall-Meldung (api-football), falls vorhanden. */
  injury: { type: string | null; reason: string | null; fixtureDate: string | null } | null;
  /** Auf der eigenen Scouting-Liste? */
  scouted: boolean;
}

/**
 * Vollständige Datenbasis für die Spielerkarte (Modal & Detailseite). Bündelt
 * Stammdaten, Live-Marktwertkurve (Kickbase), Trends & tägliche Änderungen,
 * Punkte/Effizienz, eine transparente Fair-Value-Schätzung, Besitzer/Transfers
 * und eine etwaige externe Ausfall-Meldung. Alles aus vorhandenen Quellen —
 * keine zusätzlichen Kickbase-Endpunkte nötig.
 */
export async function getPlayerCard(
  league: LeagueLite,
  playerId: string,
): Promise<PlayerCard | null> {
  const supabase = await getReadClient();
  if (!supabase) return null;

  const [detail, curve] = await Promise.all([
    getPlayerDetail(league, playerId),
    getPlayerMarketValueCurve(league, playerId),
  ]);

  // Kaderzeile dieses Spielers (Besitzer, Status, Ø Punkte).
  const { data: sp } = await supabase
    .from("squad_players")
    .select("manager_id, points, avg_points, market_value, status")
    .eq("league_id", league.id)
    .eq("player_id", playerId)
    .maybeSingle();

  if (!detail && !sp && (curve == null || curve.points.length === 0)) return null;

  // Startelf-Wahrscheinlichkeit (spielerglobal, angereichert).
  const { data: prow } = await supabase
    .from("players")
    .select("lineup_prob")
    .eq("id", playerId)
    .maybeSingle();
  const prob = (prow?.lineup_prob as number) ?? null;

  const name = detail?.name ?? `#${playerId}`;
  const position = detail?.position ?? null;
  const team = detail?.team ?? null;

  const pts = curve?.points ?? [];
  const latestMv =
    pts.length > 0 ? pts[pts.length - 1]!.mv : (sp?.market_value as number) ?? detail?.latestMv ?? null;

  // Trends aus der Tageskurve (aufsteigend). 24 h = letzter vs. vorletzter Punkt.
  const valAtDaysAgo = (days: number): number | null => {
    if (pts.length === 0) return null;
    const target = Date.parse(pts[pts.length - 1]!.date) - days * 86_400_000;
    let base = pts[0]!;
    for (const p of pts) {
      if (Date.parse(p.date) <= target) base = p;
      else break;
    }
    return base.mv;
  };
  const trend24h = pts.length >= 2 ? pts[pts.length - 1]!.mv - pts[pts.length - 2]!.mv : null;
  const v7 = valAtDaysAgo(7);
  const trend7d = v7 != null && pts.length > 0 ? pts[pts.length - 1]!.mv - v7 : null;
  const v14 = valAtDaysAgo(14);
  const trend14dPct =
    v14 != null && v14 > 0 && pts.length > 0 ? (pts[pts.length - 1]!.mv - v14) / v14 : null;

  // Jüngste tägliche Änderungen (neu → alt), max. 8.
  const dailyChanges: { date: string; delta: number }[] = [];
  for (let i = pts.length - 1; i > 0 && dailyChanges.length < 8; i--) {
    dailyChanges.push({ date: pts[i]!.date, delta: pts[i]!.mv - pts[i - 1]!.mv });
  }

  const avgPoints = (sp?.avg_points as number) ?? null;
  const points = (sp?.points as number) ?? null;
  const status = (sp?.status as number) ?? null;
  const pointsPerMillion =
    points != null && latestMv != null && latestMv > 0 ? points / (latestMv / 1_000_000) : null;

  // Fair Value: Liga-Median von MV/Ø-Punkt (nur belastbare Werte), × Ø Punkte.
  let fairValue: number | null = null;
  const { data: pool } = await supabase
    .from("squad_players")
    .select("market_value, avg_points")
    .eq("league_id", league.id);
  const ratios = (pool ?? [])
    .filter((r) => ((r.avg_points as number) ?? 0) >= 3 && ((r.market_value as number) ?? 0) > 0)
    .map((r) => (r.market_value as number) / (r.avg_points as number))
    .sort((a, b) => a - b);
  const k = ratios.length > 0 ? ratios[Math.floor(ratios.length / 2)]! : null;
  if (k != null && avgPoints != null && avgPoints > 0) fairValue = Math.round(avgPoints * k);
  const fairValueDelta = fairValue != null && latestMv != null ? fairValue - latestMv : null;

  // Besitzer + letzter Kaufpreis/Gewinn (aus der Transferhistorie).
  let holder: PlayerCard["holder"] = null;
  if (sp?.manager_id) {
    const { data: m } = await supabase
      .from("managers")
      .select("name")
      .eq("league_id", league.id)
      .eq("id", sp.manager_id as string)
      .maybeSingle();
    holder = {
      managerId: sp.manager_id as string,
      managerName: (m?.name as string) ?? (sp.manager_id as string),
      points,
    };
  }
  let buyPrice: number | null = null;
  if (holder) {
    const buys = (detail?.transfers ?? [])
      .filter((t) => t.direction === "buy" && t.managerId === holder!.managerId)
      .sort((a, b) => (b.ts ?? "").localeCompare(a.ts ?? ""));
    buyPrice = buys[0]?.price ?? null;
  }
  const profit = buyPrice != null && latestMv != null ? latestMv - buyPrice : null;

  // Externe Ausfall-Meldung (api-football), falls verlinkt.
  const { data: inj } = await supabase
    .from("external_injuries")
    .select("type, reason, fixture_date")
    .eq("kb_player_id", playerId)
    .order("fixture_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  const injury = inj
    ? {
        type: (inj.type as string) ?? null,
        reason: (inj.reason as string) ?? null,
        fixtureDate: (inj.fixture_date as string) ?? null,
      }
    : null;

  // Bietrechner: Wer könnte diesen Spieler mit einem Max-Gebot holen?
  let bidders: PlayerCard["bidders"] = [];
  if (latestMv != null) {
    const { rows } = await getManagerTable(league);
    bidders = rows
      .filter((r) => r.active && r.maxBid != null && r.id !== holder?.managerId)
      .map((r) => ({
        managerId: r.id,
        managerName: r.name,
        maxBid: r.maxBid as number,
        canAfford: (r.maxBid as number) >= latestMv,
      }))
      .sort((a, b) => b.maxBid - a.maxBid);
  }

  return {
    id: playerId,
    name,
    position,
    team,
    status,
    statusLabel: statusLabel(status),
    prob,
    latestMv,
    high: curve?.high ?? null,
    low: curve?.low ?? null,
    curve: pts,
    trend24h,
    trend7d,
    trend14dPct,
    dailyChanges,
    points,
    avgPoints,
    pointsPerMillion,
    fairValue,
    fairValueDelta,
    holder,
    buyPrice,
    profit,
    transfers: detail?.transfers ?? [],
    transferCount: detail?.transfers.length ?? 0,
    bidders,
    injury,
    scouted: (await getScoutingIds(league.id)).includes(playerId),
  };
}

// ---------- §8: Kalibrierung ----------

export interface CalibrationRow {
  day: number;
  myReconstructed: number | null;
  myActual: number | null;
  delta: number | null;
}

// ---------- Analytics ----------

export interface ManagerSeriesPoint {
  date: string;
  teamValue: number | null;
  cash: number | null;
  points: number | null;
}
export interface ManagerSeries {
  managers: { id: string; name: string; isMe: boolean }[];
  byManager: Record<string, ManagerSeriesPoint[]>;
}

/**
 * Tägliche Zeitreihen je Manager (Kaderwert, rekonstruiertes Konto, Punkte) aus
 * manager_tv_daily — Basis für die Verlaufs-Liniendiagramme. Ausgeblendete
 * Manager werden entfernt.
 */
export async function getManagerSeries(league: LeagueLite): Promise<ManagerSeries> {
  const empty: ManagerSeries = { managers: [], byManager: {} };
  const supabase = await getReadClient();
  if (!supabase) return empty;
  // manager_tv_daily wächst mit Managern × Tagen und überschreitet über eine
  // Saison die 1000-Zeilen-Grenze → paginiert laden.
  const [rows, myAccess, hidden] = await Promise.all([
    fetchAllRows<Record<string, unknown>>((from, to) =>
      supabase
        .from("manager_tv_daily")
        .select("manager_id, snap_date, team_value, cash, points")
        .eq("league_id", league.id)
        .order("snap_date", { ascending: true })
        .order("manager_id", { ascending: true })
        .range(from, to),
    ),
    getMyAccess(),
    getHiddenManagerIds(league.id),
  ]);
  if (rows.length === 0) return empty;

  const byManager: Record<string, ManagerSeriesPoint[]> = {};
  const ids = new Set<string>();
  for (const r of rows) {
    const mid = r.manager_id as string;
    if (hidden.has(mid)) continue;
    ids.add(mid);
    (byManager[mid] ??= []).push({
      date: r.snap_date as string,
      teamValue: (r.team_value as number) ?? null,
      cash: (r.cash as number) ?? null,
      points: (r.points as number) ?? null,
    });
  }
  const { data: mgrs } = await supabase
    .from("managers")
    .select("id, name")
    .eq("league_id", league.id)
    .in("id", [...ids]);
  const nameMap = new Map<string, string>();
  for (const m of mgrs ?? []) nameMap.set(m.id as string, m.name as string);
  const managers = [...ids]
    .map((id) => ({ id, name: nameMap.get(id) ?? id, isMe: myAccess?.kbManagerId === id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { managers, byManager };
}

export interface OverpayByManagerRow {
  managerId: string;
  managerName: string;
  /** Ø Overpay je bewertetem Kauf (Kaufpreis − Marktwert am Kauftag). */
  avg: number;
  total: number;
  /** Bewertete Käufe (mit Marktwert-Basis). */
  count: number;
  /** Alle Käufe (auch ohne Basis) — für „bewertet X von Y". */
  buysTotal: number;
}

/**
 * Ø Overpay je Manager (wertgewichtet gleich je Kauf): gezahlter Aufpreis über
 * dem Marktwert am Kauftag. Basis `transfers.mv_at_time`. Positiv = über MW.
 */
export async function getOverpayByManager(league: LeagueLite): Promise<OverpayByManagerRow[]> {
  const supabase = await getReadClient();
  if (!supabase) return [];
  // Paginiert: alle Käufe der Liga (>1000 über eine Saison) vollständig laden.
  const data = await fetchAllRows<Record<string, unknown>>((from, to) =>
    supabase
      .from("transfers")
      .select("id, to_manager, price, mv_at_time")
      .eq("league_id", league.id)
      .eq("direction", "buy")
      .gt("price", 0) // 0 € = zugeloster Startkader, kein Kauf
      .order("id", { ascending: true })
      .range(from, to),
  );
  const agg = new Map<string, { total: number; count: number; buys: number }>();
  for (const r of data) {
    const mid = r.to_manager as string | null;
    if (!mid) continue;
    const a = agg.get(mid) ?? { total: 0, count: 0, buys: 0 };
    a.buys += 1;
    const mv = r.mv_at_time as number | null;
    if (mv != null && mv > 0) {
      a.total += ((r.price as number) ?? 0) - mv;
      a.count += 1;
    }
    agg.set(mid, a);
  }
  const ids = [...agg.keys()];
  if (ids.length === 0) return [];
  const [{ data: mgrs }, hidden] = await Promise.all([
    supabase.from("managers").select("id, name").eq("league_id", league.id).in("id", ids),
    getHiddenManagerIds(league.id),
  ]);
  const nameMap = new Map<string, string>();
  for (const m of mgrs ?? []) nameMap.set(m.id as string, m.name as string);
  return ids
    .filter((id) => !hidden.has(id))
    .map((id) => {
      const a = agg.get(id)!;
      return {
        managerId: id,
        managerName: nameMap.get(id) ?? id,
        avg: a.count > 0 ? Math.round(a.total / a.count) : 0,
        total: a.total,
        count: a.count,
        buysTotal: a.buys,
      };
    })
    .sort((a, b) => b.avg - a.avg);
}

export interface CalibrationLive {
  /** Rekonstruierter Kontostand des eigenen Managers (Kickbase-Regel). */
  reconstructed: number | null;
  /** Echter Kontostand aus Kickbase (/me/budget). */
  actual: number | null;
  /** Differenz = berechnet − echt. 0 (bzw. < 1.000 €) = Regel bestätigt. */
  delta: number | null;
  /** "rule" = Login + 1.000 €/Punkt; "estimate" = nur Login (kein Manager-Modus). */
  mode: IncomeMode | null;
  /** Tatsächliche Gesamtprämie des eigenen Kontos (echt − Start + Käufe − Verkäufe). */
  impliedPrizes: number | null;
  /** Login-Bonus-Anteil (ab Reset, täglich aktiv). */
  loginBonus: number | null;
  /** Spieltagsbonus-Anteil (Saisonpunkte × €/Punkt). */
  pointsBonus: number | null;
  /** Manuelle Korrekturen des eigenen Managers. */
  adjustment: number | null;
  /** Plausible Ursachen bei Differenz — bewusst ohne erfundene Genauigkeit. */
  hints: string[];
}

/**
 * Live-Kalibrierung: prüft für den EIGENEN Manager die Kickbase-Regel
 * (Start − Käufe + Verkäufe + Login-Bonus + 1.000 €/Saisonpunkt + Korrekturen)
 * gegen den echten Kontostand aus /me/budget und zeigt die Zusammensetzung der
 * Prämien. Dieselbe Regel gilt für alle Gegner. Null ohne exakten Wert.
 */
export async function getCalibrationLive(league: LeagueLite): Promise<CalibrationLive | null> {
  const myAccess = await getMyAccess();
  if (!myAccess) return null;
  const mid = myAccess.kbManagerId;

  const transfersByMgr = await getTransfersByManager(league.id);
  const anchor = await getOwnAnchor(league, { transfers: transfersByMgr, myAccess });
  if (!anchor) return null; // ohne exakten Anker keine Kalibrierung

  const loginBonus = loginBonusSinceReset(league.trackingSince, Date.now());
  const income = buildIncomeModel({
    startBudget: league.startBudget,
    loginBonus,
    gameMode: league.gameMode,
    anchor,
  });

  const sinceMs = league.trackingSince ? Date.parse(league.trackingSince) : null;
  const mine = (transfersByMgr.get(mid) ?? []).filter(
    (t) => sinceMs == null || (t.ts != null && Date.parse(t.ts) >= sinceMs),
  );
  const actual = anchor.actual;
  const reconstructed =
    league.startBudget > 0
      ? reconstructCash(mine, { startBudget: league.startBudget, prizes: income.prizesFor(anchor) })
      : null;
  const delta = reconstructed != null ? reconstructed - actual : null;

  const hints: string[] = [];
  if (delta != null && Math.abs(delta) >= 1000) {
    hints.push(
      delta > 0
        ? "Berechnet etwas zu hoch — typische Ursachen: nicht an jedem Tag eingeloggt (Login-Bonus fällt geringer aus) oder eine nicht eingetragene Strafe. Das betrifft nur deinen Datensatz; Gegner werden nach derselben Regel gerechnet."
        : "Berechnet etwas zu niedrig — evtl. eine Gutschrift/Prämie, die nicht in der Regel steckt, oder fehlende Verkäufe in der Historie.",
    );
  }
  return {
    reconstructed,
    actual,
    delta,
    mode: income.mode,
    impliedPrizes: income.impliedPrizes,
    loginBonus,
    pointsBonus: income.perPoint * (anchor.points ?? 0),
    adjustment: anchor.adjustment,
    hints,
  };
}

export async function getCalibration(league: LeagueLite): Promise<CalibrationRow | null> {
  const supabase = await getReadClient();
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("calibration")
    .select("day, my_reconstructed, my_actual, delta")
    .eq("league_id", league.id)
    .order("day", { ascending: false })
    .limit(1);
  if (error || !data || data.length === 0) return null;
  const r = data[0]!;
  return {
    day: r.day as number,
    myReconstructed: (r.my_reconstructed as number) ?? null,
    myActual: (r.my_actual as number) ?? null,
    delta: (r.delta as number) ?? null,
  };
}
