"use server";

import { redirect } from "next/navigation";
import { createSupabaseServerClient, getCurrentUser } from "../../../lib/supabase/server";
import { isTrustedConnectorRedirect } from "../../../lib/security/redirects";

/** Entscheidung der Freigabe-Seite an Supabase melden und zu Claude zurück. */
export async function decideConnector(formData: FormData): Promise<void> {
  const authorizationId = String(formData.get("authorization_id") ?? "");
  const approve = formData.get("decision") === "approve";
  const user = await getCurrentUser();
  if (!user || !authorizationId) redirect("/oauth/consent?error=1");

  const { oauth } = (await createSupabaseServerClient()).auth;
  // Ziel erneut prüfen — das Formular ist nicht vertrauenswürdig.
  const { data: details } = await oauth.getAuthorizationDetails(authorizationId);
  if (!details || !("authorization_id" in details)) redirect("/oauth/consent?error=1");
  if (!isTrustedConnectorRedirect(details.redirect_uri)) redirect("/oauth/consent?error=1");

  const { data, error } = approve
    ? await oauth.approveAuthorization(authorizationId, { skipBrowserRedirect: true })
    : await oauth.denyAuthorization(authorizationId, { skipBrowserRedirect: true });
  if (error || !data || !isTrustedConnectorRedirect(data.redirect_url)) {
    redirect("/oauth/consent?error=1");
  }
  redirect(data.redirect_url);
}
