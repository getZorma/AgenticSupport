-- Reparatur: mcp_servers.confirm_overrides (Toolname → true/false) kann Schlüssel in camelCase enthalten. Auf main las die
-- Datenbankschicht jsonb-Schlüssel camelisiert (`create_ticket` → `createTicket`); das Dashboard schickte sie beim
-- Speichern so zurück. Der Schlüssel passt dann zu keinem Tool mehr, und die Einstellung „immer/nie bestätigen“ greift
-- nicht. Hier werden solche Schlüssel auf den echten Toolnamen aus mcp_servers.tools zurückgesetzt – nur, wenn genau ein
-- Tool dazu passt und der echte Name nicht schon belegt ist. Idempotent: Danach passt jeder Schlüssel zu einem Tool.

-- Wie postgres.toCamel: „_x“ wird zu „X“ (der erste Buchstabe bleibt unverändert)
create function pg_temp.zorma_to_camel(x text) returns text language plpgsql immutable as $$
declare
  r text;
  i int := 2;
begin
  if coalesce(length(x), 0) = 0 then return x; end if;
  r := substr(x, 1, 1);
  while i <= length(x) loop
    if substr(x, i, 1) = '_' then
      i := i + 1;
      r := r || upper(substr(x, i, 1));
    else
      r := r || substr(x, i, 1);
    end if;
    i := i + 1;
  end loop;
  return r;
end $$;

with fixed as (
  select s.id,
         (
           select coalesce(jsonb_object_agg(k.new_key, k.value), '{}'::jsonb)
           from (
             select o.value,
                    case
                      when exists (select 1 from jsonb_array_elements(s.tools) t where t ->> 'name' = o.key) then o.key
                      else coalesce(
                        (
                          select (array_agg(distinct c.name))[1]
                          from (select t ->> 'name' as name from jsonb_array_elements(s.tools) t where pg_temp.zorma_to_camel(t ->> 'name') = o.key) c
                          having count(distinct c.name) = 1
                             and not jsonb_exists(s.confirm_overrides, (array_agg(distinct c.name))[1])
                        ),
                        o.key
                      )
                    end as new_key
             from jsonb_each(s.confirm_overrides) o
           ) k
         ) as repaired
  from mcp_servers s
  where jsonb_typeof(s.tools) = 'array' and jsonb_typeof(s.confirm_overrides) = 'object' and s.confirm_overrides <> '{}'::jsonb
)
update mcp_servers s set confirm_overrides = fixed.repaired
from fixed
where s.id = fixed.id and s.confirm_overrides is distinct from fixed.repaired;

drop function pg_temp.zorma_to_camel(text);
