import type postgres from 'npm:postgres@3.4.7'
import {rewardSummary} from './chore-rewards.ts'
import type { CalendarContributionActor } from '../_shared/calendar-contribution.ts'

type Member = CalendarContributionActor & { slug: string }
type Sql = ReturnType<typeof postgres>

function requireStudent(member: Member) {
  if (!['teen', 'child'].includes(member.role) || !member.slug || !member.active || member.removed_at)
    throw Object.assign(new Error('My Day is for the signed-in student.'), { status: 403 })
}

// Never infer a child's schedule from text in another person's notes or private sources.
export async function studentDay(sql: Sql, member: Member, today: string, zone: string) {
  requireStudent(member)
  return await sql.begin('isolation level repeatable read read only', async tx => {
    const events = await tx`
      select e.id,e.title,e.kind,e.starts_at,e.ends_at,e.location,e.status,e.revision::int,e.visibility='household' as shared,
        e.preparation_instructions,e.transport_status,coalesce(d.display_name,td.display_name) driver,
        a.id as alert_id,a.seen_at,
        case when e.kind='school_pickup' and e.visibility='household' and e.status='confirmed'
          and e.transport_owner_member_id is null and e.trusted_driver_id is null
          and coalesce(e.transport_status,'unassigned')='unassigned' and e.starts_at>now()
          then case when exists (
            select 1 from private.pickup_alerts pa join public.household_members p on p.id=pa.recipient_id
            where pa.event_id=e.id and pa.revision=e.revision and p.household_id=e.household_id
              and p.role in ('adult','adult_admin') and p.active and p.removed_at is null
          ) then 'requested' else 'ask' end end as ride_request
      from public.events e
      left join public.household_members d on d.household_id=e.household_id and d.id=e.transport_owner_member_id
        and d.active and d.removed_at is null and d.role in ('adult','adult_admin')
      left join public.trusted_drivers td on td.household_id=e.household_id and td.id=e.trusted_driver_id and td.active
      left join private.pickup_alerts a on a.event_id=e.id and a.recipient_id=${member.id}
        and a.revision=e.revision and e.kind='school_pickup'
      where e.household_id=${member.household_id} and e.deleted_at is null
        and (e.person_slug=${member.slug} or (e.person_slug is null and e.owner_member_id=${member.id}))
        and (e.visibility='household' or e.owner_member_id=${member.id})
        and e.status in ('tentative','confirmed') and e.kind not in ('task','chore','meal')
        and e.starts_at >= (${today}::date::timestamp at time zone ${zone})
        and e.starts_at < ((${today}::date+2)::timestamp at time zone ${zone})
      order by e.starts_at,e.id`
    // Match Week: honor dated exceptions, suppress replaced pickups (even canceled ones),
    // and never present a routine driver's assignment as an accepted pickup.
    const routines = await tx`
      with days as (select ${today}::date+i as dt from generate_series(0,1) i)
      select 'routine:'||r.id::text||':'||dt::text as id,r.title,r.kind,r.location,
        case when r.kind='school_pickup' and s.dismissal_at is not null then s.dismissal_at
          else (dt+r.starts_local) at time zone ${zone} end as starts_at,
        case when r.kind<>'school_pickup' then (dt+r.ends_local) at time zone ${zone} end as ends_at,
        'routine' as status,d.display_name as driver,case when d.id is not null then 'assigned' end as transport_status
      from private.family_routines r cross join days
      left join public.household_members d on d.household_id=r.household_id and d.id=r.transport_owner_member_id
        and d.active and d.removed_at is null and d.role in ('adult','adult_admin')
      left join private.resolve_school_schedule(${member.household_id},${today}::date,${today}::date+1) s
        on s.student_member_id=${member.id} and s.schedule_date=dt
      where r.household_id=${member.household_id} and r.person_slug=${member.slug} and r.active
        and extract(dow from dt)::int=any(r.days_of_week)
        and (r.effective_start is null or r.effective_start<=dt)
        and (r.effective_end is null or r.effective_end>=dt)
        and (r.kind not in ('school_pickup','school_dropoff') or
          (s.schedule_kind is distinct from 'no_school' and not exists (
            select 1 from public.events e where e.household_id=r.household_id and e.person_slug=r.person_slug
              and e.kind=r.kind and e.visibility='household' and (e.starts_at at time zone ${zone})::date=dt
          )))`
    const rewards=await rewardSummary(tx,member.household_id,member.id,today)
    const tasks = await tx`
      select id,title,status,visibility='household' as shared,updated_at::text as updated_at,
        (due_at at time zone ${zone})::date::text as due_date,
        case when status<>'completed' then case
          when blocked or nullif(btrim(waiting_on),'') is not null then 'Waiting for help'
          when snoozed_until>now() or dismissed_for_date=${today}::date then 'Set aside'
        end end as pause,
        (classification='Chore' or source='pepper_chore') is true as chore
      from public.tasks
      where household_id=${member.household_id} and owner_member_id=${member.id} and deleted_at is null
        and ((status='completed' and (completed_at at time zone ${zone})::date=${today}::date)
          or (status in ('open','in_progress') and id=any(${rewards.today_ids}::uuid[]))
          or (status in ('open','in_progress') and not coalesce(blocked,false)
            and nullif(btrim(waiting_on),'') is null
            and (snoozed_until is null or snoozed_until<=now())
            and dismissed_for_date is distinct from ${today}::date
            and (due_at is null or due_at < ((${today}::date+2)::timestamp at time zone ${zone}))
            and (coalesce(recurrence,'none')='none' or due_at >= (${today}::date::timestamp at time zone ${zone}))))
      order by due_at nulls last,id`
    return { today, zone, member_id: member.id, events: [...events,...routines], tasks, rewards }
  })
}

// Notify the same household's adults once through the existing pickup queue.
// No assignment, event mutation, email access or Google write is authorized here.
export async function requestPickup(sql: Sql, member: Member, eventId: string, revision: number, today: string, zone: string) {
  requireStudent(member)
  return await sql.begin(async tx => {
    const [event] = await tx`select id,revision from public.events
      where household_id=${member.household_id} and person_slug=${member.slug}
        and id=${eventId}::uuid and revision=${revision} and deleted_at is null
        and visibility='household' and kind='school_pickup' and status='confirmed'
        and transport_owner_member_id is null and trusted_driver_id is null
        and coalesce(transport_status,'unassigned')='unassigned' and starts_at>now()
        and starts_at < ((${today}::date+2)::timestamp at time zone ${zone}) for update`
    if (!event) throw Object.assign(new Error('Refresh to check the current pickup.'), { status: 409 })
    const parents = await tx`select id from public.household_members where household_id=${member.household_id}
      and role in ('adult_admin','adult') and active and removed_at is null for share`
    if (!parents.length) throw Object.assign(new Error('Ask a parent directly.'), { status: 409 })
    await tx`insert into private.pickup_alerts (recipient_id,event_id,revision)
      select id,${event.id},${event.revision} from public.household_members where id in ${tx(parents.map(p=>p.id))}
      on conflict (event_id,revision,recipient_id) do nothing`
    return {ok:true}
  })
}
