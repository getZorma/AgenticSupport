-- zorma-agents: Grundschema
-- Platzhalter {{...}} werden beim Migrieren aus der Konfiguration ersetzt.

create extension if not exists vector;

create table settings (
  key text primary key,
  value jsonb not null
);

-- Identität -----------------------------------------------------------------

create table users (
  id uuid primary key default gen_random_uuid(),
  display_name text not null,
  email text unique,
  role text not null default 'user' check (role in ('admin', 'user')),
  default_agent_id uuid,
  created_at timestamptz not null default now()
);

create table groups (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name text not null,
  created_at timestamptz not null default now()
);

create table group_members (
  group_id uuid not null references groups on delete cascade,
  user_id uuid not null references users on delete cascade,
  primary key (group_id, user_id)
);
create index on group_members (user_id);

-- Verknüpfung Plattform-Konto -> Zorma-Nutzer
create table channel_identities (
  channel text not null,
  external_id text not null,
  user_id uuid not null references users on delete cascade,
  display_name text,
  created_at timestamptz not null default now(),
  primary key (channel, external_id)
);

create table link_codes (
  code text primary key,
  user_id uuid not null references users on delete cascade,
  expires_at timestamptz not null
);

-- Wissen --------------------------------------------------------------------

create table knowledge_spaces (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name text not null,
  description text not null default '',
  created_at timestamptz not null default now()
);

create table space_access (
  space_id uuid not null references knowledge_spaces on delete cascade,
  principal_type text not null check (principal_type in ('everyone', 'group', 'user')),
  principal_id uuid,
  permission text not null default 'read' check (permission in ('read', 'write')),
  check ((principal_type = 'everyone') = (principal_id is null))
);
create unique index space_access_unique
  on space_access (space_id, principal_type, coalesce(principal_id, '00000000-0000-0000-0000-000000000000'));

create table sources (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references knowledge_spaces on delete cascade,
  type text not null check (type in ('upload', 'wikijs')),
  name text not null,
  config jsonb not null default '{}',
  last_synced_at timestamptz,
  last_error text,
  created_at timestamptz not null default now()
);
-- genau eine Upload-Quelle je Wissensbereich
create unique index sources_one_upload_per_space on sources (space_id) where type = 'upload';

create table documents (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references sources on delete cascade,
  space_id uuid not null references knowledge_spaces on delete cascade,
  external_id text not null,
  title text not null,
  uri text,
  mime_type text,
  file_path text,
  content_hash text,
  status text not null default 'pending' check (status in ('pending', 'indexed', 'failed')),
  error text,
  source_updated_at timestamptz,
  indexed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (source_id, external_id)
);
create index on documents (space_id);

create table chunks (
  id bigint generated always as identity primary key,
  document_id uuid not null references documents on delete cascade,
  space_id uuid not null references knowledge_spaces on delete cascade,
  ordinal int not null,
  heading text,
  content text not null,
  embedding vector({{EMBEDDING_DIMENSIONS}}) not null,
  tsv tsvector generated always as (
    to_tsvector('{{TEXT_SEARCH_CONFIG}}'::regconfig, coalesce(heading, '') || ' ' || content)
  ) stored
);
create index on chunks (document_id);
create index on chunks (space_id);
create index on chunks using gin (tsv);
{{EMBEDDING_INDEX}}

-- Agenten -------------------------------------------------------------------

create table agents (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name text not null,
  description text not null default '',
  visibility text not null check (visibility in ('personal', 'group', 'global')),
  owner_user_id uuid references users on delete cascade,
  owner_group_id uuid references groups on delete cascade,
  model text,
  instructions text not null default '',
  retrieval_mode text not null default 'always' check (retrieval_mode in ('always', 'tool', 'off')),
  top_k int not null default 6 check (top_k between 1 and 50),
  temperature real,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((visibility = 'personal') = (owner_user_id is not null)),
  check ((visibility = 'group') = (owner_group_id is not null))
);

alter table users
  add constraint users_default_agent_fk foreign key (default_agent_id) references agents on delete set null;

create table agent_spaces (
  agent_id uuid not null references agents on delete cascade,
  space_id uuid not null references knowledge_spaces on delete cascade,
  primary key (agent_id, space_id)
);

-- Feste Zuordnung eines Chats/Kanals zu einem Agenten.
-- allowed_space_ids begrenzt in Gruppenchats, welches Wissen dort sichtbar werden darf.
create table channel_bindings (
  channel text not null,
  conversation_id text not null,
  agent_id uuid not null references agents on delete cascade,
  allowed_space_ids uuid[] not null default '{}',
  created_at timestamptz not null default now(),
  primary key (channel, conversation_id)
);

-- Konversationen & Audit ----------------------------------------------------

create table conversations (
  id uuid primary key default gen_random_uuid(),
  channel text not null,
  external_id text not null,
  type text not null check (type in ('direct', 'group')),
  created_at timestamptz not null default now(),
  unique (channel, external_id)
);

create table messages (
  id bigint generated always as identity primary key,
  conversation_id uuid not null references conversations on delete cascade,
  agent_id uuid references agents on delete set null,
  user_id uuid references users on delete set null,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  created_at timestamptz not null default now()
);
create index on messages (conversation_id, agent_id, id desc);

create table runs (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid references conversations on delete set null,
  agent_id uuid references agents on delete set null,
  user_id uuid references users on delete set null,
  model text not null,
  prompt_tokens int,
  completion_tokens int,
  allowed_space_ids uuid[] not null default '{}',
  sources jsonb not null default '[]',
  tool_calls int not null default 0,
  duration_ms int,
  error text,
  created_at timestamptz not null default now()
);
create index on runs (created_at desc);
