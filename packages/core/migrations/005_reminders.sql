-- Erinnerungen und zeitgesteuerte Aufgaben: Agenten melden sich zu einem Zeitpunkt oder regelmäßig von selbst

create table reminders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  agent_id uuid not null references agents on delete cascade,
  -- Unterhaltung, in die die Erinnerung geschickt wird (dort wurde sie angelegt)
  conversation_id uuid not null references conversations on delete cascade,
  -- Woran erinnert werden soll – oder eine Aufgabe, die der Agent zum Zeitpunkt erledigt
  text text not null check (length(text) between 1 and 2000),
  -- null = einmalig, sonst Cron-Ausdruck (Minute Stunde Tag Monat Wochentag) in `timezone`
  cron text,
  timezone text not null,
  -- null = erledigt (einmalige Erinnerung ist durch)
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_error text,
  run_count int not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index reminders_due_idx on reminders (next_run_at) where active and next_run_at is not null;
create index on reminders (user_id);

-- Pro Agent abschaltbar
alter table agents add column reminders_enabled boolean not null default true;

-- Plattformspezifische Zustelldaten für Nachrichten, die der Bot von sich aus schickt (z. B. Teams-serviceUrl)
alter table conversations add column delivery jsonb;
