import type postgres from 'npm:postgres@3.4.7'
import {isAdultHouseholdRole,type CalendarContributionActor} from '../_shared/calendar-contribution.ts'
import {schoolStudents} from '../_shared/pickup-intake.ts'
import {hashSource} from '../_shared/planning-source-runtime.ts'

type Sql = ReturnType<typeof postgres>
type Member = CalendarContributionActor & {slug:string}
type Body = Record<string,unknown>
function stop(message:string,status=409):never {throw Object.assign(new Error(message),{status})}
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
function id(value:unknown) {
  if (typeof value!=='string'||!uuid.test(value)) stop('Choose a valid record.',400)
  return value
}

export async function pickupFeed(sql:Sql,m:Member) {
  const adult=isAdultHouseholdRole(m.role)
  const notices=adult?await sql`
    select n.id,n.subject,n.sender,n.received_at,n.source_url,n.hint
    from private.school_notices n join private.planning_source_connections c on n.connection_id=c.id
    where c.household_id=${m.household_id} and c.member_id=${m.id} and c.capability='gmail'
      and n.decision is null and c.status<>'disconnected' order by n.received_at desc limit 25`:[]
  const rides=await sql`
    select distinct on (e.id) e.id,e.title,e.revision::int,e.starts_at,e.location,
      (select timezone from private.school_profiles p where p.student_member_id=s.id and p.household_id=e.household_id
        and (e.starts_at at time zone p.timezone)::date between p.first_day and p.last_day order by first_day desc limit 1) as zone,
      e.status,e.transport_status,e.transport_owner_member_id as driver_id,d.display_name as driver,
      s.display_name as student,a.id as alert_id,a.seen_at,a.created_at,
      case when ${adult} then (
        select jsonb_agg(jsonb_build_object('name',p.display_name,'acknowledged',ack.seen_at is not null,
          'driver_confirmed',e.transport_status='confirmed' and d.id=p.id)
          order by p.display_name,p.id)
        from private.pickup_alerts ack join public.household_members p on p.id=ack.recipient_id
        where ack.event_id=e.id and ack.revision=a.revision and p.household_id=e.household_id
          and p.id<>${m.id} and p.active and p.removed_at is null
      ) end as recipients
    from private.pickup_alerts a join public.events e on a.event_id=e.id
    left join public.household_members d on d.id=e.transport_owner_member_id and d.household_id=e.household_id
      and d.active and d.removed_at is null and d.role in ('adult_admin','adult')
    join public.household_members s on s.household_id=e.household_id and s.slug=e.person_slug
    where a.recipient_id=${m.id} and e.household_id=${m.household_id} and e.visibility='household'
      and e.kind='school_pickup' and e.deleted_at is null and e.starts_at>=now()-interval '1 day'
      and s.active and s.removed_at is null and (${adult} or s.id=${m.id})
    order by e.id,a.revision desc`
  const drivers=adult && (notices.length || rides.length)?await sql`
    select id,display_name from public.household_members where household_id=${m.household_id}
    and active and removed_at is null and role in ('adult','adult_admin') order by display_name`:[]
  return {ok:true,notices,rides,drivers,students:notices.length?await schoolStudents(sql,m.household_id):[]}
}

export async function schoolDecision(sql:Sql,m:Member,b:Body) {
  if(!isAdultHouseholdRole(m.role))stop('Only a parent can change a pickup.',403)
  const notice=id(b.notice_id)
  return sql.begin(async tx=>{
    const [record]=await tx`
      select n.* from private.school_notices n join private.planning_source_connections c on c.id=n.connection_id
      join public.household_members m on m.id=c.member_id and m.household_id=c.household_id
      join public.member_sessions s on s.member_id=m.id
      where c.household_id=${m.household_id} and c.member_id=${m.id} and n.id=${notice}
        and c.capability='gmail' and c.status<>'disconnected' and m.active and m.removed_at is null
        and m.role in ('adult_admin','adult') and s.session_id=${m.session_id} and s.revoked_at is null and s.expires_at>now()
      for update of n for share of c,m,s`
    if(!record)stop('School notice unavailable.',403)
    const decisionKey=b.action==='school_apply'?await hashSource(JSON.stringify(
      [b.version,b.student_id,b.driver_id,b.date,b.time])):null
    if(record.decision) {
      if(record.decision==='ignored'&&b.action==='school_ignore')return {ok:true,replay:true}
      if(record.decision==='applied'&&decisionKey && decisionKey===record.applied_version)return {ok:true,replay:true,event_id:record.event_id}
      stop('This notice was already reviewed.')
    }
    if(b.action==='school_ignore'){
      await tx`update private.school_notices set decision='ignored',reviewed_at=now() where id=${notice}`
      return {ok:true}
    }
    const student=id(b.student_id),driver=id(b.driver_id)
    const date=String(b.date),time=String(b.time)
    if(!/^20\d\d-\d\d-\d\d$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))stop('Check the school date and dismissal time.',400)
    const profiles=await tx`
      select p.id,p.school_name,p.timezone,s.slug,s.display_name,d.display_name driver,
        (${date}::date+${time}::time) at time zone p.timezone as pickup
      from private.school_profiles p join public.household_members s on s.id=p.student_member_id and s.household_id=p.household_id
      join public.household_members d on d.id=${driver} and d.household_id=p.household_id
      where p.household_id=${m.household_id} and s.id=${student} and s.role in ('child','teen') and s.active and s.removed_at is null
        and d.active and d.removed_at is null and d.role in ('adult_admin','adult')
        and ${date}::date between p.first_day and p.last_day
      for update of p for share of s,d`
    if(profiles.length!==1)stop('Check the student, active school year and adult driver.')
    const p=profiles[0]
    if(+new Date(p.pickup)<=Date.now())stop('This pickup time has passed. Check the notice date.')
    const [schedule]=await tx`
      select * from private.resolve_school_schedule(${m.household_id},${date}::date,${date}::date)
      where school_profile_id=${p.id}`
    if(!schedule?.attendance_required || !schedule.dismissal_at)stop('There is no scheduled school day here. Check the date with school.')
    const rides=await tx`
      select id,starts_at,ends_at,location,revision,transport_owner_member_id,transport_status,
        source,external_event_id,external_calendar_id,external_provider,status,deleted_at
      from public.events where household_id=${m.household_id} and person_slug=${p.slug}
        and kind='school_pickup' and visibility='household'
        and (starts_at at time zone ${p.timezone})::date=${date}::date for update`
    const ride=rides[0]
    if(rides.length>1 || ride && (ride.external_event_id || ride.external_calendar_id || ride.external_provider ||
      !['pepper','pepper_school'].includes(ride.source) || ride.deleted_at || ['completed','canceled'].includes(ride.status)))
      stop('This pickup has multiple, external or closed records. Check the calendar before changing it.')
    const routines=ride?[]:await tx`
      select id,transport_owner_member_id,location from private.family_routines
      where household_id=${m.household_id} and kind='school_pickup' and active and person_slug=${p.slug}
        and extract(dow from ${date}::date)::int=any(days_of_week)
        and (effective_start is null or effective_start<=${date}::date)
        and (effective_end is null or effective_end>=${date}::date) for share`
    if(routines.length>1)stop('There is more than one pickup routine. Check the family schedule first.')
    const prior=ride||routines[0]
    const [oldDriver]=await tx`select id,display_name from public.household_members where household_id=${m.household_id}
      and id=${prior?.transport_owner_member_id||null}::uuid and active and removed_at is null and role in ('adult','adult_admin')`
    const [overlap]=await tx`
      select exists(select 1 from public.events where household_id=${m.household_id} and visibility='household'
        and deleted_at is null and status not in ('canceled','completed') and not all_day
        and (owner_member_id=${driver} or transport_owner_member_id=${driver})
        and id is distinct from ${ride?.id||null}::uuid and starts_at<=${p.pickup}
        and coalesce(ends_at,starts_at+interval '1 minute')>${p.pickup}) busy`
    const version=await hashSource(JSON.stringify({notice,student,driver,date,time,p,ride,routines,oldDriver,schedule,overlap}))
    if(b.action==='school_preview')return {ok:true,version,preview:{student:p.display_name,school:p.school_name,
      previous:ride?.starts_at||schedule.dismissal_at,previous_driver:oldDriver?.display_name||null,
      pickup:p.pickup,driver:p.driver,zone:p.timezone,busy:overlap.busy,location:prior?.location||p.school_name}}
    if(b.action!=='school_apply'||version!==b.version)stop('The pickup changed. Review the latest details first.')
    const sameTime=ride&&+new Date(ride.starts_at)===+new Date(p.pickup)
    const unchanged=sameTime && ride.transport_owner_member_id===driver && ['assigned','confirmed'].includes(ride.transport_status)
    const updated=+new Date(schedule.dismissal_at)!==+new Date(p.pickup)
    if(updated){
      if(schedule.resolution_level==='dated_exception' && schedule.source_label!=='Family reviewed dismissal')
        stop('The school calendar already has a different exception. Check it with school before replacing it.')
      await tx`insert into private.school_schedule_exceptions
        (school_profile_id,exception_date,exception_type,title,attendance_required,dismissal_local,source_label,source_url,source_checked_on)
        values(${p.id},${date},'special_schedule','Updated dismissal',true,${time},'Family reviewed dismissal',
          'https://pepper-family-beta.vercel.app/pepper',current_date)
        on conflict(school_profile_id,exception_date) do update set dismissal_local=excluded.dismissal_local,
          updated_at=now(),source_checked_on=current_date
        where school_schedule_exceptions.source_label='Family reviewed dismissal' returning id`.then(rows=>{
          if(!rows.length)stop('The school calendar changed. Review the new dismissal.')
        })
    }
    let eventId=ride?.id
    await tx`select set_config('pepper.actor_member_id',${m.id},true),set_config('pepper.school_change','reviewed',true)`
    if(!ride){
      const [created]=await tx`
        insert into public.events(household_id,title,kind,person_slug,owner_member_id,starts_at,location,visibility,
          transport_owner_member_id,transport_status,source,created_by_member_id,last_modified_by_member_id,last_modified_session_id)
        values(${m.household_id},${p.display_name+' · School pickup'},'school_pickup',${p.slug},${m.id},${p.pickup},${prior?.location||p.school_name},
          'household',${driver},'assigned','pepper_school',${m.id},${m.id},${m.session_id}) returning id`
      eventId=created.id
    }
    if(!unchanged){
      const rev=Number(ride?.revision||1)
      const [action]=await tx`
        select private.pepper_record_calendar_event_mutation(${m.household_id},${eventId},${m.id},${m.session_id},
          ${ride?'update':'create'},${'school-pickup:'+notice},${rev},${rev},${ride?rev+1:rev},${tx.json({date,time,driver,student})}) id`
      if(ride){
        await tx`update public.events set starts_at=${p.pickup},ends_at=${p.pickup}::timestamptz+(ends_at-starts_at),
          location=${ride.location||p.school_name},
          transport_owner_member_id=${driver},trusted_driver_id=null,transport_status='assigned',
          canonical_content_override=canonical_content_override||jsonb_build_object('starts_at',${p.pickup}::timestamptz,
            'ends_at',${p.pickup}::timestamptz+(ends_at-starts_at)),
          last_modified_by_member_id=${m.id},last_modified_session_id=${m.session_id},
          last_calendar_action_id=${action.id},revision=revision+1,updated_at=now() where id=${eventId}`
      }else await tx`update public.events set last_calendar_action_id=${action.id} where id=${eventId}`
      await tx`select public.recompute_household_consequences(${m.household_id})`
      await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary)
        values(${m.household_id},${m.id},'pickup_requested','event',${eventId},'School pickup updated. Waiting for the driver.')`
    }
    await tx`update private.school_notices set decision='applied',reviewed_at=now(),event_id=${eventId},applied_version=${decisionKey} where id=${notice}`
    await tx`insert into private.pickup_alerts(recipient_id,event_id,revision)
      select member.id,e.id,e.revision from public.events e join public.household_members member on member.household_id=e.household_id
      where e.id=${eventId} and member.active and member.removed_at is null and member.id in
        (${m.id},${driver},${student},${oldDriver?.id||null}::uuid,e.owner_member_id)
      on conflict do nothing`
    return {ok:true,event_id:eventId}
  })
}
