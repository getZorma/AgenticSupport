-- E-Mail-Versand: Agenten mit eigener Absenderadresse und Protokoll der Mails (vorerst nur ausgehend)

alter table agents
  add column email text check (email is null or (email = lower(email) and length(email) <= 254 and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'));
-- Eindeutig, damit eingehende Mails später genau einem Agenten zugeordnet werden können
create unique index agents_email_unique on agents (email) where email is not null;

create table emails (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid references agents on delete set null,
  -- vorbereitet für eingehende Mails
  direction text not null default 'outbound' check (direction in ('outbound', 'inbound')),
  -- Wer den Versand ausgelöst hat und in welchem Chat (null z. B. bei Test-Mail aus dem Dashboard)
  user_id uuid references users on delete set null,
  conversation_id uuid references conversations on delete set null,
  -- Gesetzt, wenn eine Erinnerung/geplante Aufgabe den Versand ausgelöst hat
  reminder_id uuid references reminders on delete set null,
  from_address text not null,
  to_addresses text[] not null,
  cc_addresses text[] not null default '{}',
  reply_to text,
  subject text not null,
  body_text text not null,
  -- Message-ID der übergebenen Mail (für spätere Zuordnung von Antworten)
  message_id text,
  -- queued = an Postfix übergeben, failed = Übergabe fehlgeschlagen, blocked = von Zorma abgelehnt (Limit, Domain)
  status text not null check (status in ('queued', 'failed', 'blocked')),
  error text,
  created_at timestamptz not null default now()
);
create index on emails (agent_id, created_at desc);
create index on emails (created_at desc);
create index emails_message_id_idx on emails (message_id) where message_id is not null;
