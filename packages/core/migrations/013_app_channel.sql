-- Kanal „App“ (Mobile-App): Anmeldung per Bearer-Token, vollständiger Verlauf in `messages`, Audioaufnahmen

-- Sitzungen der App. Das Token selbst wird nie gespeichert, nur sein SHA-256-Hash.
create table app_sessions (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  user_id uuid not null references users on delete cascade,
  device_name text not null default '',
  platform text not null default '',
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index on app_sessions (user_id);

alter table messages
  -- Idempotenz-Schlüssel der App an der Nutzernachricht
  add column client_id text,
  -- Audioaufnahme zur Nutzernachricht: { id, kind, durationMs, transcript, mimeType, bytes, note? }
  add column audio jsonb,
  -- Text, wie ihn die App anzeigt, falls er vom Inhalt fürs Modell abweicht (z. B. „IT-Support, …“ oder die Notiz zu einer Aufnahme)
  add column display_text text,
  -- Quellen der Antwort (wie in `runs.sources`), damit die App sie am Verlauf zeigen kann
  add column sources jsonb,
  -- Antwort auf diese Nutzernachricht (nur App): daraus entsteht das Ergebnis, wenn die App eine Anfrage wiederholt
  add column reply_to bigint references messages on delete set null;

create index messages_client_id_idx on messages (conversation_id, client_id) where client_id is not null;
create index messages_reply_to_idx on messages (reply_to) where reply_to is not null;
create index messages_audio_id_idx on messages ((audio ->> 'id')) where audio is not null;
-- Verlauf der App: alle Nachrichten einer Unterhaltung, unabhängig vom Agenten
create index messages_conversation_idx on messages (conversation_id, id desc);

-- Zu welcher Antwort eine Bestätigungsanfrage gehört (die App zeigt die Buttons an dieser Nachricht)
alter table tool_confirmations add column message_id bigint references messages on delete set null;
create index on tool_confirmations (message_id) where status = 'pending';
