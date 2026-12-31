create table if not exists bridge_models (
  slot text primary key check (slot in ('latest', 'backup')),
  version text not null,
  notes text not null default '',
  model_sha256 text not null,
  model_size bigint not null,
  model_bytes bytea not null,
  classes_text text not null,
  uploaded_at timestamptz not null default now()
);

create table if not exists bridge_data (
  id text primary key,
  device text not null default '',
  note text not null default '',
  size_bytes bigint not null,
  zip_bytes bytea not null,
  uploaded_at timestamptz not null default now(),
  consumed boolean not null default false,
  consumed_at timestamptz
);

create index if not exists bridge_data_consumed_uploaded
  on bridge_data (consumed, uploaded_at);

create table if not exists bridge_links (
  id text primary key,
  url text not null unique,
  status text not null default 'pending'
    check (status in ('pending', 'queued', 'training', 'done', 'failed')),
  note text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists bridge_links_status
  on bridge_links (status, created_at);
