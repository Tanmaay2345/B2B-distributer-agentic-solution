-- D-120 (Phase 5, P5.1): retailer and product records, and draft orders saved at validation ("live drafts").
--
-- ADDITIVE. Creates four tables; adds columns to draft_orders and draft_order_lines; relaxes three NOT NULL columns of
-- draft_order_lines and party_name of draft_orders, because a draft that still needs clarification may lack a value
-- (approval keeps requiring every value, checked by the application as before). No existing row is changed except that
-- the two new state columns are filled for existing rows: every existing draft was created by an approval, so it is
-- 'approved', and every existing line is 'matched'. Code from before D-120 ignores the new columns; with LIVE_DRAFTS
-- unset the new code does not write them either. Not applied anywhere: run supabase/checks/before-20261114120000.sql
-- first (read-only, every row ok), then this file once inside one transaction. Rollback:
-- supabase/manual/rollback-20261114120000.sql (only with LIVE_DRAFTS unset everywhere).

create table public.retailers (
  id uuid primary key,
  org_id uuid not null references public.organizations (id),
  name text not null check (char_length(name) between 1 and 200),
  name_key text not null check (char_length(name_key) between 1 and 200),
  -- unconfirmed: first read on a document not yet approved; active: on an approved document.
  status text not null check (status in ('unconfirmed', 'active')),
  first_batch_id uuid references public.batches (id) on delete set null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (org_id, name_key)
);

-- Another spelling of a retailer, saved only when a person confirmed it (never from a reader's guess).
create table public.retailer_aliases (
  org_id uuid not null references public.organizations (id),
  alias_key text not null check (char_length(alias_key) between 1 and 200),
  retailer_id uuid not null references public.retailers (id) on delete cascade,
  confirmed_by text not null,
  created_at timestamptz not null,
  primary key (org_id, alias_key)
);

create table public.products (
  id uuid primary key,
  org_id uuid not null references public.organizations (id),
  name text not null check (char_length(name) between 1 and 200),
  name_key text not null check (char_length(name_key) between 1 and 200),
  unit text,
  status text not null check (status in ('unconfirmed', 'active')),
  first_batch_id uuid references public.batches (id) on delete set null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (org_id, name_key)
);

create table public.product_aliases (
  org_id uuid not null references public.organizations (id),
  alias_key text not null check (char_length(alias_key) between 1 and 200),
  product_id uuid not null references public.products (id) on delete cascade,
  confirmed_by text not null,
  created_at timestamptz not null,
  primary key (org_id, alias_key)
);

-- Drafts saved at validation: their state, the retailer record, the document revision they reflect. The defaults are
-- what every draft created by an approval is (approved, its lines matched), so code that only creates drafts at approval
-- — today's, and the new code with LIVE_DRAFTS unset — keeps working unchanged; drafts saved at validation always set
-- both explicitly.
alter table public.draft_orders add column retailer_id uuid references public.retailers (id);
alter table public.draft_orders add column review_state text not null default 'approved'
  check (review_state in ('needs_clarification', 'ready', 'approved'));
alter table public.draft_orders add column based_on_revision integer;
alter table public.draft_orders alter column party_name drop not null;
create index draft_orders_retailer on public.draft_orders (retailer_id) where retailer_id is not null;
create index draft_orders_state on public.draft_orders (org_id, review_state, created_at desc);

alter table public.draft_order_lines add column product_id uuid references public.products (id);
alter table public.draft_order_lines add column match_state text not null default 'matched'
  check (match_state in ('matched', 'new', 'needs_clarification'));
alter table public.draft_order_lines alter column item_name drop not null;
alter table public.draft_order_lines alter column qnty drop not null;
alter table public.draft_order_lines alter column unit drop not null;
alter table public.draft_order_lines drop constraint draft_order_lines_qnty_check;
alter table public.draft_order_lines add constraint draft_order_lines_qnty_check check (qnty is null or qnty > 0);
-- An approved draft is complete: every line has a product name, a quantity and a unit (as approval always required).
create or replace function app_private.approved_lines_complete() returns trigger language plpgsql as $$
begin
  if exists (
    select 1 from public.draft_orders o
    where o.id = new.order_id and o.review_state = 'approved'
      and (new.item_name is null or new.qnty is null or new.unit is null)
  ) then
    raise exception 'an approved draft order needs a product, quantity and unit on every line';
  end if;
  return new;
end $$;
create trigger draft_order_lines_approved_complete before insert or update on public.draft_order_lines
  for each row execute function app_private.approved_lines_complete();

alter table public.retailers enable row level security;
alter table public.retailer_aliases enable row level security;
alter table public.products enable row level security;
alter table public.product_aliases enable row level security;
create policy "members read retailers" on public.retailers for select to authenticated using ((select app_private.is_member(org_id)));
create policy "members read retailer aliases" on public.retailer_aliases for select to authenticated using ((select app_private.is_member(org_id)));
create policy "members read products" on public.products for select to authenticated using ((select app_private.is_member(org_id)));
create policy "members read product aliases" on public.product_aliases for select to authenticated using ((select app_private.is_member(org_id)));
revoke insert, update, delete, truncate on public.retailers, public.retailer_aliases, public.products, public.product_aliases from anon, authenticated;
revoke all on public.retailers, public.retailer_aliases, public.products, public.product_aliases from anon;
