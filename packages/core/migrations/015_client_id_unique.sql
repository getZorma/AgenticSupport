-- Idempotenz der App ohne Zeitfenster: Eine clientId gehört zu genau einer Nutzernachricht pro Unterhaltung.
-- Der eindeutige Index schützt auch, wenn mehrere Serverprozesse laufen (die Sperre im Prozess gilt nur lokal).
-- Ältere Duplikate (aus dem früheren 10-Minuten-Fenster) behalten nur die jüngste Nachricht ihre clientId.
update messages m set client_id = null
where m.client_id is not null and m.role = 'user'
  and exists (select 1 from messages n where n.conversation_id = m.conversation_id and n.client_id = m.client_id and n.role = 'user' and n.id > m.id);
create unique index messages_client_id_unique on messages (conversation_id, client_id) where client_id is not null and role = 'user';
