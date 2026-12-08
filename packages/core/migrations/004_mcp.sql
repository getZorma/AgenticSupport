-- MCP-Server als Tool-Quellen für Agenten

create table mcp_servers (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name text not null,
  description text not null default '',
  url text not null,
  transport text not null default 'auto' check (transport in ('auto', 'streamable-http', 'sse')),
  -- [{ name, value }] – Werte verschlüsselt (SecretBox), z. B. Authorization: Bearer …
  headers jsonb not null default '[]',
  enabled boolean not null default true,
  -- null = alle Tools des Servers freigegeben, sonst nur die genannten
  enabled_tools text[],
  -- Zuletzt abgerufene Tool-Liste. Nur Tools aus dieser Liste werden Agenten angeboten.
  tools jsonb not null default '[]',
  server_info jsonb,
  last_checked_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table agent_mcp_servers (
  agent_id uuid not null references agents on delete cascade,
  server_id uuid not null references mcp_servers on delete cascade,
  primary key (agent_id, server_id)
);
create index on agent_mcp_servers (server_id);

-- Welche Tools ein Lauf genutzt hat (Audit): [{ name, server, ok, ms }]
alter table runs add column tools jsonb not null default '[]';
