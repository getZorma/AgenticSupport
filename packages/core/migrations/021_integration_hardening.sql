-- Persönliche Integrationen, Härtung: neue Kanal-Verknüpfungen bekommen erst nach einer Wartezeit Zugriff auf
-- Microsoft 365, bestehende Chats werden über neue Verknüpfungen informiert.

-- Wann wurde das Kanal-Konto (zuletzt) mit dieser Person verknüpft? created_at bleibt beim Umhängen unverändert.
alter table channel_identities add column linked_at timestamptz;
update channel_identities set linked_at = created_at;
alter table channel_identities alter column linked_at set not null, alter column linked_at set default now();

-- Neue Kanal-Verknüpfung einer Person, die schon andere Kanäle hat. Der Worker schickt den bestehenden Direktchats einen
-- Hinweis; ließ sich keiner zustellen, steht das hier (und im Dashboard unter „Nutzer“).
create table identity_link_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  channel text not null,
  external_id text not null,
  display_name text,
  created_at timestamptz not null default now(),
  processed_at timestamptz,
  -- Anzahl der Chats, die den Hinweis bekommen haben; 0 = kein Chat erreichbar
  notified_chats int
);
create index on identity_link_events (created_at) where processed_at is null;
create index on identity_link_events (user_id);

-- Aus welchem Chat-Konto heraus wurde der Link zum Verbinden angefordert bzw. die Verbindung hergestellt? Dieses
-- Kanal-Konto darf Microsoft 365 sofort nutzen, auch wenn es erst kürzlich verknüpft wurde.
alter table integration_link_requests add column origin_channel text, add column origin_external_id text;
alter table user_integrations add column connected_channel text, add column connected_external_id text;
