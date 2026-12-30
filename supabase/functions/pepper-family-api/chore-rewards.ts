import type postgres from 'npm:postgres@3.4.7'
import {isAdultHouseholdRole, type CalendarContributionActor} from '../_shared/calendar-contribution.ts'

type Member = CalendarContributionActor
type Sql = ReturnType<typeof postgres>
type Tx = postgres.TransactionSql
const zone = 'America/Los_Angeles'
function stop(status: number, error: string): never {
  throw Object.assign(new Error(error),{status})
}

// The audit log is server-only. This extra completion receipt starts eligibility at
// rollout without back-paying old checkoffs or trusting client clocks or balances.
export async function recordCheckoff(tx: Tx, member: Member, id: string) {
  await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,dedupe_key,summary)
    select t.household_id,${member.id},'chore_checked','task',t.id::text,
      (t.completed_at at time zone ${zone})::date::text,'Assigned chore checked off.'
    from public.tasks t join public.household_members m on m.id=t.owner_member_id and m.household_id=t.household_id
    where t.id=${id} and t.household_id=${member.household_id} and t.visibility='household'
      and m.role in ('teen','child') and t.classification='Chore' and t.status='completed'
      and (t.due_at at time zone ${zone})::date=(t.completed_at at time zone ${zone})::date`
}

export async function rewardSummary(tx: Tx, household: string, child: string, today: string) {
  // Include ALL assigned chores for the day, even hidden/snoozed ones. No star
  // for an empty day. Reopening a chore recalculates only unconfirmed progress.
  const days = await tx`
    select (t.due_at at time zone ${zone})::date::text as day, count(*)::int as total,
      array_agg(t.id) as chore_ids,
      count(*) filter(where t.status='completed' and (t.completed_at at time zone ${zone})::date=
        (t.due_at at time zone ${zone})::date)::int as done,
      bool_or(exists(select 1 from public.audit_log a where a.household_id=t.household_id
        and a.event_type='chore_checked' and a.entity_type='task' and a.entity_id=t.id::text
        and a.dedupe_key=(t.due_at at time zone ${zone})::date::text)) as checked
    from public.tasks t
    where t.household_id=${household} and t.owner_member_id=${child} and t.visibility='household'
      and t.classification='Chore' and t.deleted_at is null and t.status<>'canceled'
      and (t.due_at at time zone ${zone})::date<=${today}::date
      and (exists (select 1 from public.household_members p where p.household_id=t.household_id
        and p.id=t.creator_member_id and p.role in ('adult','adult_admin')) or
        exists(select 1 from public.audit_log a join public.household_members p on p.id=a.actor_member_id
          and p.household_id=t.household_id and p.role in ('adult','adult_admin')
          where a.household_id=t.household_id and a.entity_type='task' and a.entity_id=t.id::text and a.event_type='task_assign'))
    group by 1 order by 1`
  // Five distinct local dates are frozen on confirmation. Settling that receipt
  // never touches a card or bank, and a later correction cannot spend a date twice.
  const credits = await tx`
    select c.id::text as id,c.dedupe_key as dates,c.created_at as confirmed,
      (select min(s.created_at) from public.audit_log s where s.household_id=c.household_id
        and s.event_type='family_credit_settled' and s.entity_type=c.entity_type
        and s.entity_id=c.entity_id and s.dedupe_key=c.id::text) as settled
    from public.audit_log c where c.household_id=${household} and c.entity_type='chore_rewards'
      and c.entity_id=${child} and c.event_type='family_credit_confirmed' order by c.id`
  const used = new Set(credits.flatMap(c=>c.dates.split(',')))
  const stars = days.filter(d=>d.checked && d.total===d.done && !used.has(d.day)).map(d=>d.day as string)
  const current = days.find(d=>d.day===today)
  return {id:child,stars,earned_today:stars.includes(today)||used.has(today),today_ids:current?.chore_ids??[],done:current?.done??0,
    total:current?.total??0,unpaid:credits.filter(c=>!c.settled).map(c=>({id:c.id,confirmed:c.confirmed})),
    history:credits.slice(-5).reverse(),settled:credits.filter(c=>c.settled).length}
}

export async function familyRewards(sql: Sql, actor: Member, today: string, body: Record<string,unknown>) {
  if (!isAdultHouseholdRole(actor.role)) stop(403,'A parent manages family credits.')
  return await sql.begin(async tx=>{
    const write = body.action==='family_credit'
    if (write) {
      // Serialize both parents and use the reviewed dates / receipt as the retry key.
      if(typeof body.child!=='string') stop(400,'Choose a child.')
      const [child] = await tx`select id from public.household_members where household_id=${actor.household_id}
        and id::text=${body.child} and active and removed_at is null and role in ('child','teen') for update`
      if(!child) stop(403,'Choose a child in this household.')
      const summary=await rewardSummary(tx,actor.household_id,child.id,today)
      const confirm=body.operation==='confirm'
      if(!confirm && body.operation!=='settle') stop(400,'Choose a reward action.')
      const key=body.key
      const type=confirm?'family_credit_confirmed':'family_credit_settled'
      if(typeof key!=='string' || !key || key.length>54) stop(400,'Choose a reward.')
      const [receipt]=await tx`select id from public.audit_log where household_id=${actor.household_id}
        and entity_type='chore_rewards' and entity_id=${child.id} and event_type=${type} and dedupe_key=${key}`
      if(!receipt) {
        if(confirm ? summary.stars.length<5 || summary.stars.slice(0,5).join(',')!==key :
          !summary.unpaid.some(c=>c.id===key)) stop(409,'Progress changed. Refresh to review it again.')
        await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,dedupe_key,summary)
          values(${actor.household_id},${actor.id},${type},'chore_rewards',${child.id},${key},
            ${confirm?'Five stars confirmed for $5 family credit.':'Parent marked $5 settled outside Pepper.'})`
      }
    }
    const kids=await tx`select id,display_name from public.household_members where household_id=${actor.household_id}
      and active and removed_at is null and role in ('child','teen') order by display_name,id`
    const rewards=[]
    for(const child of kids) rewards.push({name:child.display_name,...await rewardSummary(tx,actor.household_id,child.id,today)})
    return {today,rewards}
  })
}
