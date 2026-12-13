-- MCP-Tool-Aufrufe und -Ergebnisse einer Antwort, damit der Agent sie in der nächsten Nachricht noch kennt
-- (z. B. Bestätigungstokens von Tools, die erst nach Rückfrage ausführen).
alter table messages add column tool_trace jsonb;
