create table if not exists gemini_usage (
  day text primary key,
  requests integer not null default 0
);

create table if not exists mcp_servers (
  url text primary key,
  added_at timestamptz not null default now()
);
