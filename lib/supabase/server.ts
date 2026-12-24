import { AsyncLocalStorage } from "node:async_hooks";
import { createServerClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";

/**
 * Vorgegebener Client für Anfragen OHNE Cookies (Connector: Bearer-Token). So
 * nutzt der gesamte Read-Layer die Rechte dieses Nutzers, ohne dass jede Abfrage
 * einen Client durchreichen muss. Gilt nur innerhalb der einen Anfrage.
 */
const requestClient = new AsyncLocalStorage<SupabaseClient>();

export function runWithSupabaseClient<T>(client: SupabaseClient, fn: () => Promise<T>): Promise<T> {
  return requestClient.run(client, fn);
}

/**
 * Supabase-Client für Server-Komponenten / Route-Handler / Server-Actions.
 * Liest & schreibt die Auth-Session über die Next-Cookies. Für RLS-gebundene
 * Zugriffe (Phase 2) und um den eingeloggten Nutzer (`auth.getUser()`) zu
 * bestimmen. NICHT der Service-Role-Client — der bleibt in lib/db/client.ts.
 */
export async function createSupabaseServerClient(): Promise<SupabaseClient> {
  const given = requestClient.getStore();
  if (given) return given;
  const cookieStore = await cookies();
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            for (const { name, value, options } of cookiesToSet) {
              cookieStore.set(name, value, options);
            }
          } catch {
            // In Server-Komponenten ist set() nicht erlaubt — die Middleware
            // erneuert die Session. Hier bewusst ignorieren.
          }
        },
      },
    },
  );
}

/**
 * Eingeloggten Nutzer bestimmen (oder null). Fehlt die Auth-Konfiguration oder
 * ist das Backend nicht erreichbar, wird `null` zurückgegeben statt zu werfen —
 * so entstehen keine 500er auf Server-Seiten; die Seite zeigt den Login-Zustand.
 */
export async function getCurrentUser() {
  try {
    const supabase = await createSupabaseServerClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    return user;
  } catch {
    return null;
  }
}
