import { getServiceClient } from "../db/client";

/**
 * Wann der Connector im Hintergrund frische Kickbase-Daten holt.
 */

/** Daten, die älter sind, werden beim nächsten Aufruf erneuert. */
export const STALE_AFTER_MS = 60 * 60_000;
/** Nach einem (auch fehlgeschlagenen) Versuch so lange keinen neuen starten. */
export const CLAIM_MS = 15 * 60_000;

/**
 * Der nächtliche Cron startet um 21:30 und 22:30 UTC (vercel.json) und läuft bis
 * zu 5 Minuten. Ein gleichzeitiger Abruf derselben Liga könnte ihn stören (beide
 * ersetzen den Kaderbestand) — dann fehlte der Tageswert. Daher Pause.
 */
export function isCronWindow(nowMs: number): boolean {
  const d = new Date(nowMs);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  return (h === 21 || h === 22) && m >= 27 && m <= 37;
}

export function shouldRefresh(collectedAt: string | null, nowMs: number): boolean {
  if (isCronWindow(nowMs)) return false;
  const t = collectedAt ? Date.parse(collectedAt) : Number.NaN;
  return Number.isNaN(t) || nowMs - t >= STALE_AFTER_MS;
}

/**
 * Reserviert einen Abruf (atomar über app_settings). `scope` = Liga-ID: mehrere
 * Widgets oder Nutzer derselben Liga lösen so nur EINEN Lauf aus.
 */
export async function claimRefresh(scope: string, nowMs: number): Promise<boolean> {
  const supabase = getServiceClient();
  const key = `__connector_refresh:${scope}`;
  const value = new Date(nowMs).toISOString();
  const cutoff = new Date(nowMs - CLAIM_MS).toISOString();

  // ISO-Zeitstempel gleicher Länge sortieren als Text korrekt.
  const { data: taken, error } = await supabase
    .from("app_settings")
    .update({ value })
    .eq("key", key)
    .lt("value", cutoff)
    .select("key");
  if (error) return false;
  if (taken && taken.length > 0) return true;

  const { data: created } = await supabase
    .from("app_settings")
    .upsert({ key, value }, { onConflict: "key", ignoreDuplicates: true })
    .select("key");
  return Boolean(created && created.length > 0);
}
