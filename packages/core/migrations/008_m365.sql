-- Microsoft 365: eine App-Registrierung für Teams und die Dashboard-Anmeldung

-- Bisherige Teams-Zugangsdaten in den neuen Abschnitt übernehmen (Secret bleibt verschlüsselt)
insert into settings (key, value)
select 'm365', jsonb_build_object(
  'tenantId', coalesce(value->>'tenantId', ''),
  'clientId', coalesce(value->>'clientId', ''),
  'clientSecret', coalesce(value->>'clientSecret', ''),
  'loginEnabled', false
)
from settings
where key = 'channel.teams' and coalesce(value->>'clientId', '') <> ''
on conflict (key) do nothing;

update settings set value = value - 'clientId' - 'clientSecret' - 'tenantId' where key = 'channel.teams';

-- Entra-Objekt-ID eines Admin-Kontos (wird bei der ersten Anmeldung mit Microsoft gesetzt)
alter table users add column entra_oid text unique;

-- Wie die Sitzung entstanden ist; Microsoft-Sitzungen enden, wenn die Anmeldung abgeschaltet wird
alter table sessions add column method text not null default 'password' check (method in ('password', 'm365'));
