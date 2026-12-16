-- Computer: Linux-Desktops in eigenen Containern, die ein Agent per Computer-Use bedient (docs/computer-use.md)

create table computers (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name text not null,
  description text not null default '',
  enabled boolean not null default true,
  -- Bildschirm des Desktops; die Liste steht auch in COMPUTER_RESOLUTIONS (computers.ts) und im Manager
  resolution text not null default '1280x800'
    check (resolution in ('1024x768', '1280x720', '1280x800', '1366x768', '1440x900', '1920x1080')),
  cpu_limit real not null default 2 check (cpu_limit between 0.5 and 16),
  memory_mb int not null default 2048 check (memory_mb between 1024 and 32768),
  -- Shell-Befehle (Tool computer_exec) erlaubt
  allow_shell boolean not null default false,
  -- Die Person gibt die Nutzung pro Anfrage per Button frei, Shell-Befehle einzeln
  require_confirmation boolean not null default true,
  -- Höchstzahl der Modell-Züge mit Tools pro Anfrage (sonst 8)
  max_steps int not null default 30 check (max_steps between 5 and 100),
  -- Nach so vielen Minuten ohne Nutzung stoppt der Server den Container
  idle_timeout_minutes int not null default 15 check (idle_timeout_minutes between 1 and 1440),
  -- Token der Steuer-API im Container, verschlüsselt (SecretBox)
  token text not null,
  last_error text,
  last_started_at timestamptz,
  last_used_at timestamptz,
  -- Belegung durch einen laufenden Agentenlauf; gilt nur, solange lock_expires_at in der Zukunft liegt
  lock_owner text,
  lock_expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Ein Computer gehört höchstens einem Agenten
alter table agents add column computer_id uuid references computers on delete set null;
create unique index agents_computer_unique on agents (computer_id) where computer_id is not null;
