-- Inter-Agent-Kommunikation (docs/agent-kommunikation.md): Agenten schicken sich Aufgaben und Nachrichten.

-- Pro Agent, beides standardmäßig aus:
--   requests_outbound = der Agent darf andere Agenten anfragen
--   requests_inbound  = der Agent ist für andere Agenten erreichbar: off | all | selected (nur Einträge aus agent_request_access)
alter table agents add column requests_outbound boolean not null default false;
alter table agents add column requests_inbound text not null default 'off' check (requests_inbound in ('off', 'all', 'selected'));

-- Wer einen Agenten mit requests_inbound = 'selected' anfragen darf: bestimmte Agenten (als Absender) oder Gruppen
-- (die anfragende Person ist Mitglied). Ohne Fremdschlüssel auf principal_id, wie bei space_access.
create table agent_request_access (
  agent_id uuid not null references agents on delete cascade,
  principal_type text not null check (principal_type in ('agent', 'group')),
  principal_id uuid not null,
  primary key (agent_id, principal_type, principal_id)
);

-- Eine Anfrage von Agent zu Agent. Wird ein beteiligter Agent oder Nutzer gelöscht, verschwinden seine Anfragen mit
-- (on delete cascade) – eine Anfrage ohne Absender oder Ziel darf nie weiterlaufen.
create table agent_requests (
  id uuid primary key default gen_random_uuid(),
  -- Vorgang (Root-ID): ID der ersten Anfrage. Folgeanfragen mit Bezug und weitergeleitete Anfragen tragen dieselbe thread_id.
  thread_id uuid not null,
  -- Weiterleitung: die Anfrage, in deren automatischer Bearbeitung diese entstanden ist
  parent_id uuid references agent_requests on delete cascade,
  -- Hop-Zähler: 1 = von einem Menschen im Chat ausgelöst, jede automatische Weiterleitung +1
  depth int not null default 1 check (depth >= 1),
  from_agent_id uuid not null references agents on delete cascade,
  -- Mensch, in dessen Auftrag die Anfrage läuft (auch bei Weiterleitungen der ursprüngliche)
  from_user_id uuid not null references users on delete cascade,
  -- Direktchat, in dem die Anfrage entstand; dorthin geht das Ergebnis zurück
  from_conversation_id uuid references conversations on delete set null,
  to_agent_id uuid not null references agents on delete cascade,
  -- Nur mode = 'owner': Besitzerin bzw. Besitzer des persönlichen Zielagenten
  to_user_id uuid references users on delete cascade,
  -- auto  = der Zielagent bearbeitet die Anfrage sofort selbst (Fachagent), mit der Rechte-Schnittmenge Zielagent ∩ from_user
  -- owner = persönlicher Agent einer anderen Person: Er legt ihr das Anliegen vor, zurück geht nur, was sie freigibt
  mode text not null check (mode in ('auto', 'owner')),
  text text not null check (length(text) between 1 and 4000),
  check ((mode = 'owner') = (to_user_id is not null)),
  -- open → working → answered | declined, außerdem expired (Frist abgelaufen) und failed (technischer Fehler, Rechte entzogen)
  -- working: auto = Lauf läuft gerade, owner = der Person vorgelegt, wartet auf ihre Freigabe
  status text not null default 'open' check (status in ('open', 'working', 'answered', 'declined', 'expired', 'failed')),
  answer text,
  error text,
  -- Verarbeitung durch den Worker (höchstens einer gleichzeitig)
  claimed_at timestamptz,
  -- mode = 'owner': wann und wo das Anliegen der Person vorgelegt wurde; note = warum (noch) nicht
  notified_at timestamptz,
  notice_conversation_id uuid references conversations on delete set null,
  notice_message_id bigint references messages on delete set null,
  note text,
  answered_at timestamptz,
  -- Rückmeldung des Ergebnisses an die anfragende Person
  result_claimed_at timestamptz,
  result_delivered_at timestamptz,
  result_message_id bigint references messages on delete set null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index on agent_requests (created_at desc);
create index on agent_requests (thread_id);
create index on agent_requests (to_agent_id, to_user_id) where status in ('open', 'working');
create index on agent_requests (from_user_id, created_at desc);
create index on agent_requests (status) where status in ('open', 'working') or result_delivered_at is null;

-- Bestätigungen, die nicht mit einem bloßen „ja“ freigegeben werden dürfen (Antworten und Anfragen an andere Agenten):
-- nur per Button oder mit „freigeben <Kennung>“. Die Kennung sind die ersten Zeichen der ID.
alter table tool_confirmations add column explicit boolean not null default false;

-- Quellen nicht vertrauenswürdiger Inhalte, die galten, als der Aufruf gehalten wurde (selbst gelesen und aus dem Verlauf
-- geerbt, z. B. 'agent', 'm365'): Die Fortsetzung nach der Bestätigung startet damit getaintet, auch wenn die markierte
-- Nachricht inzwischen aus dem geladenen Verlauf gewandert ist. NULL = nichts Fremdes.
alter table tool_confirmations add column taint_sources text[];

-- Taint über den Lauf hinaus (taint.ts): Quellen nicht vertrauenswürdiger Inhalte, die in dieser Nachricht stehen oder aus
-- denen sie unmittelbar entstanden ist (z. B. 'web', 'agent'; offen für weitere wie 'm365'). Jeder Lauf, der die Nachricht
-- mit dem Verlauf lädt, startet damit getaintet. NULL = nichts Fremdes.
alter table messages add column untrusted_sources text[];

-- Was der bearbeitende Lauf eines Fachagenten außer der Anfrage selbst gelesen hat (z. B. 'web'): Die Antwort trägt diese
-- Quellen weiter – zum anfragenden Agenten und in den Verlauf der anfragenden Person.
alter table agent_requests add column taint_sources text[];
-- Vorlage bei der Zielperson: Zustellauftrag eingereiht (bzw. direkt im Chat ausgeliefert). Erst dann gilt sie als
-- zugestellt; bis dahin reicht der Minuten-Tick sie nach. Für die Rückmeldung gilt dasselbe mit result_delivered_at.
alter table agent_requests add column notice_delivered_at timestamptz;
create index on agent_requests (result_message_id) where result_message_id is not null;
create index on agent_requests (notice_message_id) where notice_message_id is not null;

-- Wann die Person zuletzt ausdrücklich gewählt hat, mit wem sie schreibt (/agent …). Eine Vorlage oder Rückmeldung, die
-- davor kam, lenkt ihre nächste Nachricht nicht mehr zum meldenden Agenten um.
alter table users add column agent_selected_at timestamptz;
