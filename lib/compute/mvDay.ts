/**
 * Welcher Marktwert-Tag galt zu einem Zeitpunkt?
 *
 * Kickbase aktualisiert die Marktwerte täglich gegen 22 Uhr deutscher Zeit. Ein
 * Tageswert mit Datum D (Kickbase-Kurve und `player_mv_daily`) ist der Stand NACH
 * dem Update am Abend von D. Bis 22 Uhr gilt also noch der Wert vom VORTAG —
 * an 538 von 538 Käufen mit beobachtetem Marktwert geprüft.
 */
const UPDATE_HOUR = 22;
const DAY_MS = 86_400_000;

const berlin = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

/** Datum (YYYY-MM-DD) des Marktwerts, der zum Zeitpunkt `ts` galt. */
export function mvDayAt(ts: string): string {
  const parts = Object.fromEntries(
    berlin.formatToParts(new Date(ts)).map((p) => [p.type, p.value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  if (Number(parts.hour) >= UPDATE_HOUR) return date;
  return new Date(Date.parse(`${date}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
}
