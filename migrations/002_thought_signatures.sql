create table if not exists thought_signatures (
  call_id text primary key,
  signature text not null,
  created_at timestamptz not null default now()
);
