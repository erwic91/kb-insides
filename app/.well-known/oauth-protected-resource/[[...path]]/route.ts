import { NextResponse, type NextRequest } from "next/server";
import { MCP_PATH, publicOrigin } from "../../../../lib/connector/urls";

export const dynamic = "force-dynamic";

/**
 * Sagt Claude, wo die Anmeldung für den Connector läuft (RFC 9728). Öffentlich
 * und ohne Geheimnisse. Erreichbar mit und ohne angehängten Pfad der Ressource.
 */
export function GET(request: NextRequest) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/+$/, "");
  if (!supabaseUrl) return NextResponse.json({ error: "not_configured" }, { status: 503 });
  return NextResponse.json(
    {
      resource: `${publicOrigin(request.headers, request.url)}${MCP_PATH}`,
      resource_name: "Ligamonitor",
      authorization_servers: [`${supabaseUrl}/auth/v1`],
      bearer_methods_supported: ["header"],
      // Bewusst NICHT „openid": ID-Tokens scheitern bei HS256-signierten Projekten.
      scopes_supported: ["email"],
    },
    { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } },
  );
}
