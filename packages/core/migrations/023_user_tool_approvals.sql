-- „Immer erlauben“: Eine Person hat ein MCP-Tool für sich dauerhaft freigegeben. Ihre Aufrufe dieses Tools laufen dann
-- ohne Bestätigung – außer nach fremden Inhalten (Taint), dort fragt Zorma immer. Andere Personen werden weiter gefragt.
-- Gelöscht wird mit der Person bzw. dem Server; im Dashboard (MCP-Server bearbeiten) lassen sich Freigaben widerrufen.
create table user_tool_approvals (
  user_id uuid not null references users on delete cascade,
  server_id uuid not null references mcp_servers on delete cascade,
  tool_name text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, server_id, tool_name)
);
create index user_tool_approvals_server on user_tool_approvals (server_id);
