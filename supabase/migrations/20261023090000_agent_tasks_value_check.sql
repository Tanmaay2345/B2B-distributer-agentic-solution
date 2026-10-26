-- Agent tasks, exact-number checks and agent audit events (DESIGN.md D-043, D-033, D-034, D-042).
--
-- ADDITIVE ONLY. Run once, after 20261022120000_initial_schema.sql. It creates one new table
-- and widens two constraints; it drops no table, column or row. It has NOT been run against
-- the live Supabase project — apply it yourself (SQL editor) after reviewing it.
--
--   * agent_tasks: the deterministic document agent's tasks. The task itself is a versioned
--     JSONB document (state machine, plan, log), updated under optimistic concurrency
--     (revision). "One active task per user" depends on lease expiry, which a unique index
--     cannot express; the server serialises each user's inserts/saves with a transaction-scoped
--     advisory lock and checks it inside the same transaction.
--   * proposals.value_check: the number a spoken/typed quantity or rate change must be
--     confirmed with (D-033). Without it a restored proposal could be applied unchecked.
--   * audit_events: agent steps are audited with entity_type 'agent_task'; task-level events
--     concern no document, so their batch_id is null (document-level ones keep the FK).
--
-- One transaction: if any statement fails (for example a constraint name that differs on the
-- live project), nothing at all is applied and the file can be run again after fixing it.

begin;

create table public.agent_tasks (
  id uuid primary key,
  org_id uuid not null references public.organizations (id),
  created_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  revision integer not null check (revision >= 0),
  state text not null,
  request_id text,
  task jsonb not null
);
-- A retried start (same key) can never create a second task.
create unique index agent_tasks_request on public.agent_tasks (org_id, created_by, request_id) where request_id is not null;
create index agent_tasks_owner on public.agent_tasks (org_id, created_by, created_at desc);

alter table public.agent_tasks enable row level security;
create policy "creators read their agent tasks" on public.agent_tasks
  for select to authenticated using (created_by = (select auth.uid()) and (select app_private.is_member(org_id)));
revoke insert, update, delete, truncate on public.agent_tasks from anon, authenticated;
revoke all on public.agent_tasks from anon;

alter table public.proposals add column value_check jsonb;

alter table public.audit_events drop constraint audit_events_entity_type_check;
alter table public.audit_events add constraint audit_events_entity_type_check
  check (entity_type in ('batch', 'order', 'agent_task'));
alter table public.audit_events alter column batch_id drop not null;
alter table public.audit_events add constraint audit_events_batch_required
  check (batch_id is not null or entity_type = 'agent_task');

commit;
