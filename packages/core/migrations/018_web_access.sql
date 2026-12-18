-- Internet-Zugriff pro Agent (docs/internet-zugriff.md): Websuche und Abruf von Webseiten, beides standardmäßig aus.
alter table agents add column web_search_enabled boolean not null default false;
alter table agents add column web_fetch_enabled boolean not null default false;
