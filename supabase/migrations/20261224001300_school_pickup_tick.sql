-- One pending, single-use authorization for the opt-in school checks worker.
-- No schedule, credential or network call is installed by migration replay.
begin;
create table private.pickup_worker_tick (
  singleton boolean primary key check (singleton),
  ticket_hash bytea check (octet_length(ticket_hash) = 32),
  expires_at timestamptz not null
);
alter table private.pickup_worker_tick enable row level security;
revoke all on private.pickup_worker_tick from public, anon, authenticated, service_role;
commit;
