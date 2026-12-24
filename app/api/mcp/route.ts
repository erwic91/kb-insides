import { after, NextResponse, type NextRequest } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { runWithSupabaseClient } from "../../../lib/supabase/server";
import { handleMcpMessage } from "../../../lib/connector/mcp";
import { connectorTools } from "../../../lib/connector/tools";
import { MCP_PATH, publicOrigin, RESOURCE_METADATA_PATH } from "../../../lib/connector/urls";

// Der Hintergrund-Abruf (after) braucht ~40 s je Liga und zählt mit.
export const maxDuration = 300;
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SERVER = {
  name: "ligamonitor",
  title: "Ligamonitor",
  version: "1.0.0",
  instructions:
    "Kickbase-Ligadaten des angemeldeten Nutzers, nur lesend. Beträge in Euro. " +
    "Kontostände anderer Manager sind rekonstruiert (Schätzung), der eigene ist exakt, wenn konto_exakt true ist. " +
    "Marktwerte ändern sich nur einmal täglich gegen 22 Uhr deutscher Zeit.",
};

function unauthorized(request: NextRequest, invalidToken: boolean) {
  const metadata = `${publicOrigin(request.headers, request.url)}${RESOURCE_METADATA_PATH}${MCP_PATH}`;
  return NextResponse.json(
    { error: "unauthorized" },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer ${invalidToken ? 'error="invalid_token", ' : ""}resource_metadata="${metadata}", scope="email"`,
      },
    },
  );
}

/**
 * Ligamonitor-Connector für Claude (MCP). Der Nutzer meldet sich über Supabase
 * an (OAuth); alle Lesezugriffe laufen mit SEINEM Token, also unter denselben
 * RLS-Regeln wie in der App.
 */
export async function POST(request: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) return NextResponse.json({ error: "not_configured" }, { status: 503 });

  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return unauthorized(request, false);

  const supabase = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    // Störung bei Supabase ist kein ungültiges Token — sonst verlöre Claude die
    // Anmeldung wegen eines kurzen Ausfalls.
    const status = error?.status;
    if (error && (status == null || status === 0 || status === 429 || status >= 500)) {
      return NextResponse.json({ error: "auth_unavailable" }, { status: 503 });
    }
    return unauthorized(request, true);
  }
  const userId = data.user.id;

  let message: unknown;
  try {
    message = await request.json();
  } catch {
    return NextResponse.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      { status: 400 },
    );
  }

  const response = await runWithSupabaseClient(supabase, () =>
    handleMcpMessage(message, SERVER, connectorTools(userId, (job) => after(job))),
  );
  if (response == null) return new NextResponse(null, { status: 202 });
  return NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
}

/** Kein Server-Stream und keine Sitzungen: laut Spezifikation 405. */
const notAllowed = () => new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
export { notAllowed as GET, notAllowed as DELETE };
