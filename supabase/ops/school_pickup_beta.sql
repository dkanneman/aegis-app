-- Explicit hosted beta activation only. Run as postgres on mfgyeolvfthxacrqwwtc
-- after deploying the ticket-aware pepper-integrations function. Never run on restore.
-- Pause with select cron.unschedule('pepper-school-pickup');
select cron.schedule('pepper-school-pickup','* * * * *',$job$
  with ticket as materialized (
    select encode(extensions.gen_random_bytes(32),'hex') as value
    where not exists (select from private.pickup_worker_tick) -- first-run health check
      or exists (
        select from private.planning_source_connections
        where capability='gmail' and school_auto_check and status in ('connected','error','pending')
          and (school_attempted_at is null or school_attempted_at < now()-interval '5 minutes')
      )
      or exists (
        select from private.pickup_push p join private.pickup_alerts a on a.id=p.alert_id
        where p.accepted_at is null and p.retry_at<=now() and p.attempts<5
          and a.seen_at is null and a.created_at>now()-interval '1 day'
      )
  ), issued as (
    insert into private.pickup_worker_tick(singleton,ticket_hash,expires_at)
    select true,sha256(convert_to(value,'UTF8')),clock_timestamp()+interval '30 seconds' from ticket
    on conflict (singleton) do update set ticket_hash=excluded.ticket_hash, expires_at=excluded.expires_at
    returning singleton
  )
  select net.http_post(
    url:='https://mfgyeolvfthxacrqwwtc.supabase.co/functions/v1/pepper-integrations',
    headers:=jsonb_build_object('Content-Type','application/json','x-pepper-pickup-tick',ticket.value),
    body:='{}'::jsonb,timeout_milliseconds:=60000
  ) from issued cross join ticket;
$job$);
