-- Bestätigung per Button für verändernde MCP-Tools (Human-in-the-Loop)

-- Welche Tools eines Servers vor der Ausführung bestätigt werden müssen:
--   none     = keine
--   mutating = alle, die der Server nicht ausdrücklich als „nur lesen“ meldet (Standard)
--   all      = alle Tools des Servers
alter table mcp_servers add column confirm_mode text not null default 'mutating' check (confirm_mode in ('none', 'mutating', 'all'));
-- Ausnahmen pro Tool: { "<Toolname>": true } = immer bestätigen, false = nie
alter table mcp_servers add column confirm_overrides jsonb not null default '{}';

-- Gehaltene Tool-Aufrufe. Das Modell löst den Aufruf aus, ausgeführt wird er erst, wenn die anfragende Person
-- im Chat bestätigt – durch das Programm, nicht durch das Modell.
create table tool_confirmations (
  id uuid primary key default gen_random_uuid(),
  -- Nur diese Person darf bestätigen, und nur in dieser Unterhaltung
  user_id uuid not null references users on delete cascade,
  conversation_id uuid not null references conversations on delete cascade,
  agent_id uuid not null references agents on delete cascade,
  -- Wissensbereiche der Anfrage: Die Fortsetzung nach der Bestätigung läuft mit denselben Rechten
  space_ids uuid[] not null default '{}',
  server_id uuid references mcp_servers on delete set null,
  server_slug text not null,
  -- Name des Tools beim MCP-Server und Funktionsname, wie ihn das Modell sieht (<slug>__<tool>)
  tool_name text not null,
  function_name text not null,
  -- ID des Tool-Calls, mit dem das Modell den Aufruf angefordert hat
  tool_call_id text not null,
  arguments jsonb not null,
  -- Text, den die Person zur Bestätigung gesehen hat
  summary text not null,
  -- pending → approved → executed | failed, oder pending → denied | expired
  status text not null default 'pending' check (status in ('pending', 'approved', 'executed', 'failed', 'denied', 'expired')),
  result text,
  expires_at timestamptz not null,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create index on tool_confirmations (conversation_id, user_id) where status = 'pending';
create index on tool_confirmations (created_at desc);
