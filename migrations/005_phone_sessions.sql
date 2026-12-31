create table if not exists phone_sessions (
  session_key text primary key,
  state jsonb not null,
  updated_at timestamptz not null default now()
);
