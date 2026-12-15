-- App: Jeder Agent hat seinen eigenen Chat (`conversations.external_id = <users.id>:<agents.id>`).
-- Bisher gab es pro Person eine gemeinsame App-Unterhaltung (`external_id = <users.id>`). Ihr Verlauf wird hier auf die
-- Agenten-Chats verteilt. Zeilen ohne Agent (Befehle, Hinweise, Nachrichten ohne Agentenlauf) gehen in den Chat des
-- Agenten, mit dem davor (sonst danach) geschrieben wurde. Was gar keinem Agenten zuzuordnen ist, bleibt in der alten
-- Unterhaltung. Erinnerungen, Bestätigungen und Läufe ziehen mit ihrem Agenten um.

create temporary table app_split on commit drop as
with legacy as (
  select id, external_id from conversations where channel = 'app' and position(':' in external_id) = 0
), direct as (
  -- Agent der Zeile selbst, sonst der ihrer Antwort bzw. der Frage, auf die sie antwortet
  select m.id, m.conversation_id, l.external_id,
         coalesce(m.agent_id,
                  (select r.agent_id from messages r where r.reply_to = m.id and r.agent_id is not null order by r.id limit 1),
                  (select q.agent_id from messages q where q.id = m.reply_to)) as agent_id
  from messages m join legacy l on l.id = m.conversation_id
)
select d.id, d.external_id,
       coalesce(d.agent_id,
                (select p.agent_id from direct p where p.conversation_id = d.conversation_id and p.id < d.id and p.agent_id is not null order by p.id desc limit 1),
                (select n.agent_id from direct n where n.conversation_id = d.conversation_id and n.id > d.id and n.agent_id is not null order by n.id limit 1)) as agent_id
from direct d;

-- Alles, was umzieht: Nachrichten, Erinnerungen, offene und erledigte Bestätigungen, Läufe
create temporary table app_targets on commit drop as
select distinct external_id, agent_id from (
  select external_id, agent_id from app_split where agent_id is not null
  union all
  select l.external_id, x.agent_id from conversations l join reminders x on x.conversation_id = l.id
  where l.channel = 'app' and position(':' in l.external_id) = 0
  union all
  select l.external_id, x.agent_id from conversations l join tool_confirmations x on x.conversation_id = l.id
  where l.channel = 'app' and position(':' in l.external_id) = 0 and x.agent_id is not null
) t
-- Agent inzwischen gelöscht: dann bleibt es in der alten Unterhaltung
where exists (select 1 from agents a where a.id = t.agent_id);

insert into conversations (channel, external_id, type, title, last_message_at)
select 'app', t.external_id || ':' || t.agent_id, 'direct', null,
       (select max(m.created_at) from app_split s join messages m on m.id = s.id where s.external_id = t.external_id and s.agent_id = t.agent_id)
from app_targets t
on conflict (channel, external_id) do nothing;

update messages m set conversation_id = c.id
from app_split s join app_targets t on t.external_id = s.external_id and t.agent_id = s.agent_id
     join conversations c on c.channel = 'app' and c.external_id = s.external_id || ':' || s.agent_id
where m.id = s.id;

update reminders x set conversation_id = c.id
from conversations l, conversations c
where x.conversation_id = l.id and l.channel = 'app' and position(':' in l.external_id) = 0
  and c.channel = 'app' and c.external_id = l.external_id || ':' || x.agent_id;

update tool_confirmations x set conversation_id = c.id
from conversations l, conversations c
where x.conversation_id = l.id and l.channel = 'app' and position(':' in l.external_id) = 0
  and c.channel = 'app' and c.external_id = l.external_id || ':' || x.agent_id;

update runs x set conversation_id = c.id
from conversations l, conversations c
where x.conversation_id = l.id and l.channel = 'app' and position(':' in l.external_id) = 0
  and c.channel = 'app' and c.external_id = l.external_id || ':' || x.agent_id;

update emails x set conversation_id = c.id
from conversations l, conversations c
where x.conversation_id = l.id and l.channel = 'app' and position(':' in l.external_id) = 0
  and c.channel = 'app' and c.external_id = l.external_id || ':' || x.agent_id;
