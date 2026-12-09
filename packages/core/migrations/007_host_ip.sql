-- Verbindungsoptionen für MCP-Server im internen Netz
-- Feste IP für den Hostnamen der URL (interner DNS), leer = normale Namensauflösung
alter table mcp_servers add column host_ip text not null default '';
-- Zertifikat nicht prüfen (selbstsignierte Zertifikate)
alter table mcp_servers add column ignore_tls_errors boolean not null default false;
