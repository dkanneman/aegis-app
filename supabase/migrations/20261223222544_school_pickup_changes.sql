begin;

-- The source message stays private. Only an adult can promote a reviewed
-- dismissal to the household's school schedule and canonical event.
create table private.school_notices (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null references private.planning_source_connections on delete cascade,
  message_id text not null,
  received_at timestamptz not null,
  subject text not null,
  sender text not null,
  source_url text not null,
  hint jsonb not null,
  decision text check(decision in ('applied','ignored')),
  reviewed_at timestamptz,
  applied_version text,
  event_id uuid references public.events on delete set null,
  unique(connection_id,message_id)
);
create index school_notices_event_idx on private.school_notices(event_id);
alter table private.planning_source_connections
  add column school_checked_at timestamptz,
  add column school_attempted_at timestamptz,
  add column school_auto_check boolean not null default false;
create table private.pickup_alerts (
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid not null references public.household_members on delete cascade,
  notice_id uuid references private.school_notices on delete cascade,
  event_id uuid references public.events on delete cascade,
  revision bigint,
  created_at timestamptz not null default now(),
  seen_at timestamptz,
  check ((notice_id is not null and event_id is null and revision is null)
      or (notice_id is null and event_id is not null and revision > 0 and revision is not null)),
  unique(notice_id, recipient_id),
  unique(event_id, revision, recipient_id)
);
create index pickup_alerts_recipient_idx on private.pickup_alerts(recipient_id, created_at desc);
create table private.pickup_devices (
  token text primary key check (length(token) between 32 and 256 and token ~ '^[0-9a-f]+$'),
  session_id uuid not null references public.member_sessions(session_id) on delete cascade
);
create index pickup_device_session_idx on private.pickup_devices(session_id);
create table private.pickup_push (
  alert_id uuid not null references private.pickup_alerts on delete cascade,
  token text not null references private.pickup_devices on delete cascade,
  attempts integer not null default 0,
  retry_at timestamptz not null default now(),
  accepted_at timestamptz,
  primary key(alert_id,token)
);
create index pickup_push_device_idx on private.pickup_push(token);
create index pickup_push_due_idx on private.pickup_push(retry_at) where accepted_at is null;
alter table private.school_notices enable row level security;
alter table private.pickup_alerts enable row level security;
alter table private.pickup_devices enable row level security;
alter table private.pickup_push enable row level security;
revoke all on private.school_notices, private.pickup_alerts, private.pickup_devices, private.pickup_push from public,anon,authenticated;
grant select,insert,update,delete on private.school_notices, private.pickup_alerts, private.pickup_devices, private.pickup_push to service_role;

create function private.queue_pickup_push() returns trigger language plpgsql security invoker set search_path='' as $$
begin
  insert into private.pickup_push(alert_id,token)
    select new.id,d.token from private.pickup_devices d
    join public.member_sessions s using(session_id)
    where s.member_id=new.recipient_id and s.expires_at>now() and s.revoked_at is null;
  return new;
end;
$$;
create trigger queue_pickup_push after insert on private.pickup_alerts
  for each row execute function private.queue_pickup_push();

-- Acceptance belongs to a specific ride. This covers edits outside the
-- school notice screen, including changes by a different adult.
create function private.recheck_pickup() returns trigger language plpgsql security invoker set search_path='' as $$
begin
  if old.kind='school_pickup' and new.kind='school_pickup' and
    (new.starts_at,new.ends_at,new.location,new.person_slug,new.status,new.deleted_at)
    is distinct from (old.starts_at,old.ends_at,old.location,old.person_slug,old.status,old.deleted_at)
    and new.status not in ('completed','canceled') and new.deleted_at is null then
    new.transport_status:=case when new.transport_owner_member_id is null and new.trusted_driver_id is null
      then 'unassigned' else 'assigned' end;
    new.revision:=greatest(new.revision,old.revision+1);
  end if;
  return new;
end;
$$;
create trigger zz_recheck_pickup before update on public.events
  for each row execute function private.recheck_pickup();

create function private.notify_pickup() returns trigger language plpgsql security invoker set search_path='' as $$
begin
  -- Leave unrelated school routines alone. A reviewed notice starts a chain.
  if current_setting('pepper.school_change',true) is distinct from 'reviewed'
     and not exists(select from private.pickup_alerts a where a.event_id=new.id) then
    return new;
  end if;
  if tg_op='UPDATE' and
    (new.starts_at,new.ends_at,new.location,new.person_slug,new.transport_owner_member_id,new.transport_status,new.status,new.deleted_at)
    is not distinct from (old.starts_at,old.ends_at,old.location,old.person_slug,old.transport_owner_member_id,old.transport_status,old.status,old.deleted_at)
    then return new;
  end if;
  insert into private.pickup_alerts(recipient_id,event_id,revision)
    select m.id,new.id,new.revision from public.household_members m
    where m.household_id=new.household_id and m.active and m.removed_at is null
      and (m.slug=new.person_slug or m.id in (new.transport_owner_member_id,old.transport_owner_member_id,new.owner_member_id,new.created_by_member_id)
        or exists(select 1 from private.school_notices n join private.planning_source_connections c on c.id=n.connection_id
          where n.event_id=new.id and c.member_id=m.id and c.household_id=m.household_id))
    on conflict do nothing;
  return new;
end;
$$;
create trigger notify_pickup after insert or update on public.events
  for each row when (new.kind='school_pickup' and new.visibility='household')
  execute function private.notify_pickup();
revoke all on function private.notify_pickup(),private.recheck_pickup(),private.queue_pickup_push() from public,anon,authenticated;
commit;
