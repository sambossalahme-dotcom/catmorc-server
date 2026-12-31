create table if not exists app_settings (
  id integer primary key check (id = 1),
  api_key text not null,
  session_secret text not null,
  created_at timestamptz not null default now(),
  rotated_at timestamptz
);

create table if not exists setup_sessions (
  token_hash text primary key,
  expires_at timestamptz not null
);

create table if not exists password_attempts (
  id bigserial primary key,
  ip text not null,
  attempted_at timestamptz not null default now(),
  success boolean not null default false
);

create index if not exists password_attempts_ip_time
  on password_attempts (ip, attempted_at);
