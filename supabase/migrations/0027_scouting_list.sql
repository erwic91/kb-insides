-- Scouting-Liste je Nutzer und Liga (vorher nur im Browser gespeichert).
--   starred     = in Ligamonitor gemerkt
--   in_kickbase = steht in der Kickbase-Scouting-Liste (nur gelesen)
--   hidden      = in Ligamonitor entfernt, obwohl sie in Kickbase noch steht
-- Geschrieben wird nur serverseitig (Service-Role) nach Zugriffsprüfung.
create table if not exists scouting_list (
  user_id     uuid not null references auth.users(id) on delete cascade,
  league_id   text not null references leagues(id) on delete cascade,
  player_id   text not null references players(id) on delete cascade,
  starred     boolean not null default false,
  in_kickbase boolean not null default false,
  hidden      boolean not null default false,
  created_at  timestamptz not null default now(),
  primary key (user_id, league_id, player_id)
);

alter table scouting_list enable row level security;

create policy own_scouting_read on scouting_list for select
  using (user_id = auth.uid());

-- Echtes Ende eines Angebots. `expiry_ts` heißt nur so: Der Wert ist der BEGINN
-- (Käufe folgen 12 bis 57 Stunden später). Er bleibt als Angebots-Schlüssel.
alter table market_log add column if not exists ends_at timestamptz;
