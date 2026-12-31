-- Member-private planning choices survive replacement of the Google read cache.
-- Disconnecting the account drops its choices. The shared calendar writer has no role here.
create table private.calendar_exclusions (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null references private.planning_source_connections(id) on delete cascade,
  calendar_id text not null,
  event_id text not null,
  starts_at timestamptz not null,
  all_day boolean not null,
  series_id text,
  from_occurrence timestamptz,
  check ((series_id is null) = (from_occurrence is null)),
  unique (connection_id, calendar_id, event_id)
);
alter table private.calendar_exclusions enable row level security;
revoke all on private.calendar_exclusions from public, anon, authenticated, service_role;
