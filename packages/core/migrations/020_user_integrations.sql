-- Persönliche Integrationen: Nutzer verbinden ein eigenes Konto (zuerst Microsoft 365) mit ihrem persönlichen Agenten.
-- Allgemein gehalten (provider), damit später weitere Anbieter folgen können. Unabhängig von Migration 019.

create table user_integrations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  provider text not null check (provider ~ '^[a-z0-9-]+$'),
  -- Kennung des verbundenen Kontos beim Anbieter (Microsoft: Entra-Objekt-ID „oid“)
  external_id text not null,
  -- Anmeldename bzw. Adresse des verbundenen Kontos (Microsoft: UPN und Postfachadresse)
  account_name text,
  account_email text,
  account_display_name text,
  -- Erteilte Berechtigungen (Microsoft: delegierte Graph-Scopes, Kurzform)
  scopes text[] not null default '{}',
  -- Refresh-Token, verschlüsselt mit SECRET_KEY (enc:v1:…), wird bei jeder Rotation ersetzt
  refresh_token text not null,
  -- invalid: Anbieter hat das Token abgelehnt (abgelaufen, widerrufen) – die Person muss neu verbinden
  status text not null default 'active' check (status in ('active', 'invalid')),
  last_error text,
  connected_at timestamptz not null default now(),
  last_used_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (user_id, provider),
  -- Ein Konto beim Anbieter gehört höchstens zu einem Nutzer
  unique (provider, external_id)
);

-- Einmal-Links zum Verbinden. Gespeichert wird nur der SHA-256-Hash des Tokens.
create table integration_link_requests (
  token_hash text primary key,
  user_id uuid not null references users on delete cascade,
  -- Agent, der den Link erzeugt hat (nur zur Anzeige auf der Verbindungsseite)
  agent_id uuid references agents on delete set null,
  provider text not null check (provider ~ '^[a-z0-9-]+$'),
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index on integration_link_requests (expires_at);

-- Laufende Anmeldungen bei Microsoft (Authorization Code Flow mit PKCE). Der Zustand liegt serverseitig und wird beim
-- Rücksprung genau einmal verbraucht; der Browser hält nur den state im Cookie. Getrennt von der Admin-Anmeldung.
create table integration_oauth_flows (
  -- SHA-256 des state-Werts
  id text primary key,
  link_token_hash text not null references integration_link_requests on delete cascade,
  user_id uuid not null references users on delete cascade,
  provider text not null check (provider ~ '^[a-z0-9-]+$'),
  -- nonce und PKCE-Verifier, verschlüsselt und an diese Zeile gebunden
  secret text not null,
  redirect_uri text not null,
  -- Nach dem Rücksprung, wenn die Person die Verknüpfung noch ausdrücklich bestätigen muss: Ergebnis der Anmeldung
  -- (verschlüsselt, an diese Zeile gebunden) und der Hash des Bestätigungscodes der Seite
  pending text,
  confirm_hash text,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index on integration_oauth_flows (expires_at);
