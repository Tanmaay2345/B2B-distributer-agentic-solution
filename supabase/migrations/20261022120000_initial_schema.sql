-- Kirana distributor workspace — initial Supabase schema (DESIGN.md §E.18, D-034).
--
-- Access model
--   * The Next.js server is the only writer. It connects with DATABASE_URL (the project's
--     `postgres` role, owner of these tables, so RLS does not apply to it) and enforces
--     organisation scoping and creator checks in BatchService.
--   * Row Level Security is enabled on every table as defence in depth: a browser holding
--     the publishable key and a user's session can at most READ its own organisation's rows.
--     No INSERT/UPDATE/DELETE policy exists for `anon` or `authenticated`.
--   * Uploaded files live in the private Storage bucket `documents` (no binaries in Postgres).
--
-- Ids are the application's own UUIDs (crypto.randomUUID), so records keep their ids when
-- migrated from the local JSON store. Review state (retailer groups and product rows of one
-- document under review) stays a versioned JSONB document on `batches`: it is edited as a
-- whole under optimistic concurrency (revision), and its history is relational
-- (`batch_edits`, `audit_events`).

create schema if not exists app_private;
revoke all on schema app_private from public;

-- ---------------------------------------------------------------------------
-- Distributor accounts and their users (users themselves live in auth.users)

create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 200),
  created_at timestamptz not null default now()
);

create table public.memberships (
  org_id uuid not null references public.organizations (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'member')),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
-- D-034: one distributor account per user for now (the server derives the organisation from the session).
create unique index memberships_one_org_per_user on public.memberships (user_id);

-- Membership test used by every RLS policy. SECURITY DEFINER so policies on `memberships`
-- itself cannot recurse; empty search_path so it cannot be hijacked.
create function app_private.is_member(p_org uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.memberships m
    where m.org_id = p_org and m.user_id = (select auth.uid())
  );
$$;
revoke all on function app_private.is_member(uuid) from public;
grant usage on schema app_private to authenticated;
grant execute on function app_private.is_member(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Uploaded documents (one row per upload) and their working review state

create table public.batches (
  id uuid primary key,
  org_id uuid not null references public.organizations (id),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  status text not null check (status in ('uploaded', 'extracting', 'extraction_failed', 'in_review', 'populated', 'cancelled')),
  revision integer not null check (revision >= 0),
  -- Object name in the `documents` bucket.
  storage_key text not null unique check (storage_key ~ '^[a-zA-Z0-9-]+\.(jpg|png|webp|pdf)$'),
  original_name text not null check (char_length(original_name) between 1 and 200),
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  size_bytes integer not null check (size_bytes > 0),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  extraction jsonb,           -- provider, model, demo, completedAt, error
  review jsonb                -- { groups, rows, documentNotes } while/after review
);
-- The same file cannot be active twice in one organisation (duplicate uploads, P-017).
create unique index batches_one_active_per_document on public.batches (org_id, sha256) where status <> 'cancelled';
create index batches_org_created on public.batches (org_id, created_at desc);

-- Corrections and lifecycle steps of a document, in order (append-only; batch.edits).
create table public.batch_edits (
  batch_id uuid not null references public.batches (id) on delete cascade,
  seq integer not null check (seq >= 0),
  org_id uuid not null references public.organizations (id),
  at timestamptz not null,
  revision integer not null,
  kind text check (kind in ('system', 'correction')),
  action text,
  summary text not null,
  change jsonb,               -- { targetId, field, before, after } for field corrections
  structural jsonb,           -- add/move/remove of a line or retailer
  primary key (batch_id, seq)
);
create index batch_edits_corrections on public.batch_edits (batch_id) where kind = 'correction';

-- Immutable provider output, one row per successful extraction.
create table public.extractions (
  id uuid primary key,
  batch_id uuid not null references public.batches (id) on delete cascade,
  org_id uuid not null references public.organizations (id),
  provider text not null,
  model text,
  demo boolean not null,
  created_at timestamptz not null,
  output jsonb not null
);
create index extractions_batch_latest on public.extractions (batch_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Approval and draft orders

-- One approval per document, ever: a retried or racing approval cannot create a second one.
create table public.approvals (
  batch_id uuid primary key references public.batches (id) on delete cascade,
  org_id uuid not null references public.organizations (id),
  revision integer not null check (revision >= 0),
  approved_at timestamptz not null,
  order_ids uuid[] not null
);

create table public.draft_orders (
  id uuid primary key,
  org_id uuid not null references public.organizations (id),
  batch_id uuid not null references public.batches (id),
  batch_revision integer not null,
  retailer_group_id text not null,
  created_at timestamptz not null,
  status text not null default 'draft' check (status = 'draft'),
  legacy_status text not null default 'not_entered' check (legacy_status = 'not_entered'),
  id_code text,
  party_name text not null,
  voucher_date date not null,
  bill_no text,
  narration text,
  source jsonb not null,
  header_corrections jsonb not null default '{}'::jsonb,
  -- One draft per retailer of a document (no duplicate orders, D-015).
  unique (batch_id, retailer_group_id)
);
create index draft_orders_org_created on public.draft_orders (org_id, created_at desc);

create table public.draft_order_lines (
  order_id uuid not null references public.draft_orders (id) on delete cascade,
  s_no integer not null check (s_no > 0),
  org_id uuid not null references public.organizations (id),
  source_row_id text not null,
  i_code text,
  item_name text not null,
  qnty numeric not null check (qnty > 0),
  unit text not null,
  rate numeric,
  sc_pct numeric,
  dsc_pct numeric,
  slip_discount_text text,
  provenance jsonb not null,
  corrections jsonb not null default '{}'::jsonb,
  primary key (order_id, s_no)
);

-- ---------------------------------------------------------------------------
-- Assistant: transcriptions, clarifications, proposals (purged after 30 days)

create table public.transcriptions (
  id uuid primary key,
  org_id uuid not null references public.organizations (id),
  created_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null,
  provider text not null,
  language text not null,
  transcript text not null,
  provider_request_id text,
  request_id text,
  audio_sha256 text not null
);
create unique index transcriptions_request on public.transcriptions (org_id, request_id) where request_id is not null;

create table public.proposals (
  id uuid primary key,
  org_id uuid not null references public.organizations (id),
  batch_id uuid not null references public.batches (id) on delete cascade,
  created_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  via text not null check (via in ('manual', 'voice', 'text_command', 'system')),
  status text not null check (status in ('pending', 'applied', 'rejected', 'expired', 'superseded')),
  base_revision integer not null,
  action jsonb not null,
  ops jsonb not null,
  preview jsonb not null,
  requires_confirmation boolean not null,
  reasons jsonb not null,
  transcription_id uuid references public.transcriptions (id) on delete set null,
  transcript text,
  request_id text,
  request_fingerprint text,
  applied_revision integer,
  decided_at timestamptz,
  decided_by uuid references auth.users (id) on delete set null,
  check ((status = 'applied') = (applied_revision is not null))
);
-- A retried request (same key) can never create a second proposal.
create unique index proposals_request on public.proposals (batch_id, request_id) where request_id is not null;
create index proposals_batch_created on public.proposals (batch_id, created_at);

create table public.clarifications (
  id uuid primary key,
  org_id uuid not null references public.organizations (id),
  batch_id uuid not null references public.batches (id) on delete cascade,
  created_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  via text not null check (via in ('manual', 'voice', 'text_command', 'system')),
  status text not null check (status in ('pending', 'resolved', 'cancelled', 'expired', 'superseded')),
  base_revision integer not null,
  action jsonb not null,
  slot text not null check (slot in ('retailer', 'product', 'to_retailer')),
  query text not null,
  candidates jsonb not null,
  message text not null,
  understood text not null,
  transcript text,
  transcription_id uuid references public.transcriptions (id) on delete set null,
  resolution jsonb,
  decided_at timestamptz
);
create index clarifications_batch on public.clarifications (batch_id);

-- ---------------------------------------------------------------------------
-- Audit trail (append-only, D-025)

create table public.audit_events (
  seq bigint generated always as identity unique,   -- insertion order
  id uuid primary key,
  org_id uuid not null references public.organizations (id),
  batch_id uuid not null references public.batches (id),
  at timestamptz not null,
  actor_user_id text not null,          -- a user's id, or "system"
  via text not null check (via in ('manual', 'voice', 'text_command', 'system')),
  action text not null,
  entity_type text not null check (entity_type in ('batch', 'order')),
  entity_id uuid not null,
  target jsonb,
  before jsonb,
  after jsonb,
  summary text not null,
  revision integer,
  request_id text,
  request_fingerprint text,
  proposal_id uuid                       -- no FK: proposals are purged, their audit trail is kept
);
create index audit_events_batch on public.audit_events (batch_id, seq);
create index audit_events_entity on public.audit_events (entity_id, seq);
create index audit_events_request on public.audit_events (batch_id, request_id) where request_id is not null;

create function app_private.reject_audit_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'audit_events is append-only';
end;
$$;
create trigger audit_events_append_only
  before update or delete on public.audit_events
  for each row execute function app_private.reject_audit_change();

-- ---------------------------------------------------------------------------
-- Row Level Security: members may read their own organisation's rows; nobody writes from a browser.

alter table public.organizations enable row level security;
alter table public.memberships enable row level security;
alter table public.batches enable row level security;
alter table public.batch_edits enable row level security;
alter table public.extractions enable row level security;
alter table public.approvals enable row level security;
alter table public.draft_orders enable row level security;
alter table public.draft_order_lines enable row level security;
alter table public.transcriptions enable row level security;
alter table public.proposals enable row level security;
alter table public.clarifications enable row level security;
alter table public.audit_events enable row level security;

create policy "members read their organisation" on public.organizations
  for select to authenticated using ((select app_private.is_member(id)));
create policy "users read their own memberships" on public.memberships
  for select to authenticated using (user_id = (select auth.uid()));
create policy "members read batches" on public.batches
  for select to authenticated using ((select app_private.is_member(org_id)));
create policy "members read batch edits" on public.batch_edits
  for select to authenticated using ((select app_private.is_member(org_id)));
create policy "members read extractions" on public.extractions
  for select to authenticated using ((select app_private.is_member(org_id)));
create policy "members read approvals" on public.approvals
  for select to authenticated using ((select app_private.is_member(org_id)));
create policy "members read draft orders" on public.draft_orders
  for select to authenticated using ((select app_private.is_member(org_id)));
create policy "members read draft order lines" on public.draft_order_lines
  for select to authenticated using ((select app_private.is_member(org_id)));
create policy "members read audit events" on public.audit_events
  for select to authenticated using ((select app_private.is_member(org_id)));
-- Transcripts, proposals and clarifications belong to the person who made them (D-029).
create policy "creators read their transcriptions" on public.transcriptions
  for select to authenticated using (created_by = (select auth.uid()) and (select app_private.is_member(org_id)));
create policy "creators read their proposals" on public.proposals
  for select to authenticated using (created_by = (select auth.uid()) and (select app_private.is_member(org_id)));
create policy "creators read their clarifications" on public.clarifications
  for select to authenticated using (created_by = (select auth.uid()) and (select app_private.is_member(org_id)));

-- Belt and braces: browser roles have no write privileges at all (RLS would refuse them anyway).
revoke insert, update, delete, truncate on all tables in schema public from anon, authenticated;
revoke all on all tables in schema public from anon;

-- ---------------------------------------------------------------------------
-- Storage: private bucket for uploaded documents. Only the server (secret key) writes;
-- members may read their organisation's files. The app serves files through
-- GET /api/batches/:id/document, so browsers normally never touch Storage directly.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('documents', 'documents', false, 20971520, array['image/jpeg', 'image/png', 'image/webp', 'application/pdf'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

create policy "members read their organisation's documents" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'documents'
    and exists (
      select 1 from public.batches b
      where b.storage_key = storage.objects.name
        and (select app_private.is_member(b.org_id))
    )
  );
