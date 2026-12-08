-- Dashboard: Anmeldung, Sitzungen, Kanalstatus, Unterhaltungstitel

alter table users
  add column password_hash text,
  add column last_login_at timestamptz;

create table sessions (
  token_hash text primary key,
  user_id uuid not null references users on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_seen_at timestamptz not null default now()
);
create index on sessions (user_id);

-- Vom Gateway gemeldeter Zustand der Kanal-Verbindungen
create table channel_status (
  channel text primary key,
  state text not null check (state in ('off', 'starting', 'running', 'error')),
  detail text not null default '',
  account text,
  updated_at timestamptz not null default now()
);

alter table conversations
  add column title text,
  add column last_message_at timestamptz;
