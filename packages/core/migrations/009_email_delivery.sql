-- Zustellstatus ausgehender Mails: Der Mail-Dienst (Postfix) meldet im Log, ob ein Empfänger die Mail angenommen,
-- verzögert oder zurückgewiesen hat. Der Server liest das Log und trägt das Ergebnis hier ein.

-- Queue-ID von Postfix: verbindet die Log-Zeilen mit der Mail (das Log nennt die Message-ID nur einmal beim Einliefern)
alter table emails add column queue_id text;
create index emails_queue_id_idx on emails (queue_id) where queue_id is not null;

create table email_deliveries (
  email_id uuid not null references emails on delete cascade,
  recipient text not null,
  -- delivered = vom Zielserver bzw. Relay angenommen, deferred = vorläufig nicht zugestellt (Postfix versucht es weiter),
  -- bounced = endgültig abgewiesen oder aufgegeben
  status text not null check (status in ('delivered', 'deferred', 'bounced')),
  -- Enhanced Status Code, z. B. 5.7.1
  dsn text,
  -- Antwort des Zielservers bzw. Fehlertext aus dem Log
  detail text,
  relay text,
  updated_at timestamptz not null default now(),
  primary key (email_id, recipient)
);
create index on email_deliveries (status, updated_at desc);
