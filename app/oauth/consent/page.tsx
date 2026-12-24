import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { createSupabaseServerClient, getCurrentUser } from "../../../lib/supabase/server";
import { isTrustedConnectorRedirect } from "../../../lib/security/redirects";
import { decideConnector } from "./actions";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Connector freigeben — Ligamonitor" };

function Message({ title, text }: { title: string; text: string }) {
  return (
    <main className="wrap">
      <div className="page-head">
        <div>
          <span className="eyebrow">Claude-Connector</span>
          <h1>{title}</h1>
          <p className="sub">{text}</p>
        </div>
      </div>
    </main>
  );
}

const EXPIRED = {
  title: "Anfrage ungültig",
  text: "Diese Freigabe ist abgelaufen oder ungültig. Bitte starte die Verbindung in Claude noch einmal.",
};

/**
 * Freigabe-Seite des Supabase-OAuth-Servers („Authorization Path"). Hier
 * bestätigt der Nutzer, dass Claude seine Ligadaten lesen darf.
 */
export default async function ConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ authorization_id?: string | string[]; error?: string }>;
}) {
  const { authorization_id: authorizationId, error: failed } = await searchParams;
  if (failed || typeof authorizationId !== "string" || !authorizationId) {
    return <Message {...EXPIRED} />;
  }

  const user = await getCurrentUser();
  if (!user) {
    const next = `/oauth/consent?authorization_id=${encodeURIComponent(authorizationId)}`;
    redirect(`/login?${new URLSearchParams({ next })}`);
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
  if (error || !data) return <Message {...EXPIRED} />;

  const target = "authorization_id" in data ? data.redirect_uri : data.redirect_url;
  if (!isTrustedConnectorRedirect(target)) {
    return (
      <Message
        title="Nicht freigegeben"
        text="Ligamonitor gibt Daten nur an Claude weiter. Diese Anfrage kommt von einer anderen App und wurde blockiert."
      />
    );
  }
  // Bereits früher freigegeben → direkt zurück zu Claude.
  if (!("authorization_id" in data)) redirect(data.redirect_url);

  return (
    <main className="wrap">
      <div className="page-head">
        <div>
          <span className="eyebrow">Claude-Connector</span>
          <h1>Claude Zugriff geben?</h1>
          <p className="sub">Angemeldet als {user.email}</p>
        </div>
      </div>
      <div className="card card-pad" style={{ maxWidth: 520 }}>
        <p className="card-title">Claude darf dann</p>
        <ul style={{ margin: "0 0 16px", paddingLeft: 20, lineHeight: 1.6 }}>
          <li>die Daten deiner aktiven Ligen lesen</li>
          <li>deinen exakten Kontostand lesen</li>
          <li>Ligamonitor neue Daten bei Kickbase abrufen lassen</li>
        </ul>
        <p className="note" style={{ marginBottom: 16 }}>
          Claude kann in Kickbase nichts kaufen, verkaufen oder ändern und sieht dein Passwort
          nicht. Den Zugriff kannst du unter „Verbindung“ jederzeit entziehen.
        </p>
        <form action={decideConnector} style={{ display: "flex", gap: 10 }}>
          <input type="hidden" name="authorization_id" value={data.authorization_id} />
          <button className="btn" type="submit" name="decision" value="approve" style={{ flex: 1 }}>
            Zugriff erlauben
          </button>
          <button
            className="btn"
            type="submit"
            name="decision"
            value="deny"
            style={{ flex: 1, opacity: 0.7 }}
          >
            Ablehnen
          </button>
        </form>
      </div>
    </main>
  );
}
