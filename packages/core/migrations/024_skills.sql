-- Skills: Anleitungen für wiederkehrende Aufgaben, die ein Agent erst bei Bedarf lädt (Tool skill_load). Im System-Prompt
-- stehen nur Kurzname und Beschreibung; slug, description und instructions entsprechen name, description und Text einer SKILL.md.
create table skills (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name text not null,
  -- Wann der Skill passt – daran entscheidet das Modell, ob es ihn lädt
  description text not null,
  instructions text not null,
  enabled boolean not null default true,
  -- Vom Agenten vorgeschlagen und noch von keinem Admin aktiviert (skill-writing.ts); Entwürfe sind nie aktiv
  draft boolean not null default false check (not (draft and enabled)),
  -- Gesetzt, wenn ein Agent den Skill im Gespräch mit dieser Person geschrieben hat
  created_by_agent_id uuid references agents on delete set null,
  created_by_user_id uuid references users on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table agent_skills (
  agent_id uuid not null references agents on delete cascade,
  skill_id uuid not null references skills on delete cascade,
  primary key (agent_id, skill_id)
);
create index on agent_skills (skill_id);
create index on skills (created_by_agent_id);

-- Darf der Agent selbst Skills schreiben (Tool skill_save)?
alter table agents add column skills_write_enabled boolean not null default false;
