-- Claude-Connector (OAuth): Zugänge von Fremd-Apps strikt auf Lesen begrenzen.
--
-- OAuth-Tokens tragen den Claim `client_id`, normale App-Sitzungen nicht. Mit
-- so einem Token wäre die REST-API direkt erreichbar. Alle Nutzer-Tabellen
-- erlauben ohnehin nur SELECT — Ausnahme ist `profiles` (eigene Zeile, inkl.
-- max_leagues). `kb_connections` enthält die verschlüsselten Kickbase-Tokens und
-- geht den Connector nichts an.
--
-- RESTRICTIVE: wird mit den bestehenden Policies UND-verknüpft. Für normale
-- Sitzungen (kein client_id) ändert sich nichts.

create policy no_oauth_clients on profiles
  as restrictive for all
  using ((auth.jwt() ->> 'client_id') is null)
  with check ((auth.jwt() ->> 'client_id') is null);

create policy no_oauth_clients on kb_connections
  as restrictive for all
  using ((auth.jwt() ->> 'client_id') is null)
  with check ((auth.jwt() ->> 'client_id') is null);
