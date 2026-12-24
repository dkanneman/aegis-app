-- Disposable rehearsal only. Never drop alerts, delivery history or a reviewed change.
begin;
lock table private.school_notices,private.pickup_alerts,private.pickup_devices,private.pickup_push,private.planning_source_connections in access exclusive mode;
do $$ begin
  if current_setting('pepper.disposable_rehearsal',true) is distinct from 'school_pickup'
    or exists(select from private.school_notices)
    or exists(select from private.pickup_devices)
    or exists(select from private.pickup_alerts)
    or exists(select from private.planning_source_connections where school_auto_check or school_attempted_at is not null)
    then raise exception 'Refusing to discard pickup history or settings'; end if;
end $$;
drop trigger notify_pickup on public.events;
drop trigger zz_recheck_pickup on public.events;
drop trigger queue_pickup_push on private.pickup_alerts;
drop function private.notify_pickup(),private.recheck_pickup(),private.queue_pickup_push();
drop table private.pickup_push,private.pickup_devices,private.pickup_alerts,private.school_notices;
alter table private.planning_source_connections drop column school_checked_at,drop column school_attempted_at,drop column school_auto_check;
commit;
