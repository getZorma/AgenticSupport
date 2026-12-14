-- Gemeldete Antworten: Nutzer der Mobile App melden anstößige oder falsche KI-Antworten (Google-Play-Richtlinie
-- „KI-generierte Inhalte“). Antwort und Frage werden kopiert, damit die Meldung auch nach dem Löschen des Verlaufs
-- lesbar bleibt. Wird das Konto gelöscht, verschwinden auch seine Meldungen.
create table message_reports (
  id uuid primary key default gen_random_uuid(),
  message_id bigint references messages on delete set null,
  user_id uuid not null references users on delete cascade,
  agent_id uuid references agents on delete set null,
  channel text not null,
  content text not null,
  question text,
  reason text not null default '',
  created_at timestamptz not null default now(),
  unique (message_id, user_id)
);
create index on message_reports (created_at desc);
