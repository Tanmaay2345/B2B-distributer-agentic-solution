-- D-084: atomic, shared quota for paid document reading. One row per attempt to read a document with a paid provider,
-- written BEFORE the provider is called. Additive and backward compatible: no existing table or row changes, and code
-- from before D-084 ignores this table. Only the server's database role uses it (no client policies, RLS on).
create table public.reading_reservations (
  id uuid primary key,
  org_id uuid not null references public.organizations(id) on delete cascade,
  batch_id uuid not null,
  user_id text not null,
  -- Server-derived: an HMAC for a demo visitor (never a raw address), the user id for a signed-in user.
  client_key text not null,
  -- HMAC of the network a demo visitor came from; null for signed-in users.
  network_key text,
  demo boolean not null default false,
  -- reserved: in progress. succeeded / failed: the provider was called (both consume quota, a failed call may be billed).
  -- released: the provider was never called (consumes nothing). expired: the server died mid-read (consumes quota).
  status text not null default 'reserved' check (status in ('reserved', 'succeeded', 'failed', 'released', 'expired')),
  reserved_at timestamptz not null,
  lease_until timestamptz not null,
  settled_at timestamptz
);

-- Two simultaneous reads of one document cannot both hold a reservation.
create unique index reading_reservations_one_active_per_document on public.reading_reservations (batch_id) where status = 'reserved';
create index reading_reservations_recent on public.reading_reservations (reserved_at);

alter table public.reading_reservations enable row level security;
revoke all on public.reading_reservations from anon, authenticated;

-- One row per request actually sent to the provider, written atomically BEFORE it is sent: the hard cap on real calls.
create table public.reading_provider_calls (
  id uuid primary key,
  reservation_id uuid not null references public.reading_reservations(id) on delete cascade,
  attempt integer not null,
  called_at timestamptz not null,
  -- Filled in from the provider's own answer; stays null when a failed request reported none.
  input_tokens integer,
  output_tokens integer,
  total_tokens integer
);
create index reading_provider_calls_recent on public.reading_provider_calls (called_at);

-- Daily counts of refused requests for the usage report. Counts only: no visitor, network or organisation.
create table public.reading_blocks (
  day date not null,
  scope text not null,
  window_name text not null,
  demo boolean not null,
  blocked integer not null default 0,
  primary key (day, scope, window_name, demo)
);

-- Demo visitor passes: issued only after a solved challenge, within a per-network and an overall daily limit.
create table public.demo_passes (
  id uuid primary key,
  nonce text not null unique,
  network_key text not null,
  issued_at timestamptz not null,
  expires_at timestamptz not null
);
create index demo_passes_recent on public.demo_passes (issued_at);

alter table public.reading_provider_calls enable row level security;
alter table public.reading_blocks enable row level security;
alter table public.demo_passes enable row level security;
revoke all on public.reading_provider_calls, public.reading_blocks, public.demo_passes from anon, authenticated;

-- D-086: the same protection for paid voice. One row per transcription or spoken reply, written BEFORE Gnani is called.
create table public.voice_reservations (
  id uuid primary key,
  org_id uuid not null references public.organizations(id) on delete cascade,
  user_id text not null,
  client_key text not null,
  network_key text,
  demo boolean not null default false,
  kind text not null check (kind in ('transcribe', 'speak')),
  -- A retried request shares this key, so it cannot be billed twice at once.
  dedupe_key text not null,
  status text not null default 'reserved' check (status in ('reserved', 'succeeded', 'failed', 'released', 'expired')),
  reserved_at timestamptz not null,
  lease_until timestamptz not null,
  settled_at timestamptz
);
create unique index voice_reservations_one_active_per_key on public.voice_reservations (dedupe_key) where status = 'reserved';
create index voice_reservations_recent on public.voice_reservations (reserved_at);

-- One row per request really sent to Gnani (a spoken reply can make two), written before it is sent.
create table public.voice_provider_calls (
  id uuid primary key,
  reservation_id uuid not null references public.voice_reservations(id) on delete cascade,
  kind text not null check (kind in ('transcribe', 'speak')),
  called_at timestamptz not null
);
create index voice_provider_calls_recent on public.voice_provider_calls (called_at);

alter table public.voice_reservations enable row level security;
alter table public.voice_provider_calls enable row level security;
revoke all on public.voice_reservations, public.voice_provider_calls from anon, authenticated;
