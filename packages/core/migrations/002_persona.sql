-- Anrede pro Agent (du/Sie) und optionaler Gesprächsstil für menschlich wirkende Antworten
alter table agents
  add column address_form text not null default 'du' check (address_form in ('du', 'sie')),
  add column persona text not null default '';

-- Wurde der Nutzer schon begrüßt? (für die Vorstellung beim ersten Kontakt)
alter table users add column greeted_at timestamptz;
