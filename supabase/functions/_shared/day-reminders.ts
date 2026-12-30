import type postgres from 'npm:postgres@3.4.7'
import {rewardSummary} from '../pepper-family-api/chore-rewards.ts'

type Sql=ReturnType<typeof postgres>
type Send=(token:string,id:string,body:string)=>Promise<number>

// Piggyback only on authorized pickup passes. Recompute eligibility before each
// retry, so finished chores and canceled events do not sit in a delivery queue.
export async function sendDayReminders(sql:Sql,send:Send) {
  const devices=await sql`with local as (select now() at time zone 'America/Los_Angeles' as t)
    select d.session_id,d.token,m.id,m.household_id,m.role,m.slug,p.alerts,p.updated_at::text as settings_version,t::date::text as today,
      extract(hour from t)::int as hour from private.day_preferences p
    join public.household_members m on m.id=p.member_id and m.active and m.removed_at is null
    join public.member_sessions s on s.member_id=p.member_id and s.expires_at>now() and s.revoked_at is null
    join private.pickup_devices d on d.session_id=s.session_id cross join local
    where cardinality(p.alerts)>0 and case when p.quiet_start=p.quiet_end then true
      when p.quiet_start>p.quiet_end then extract(hour from t)>=p.quiet_end and extract(hour from t)<p.quiet_start
      else extract(hour from t)<p.quiet_start or extract(hour from t)>=p.quiet_end end`
  let accepted=0
  for(const d of devices){
    if(!['adult','adult_admin','teen','child'].includes(d.role))continue
    const student=['teen','child'].includes(d.role)
    const choices:{key:string;message:string}[]=[]
    if(d.alerts.includes('requests')){
      const [request]=student?await sql`select id from private.day_requests where member_id=${d.id}
        and household_id=${d.household_id} and reviewed_at>now()-interval '2 hours' order by reviewed_at desc limit 1`:
        await sql`select id from private.day_open_requests where household_id=${d.household_id}
          and created_at>now()-interval '1 day' order by created_at desc limit 1`
      if(request)choices.push({key:'request:'+request.id,message:student?'A parent reviewed your request.':'A family request needs review.'})
    }
    if(d.alerts.includes('activity')){
      const [next]=await sql`select id,starts_at from public.events where household_id=${d.household_id}
        and visibility='household' and deleted_at is null and status='confirmed'
        and kind not in ('task','chore','meal','school_pickup','school_dropoff')
        and (person_slug=${d.slug} or (person_slug is null and owner_member_id=${d.id}))
        and starts_at>now() and starts_at<=now()+interval '45 minutes' order by starts_at,id limit 1`
      if(next)choices.push({key:'activity:'+next.id+':'+Number(new Date(next.starts_at)),message:'An activity starts soon. Check Today.'})
    }
    if(student && (d.alerts.includes('star') || (d.alerts.includes('chores') && d.hour>=16))){
      const reward=await sql.begin(tx=>rewardSummary(tx,d.household_id,d.id,d.today))
      if(reward.earned_today && d.alerts.includes('star'))choices.push({key:'star:'+d.today,message:'You earned a star today!'})
      else if(d.hour>=16 && reward.done<reward.total && d.alerts.includes('chores'))
        choices.push({key:'chores:'+d.today,message:'Check your remaining chores in My Day.'})
    }
    for(const choice of choices){
      const [claim]=await sql`insert into private.day_push(session_id,notice)
        select ${d.session_id},${choice.key} from private.pickup_devices p
          join public.member_sessions s using(session_id)
          join public.household_members m on m.id=s.member_id and m.active and m.removed_at is null
          join private.day_preferences pr on pr.member_id=m.id
          where p.session_id=${d.session_id} and p.token=${d.token} and s.member_id=${d.id} and m.role=${d.role} and m.household_id=${d.household_id}
          and pr.updated_at::text=${d.settings_version} and s.expires_at>now() and s.revoked_at is null
        on conflict(session_id,notice) do update set attempts=private.day_push.attempts+1,retry_at=now()+interval '5 minutes'
          where private.day_push.accepted_at is null and private.day_push.attempts<3 and private.day_push.retry_at<=now()
        returning id`
      if(!claim)continue
      const status=await send(d.token,claim.id,choice.message)
      if(status===200){
        await sql`update private.day_push set accepted_at=now() where id=${claim.id}`
        accepted++
      }else if(status===410)await sql`delete from private.pickup_devices where token=${d.token} and session_id=${d.session_id}`
      break // one new notification per device per pass
    }
  }
  return accepted
}
