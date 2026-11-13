-- D-120 rollback. Only with LIVE_DRAFTS unset everywhere, and only when no draft saved at validation is still waiting
-- (rows whose review_state is not 'approved' are deleted first: they were never approved). Approved drafts keep every
-- value; the relaxed columns are made NOT NULL again only if no approved line lacks a value (it cannot, by the trigger).
delete from public.draft_orders where review_state <> 'approved';
drop trigger if exists draft_order_lines_approved_complete on public.draft_order_lines;
drop function if exists app_private.approved_lines_complete();
alter table public.draft_order_lines drop constraint draft_order_lines_qnty_check;
alter table public.draft_order_lines add constraint draft_order_lines_qnty_check check (qnty > 0);
alter table public.draft_order_lines alter column item_name set not null;
alter table public.draft_order_lines alter column qnty set not null;
alter table public.draft_order_lines alter column unit set not null;
alter table public.draft_order_lines drop column if exists match_state;
alter table public.draft_order_lines drop column if exists product_id;
alter table public.draft_orders alter column party_name set not null;
drop index if exists public.draft_orders_state;
drop index if exists public.draft_orders_retailer;
alter table public.draft_orders drop column if exists based_on_revision;
alter table public.draft_orders drop column if exists review_state;
alter table public.draft_orders drop column if exists retailer_id;
drop table if exists public.product_aliases;
drop table if exists public.products;
drop table if exists public.retailer_aliases;
drop table if exists public.retailers;
