/** Öffentliche Adressen des Connectors (hinter dem Vercel-Proxy ermittelt). */

export const MCP_PATH = "/api/mcp";
export const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";

export function publicOrigin(headers: Headers, fallbackUrl?: string): string {
  const first = (v: string | null) => v?.split(",")[0]?.trim() || null;
  const host = first(headers.get("x-forwarded-host")) ?? first(headers.get("host"));
  if (host) {
    const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
    const proto = first(headers.get("x-forwarded-proto")) ?? (local ? "http" : "https");
    return `${proto}://${host}`;
  }
  return fallbackUrl ? new URL(fallbackUrl).origin : "";
}
