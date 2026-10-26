-- MANUAL ROLLBACK of supabase/migrations/20261023090000_agent_tasks_value_check.sql.
-- Not a migration (kept outside supabase/migrations on purpose). Run only if you decide to undo
-- that migration, and switch the app back to code that does not write proposals.value_check first
-- (or to PERSISTENCE=local): this branch's code needs the column.
--
-- One transaction: it either fully restores the previous schema or changes nothing.
-- It REFUSES (and changes nothing) once the agent has been used on this database:
--   * agent audit events cannot be removed — the audit trail is append-only by design, and the
--     original entity-type rule ('batch', 'order') cannot be restored while they exist;
--   * agent tasks are not deleted silently.
-- What it discards: the exact-number checks stored in proposals.value_check (only proposals made
-- after the migration have one; proposals expire after 15 minutes).

begin;

do $$
begin
  if exists (select 1 from public.audit_events where entity_type = 'agent_task' or batch_id is null) then
    raise exception 'Rollback refused: agent audit events exist (the audit trail is append-only). Nothing was changed.';
  end if;
  if exists (select 1 from public.agent_tasks) then
    raise exception 'Rollback refused: agent tasks exist. Nothing was changed.';
  end if;
end
$$;

alter table public.audit_events drop constraint audit_events_batch_required;
alter table public.audit_events alter column batch_id set not null;
alter table public.audit_events drop constraint audit_events_entity_type_check;
alter table public.audit_events add constraint audit_events_entity_type_check
  check (entity_type in ('batch', 'order'));
alter table public.proposals drop column value_check;
drop table public.agent_tasks;

commit;
