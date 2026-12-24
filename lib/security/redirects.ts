/**
 * Prüfungen für Weiterleitungsziele (offene Weiterleitungen verhindern).
 */

/** Nur interne Pfade zulassen; alles andere → `fallback`. */
export function safeNextPath(next: string | null | undefined, fallback = "/connect"): string {
  if (!next || !next.startsWith("/")) return fallback;
  try {
    // Fängt auch „//host", „/\host" und eingestreute Steuerzeichen ab: der
    // URL-Parser normalisiert sie genauso wie der Browser.
    const base = "https://intern.invalid";
    const url = new URL(next, base);
    // „/..//host" wird erst durch die Normalisierung zu „//host" (= extern).
    if (url.origin !== base || url.pathname.startsWith("//")) return fallback;
    return url.pathname + url.search;
  } catch {
    return fallback;
  }
}

/**
 * Wohin der Connector-Login zurückleiten darf. Über die dynamische
 * Registrierung kann sich JEDE App bei unserem OAuth-Server anmelden und sich
 * „Claude" nennen — verlässlich ist nur die Rücksprungadresse. Deshalb geben wir
 * Zugriffe ausschließlich an Claude frei.
 */
const CONNECTOR_HOSTS = new Set(["claude.ai", "claude.com"]);

export function isTrustedConnectorRedirect(uri: string | null | undefined): boolean {
  if (!uri) return false;
  try {
    const url = new URL(uri);
    return (
      url.protocol === "https:" &&
      url.port === "" &&
      url.username === "" &&
      url.password === "" &&
      CONNECTOR_HOSTS.has(url.hostname)
    );
  } catch {
    return false;
  }
}
