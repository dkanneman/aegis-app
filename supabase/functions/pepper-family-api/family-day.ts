import type postgres from 'npm:postgres@3.4.7'
import {isAdultHouseholdRole,type CalendarContributionActor} from '../_shared/calendar-contribution.ts'

type Actor=CalendarContributionActor & {slug:string;session_id:string}
type Sql=ReturnType<typeof postgres>
type Body=Record<string,unknown>
function fail(status=409): never {
  throw Object.assign(new Error(status===403?'This action is not available for this profile.':
    'Refresh Today to check the current assignment or preferences.'),{status})
}
const uuid=(id:unknown)=>typeof id==='string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ? id : fail(400)
const hour=(n:unknown)=>typeof n==='number' && Number.isInteger(n) && n>=0 && n<=23 ? n : fail(400)

export async function familyDay(sql:Sql,m:Actor,b:Body) {
  const adult=isAdultHouseholdRole(m.role)
  if(!adult && !['teen','child'].includes(m.role))fail(403)
  return sql.begin(async tx=>{
    if(b.action!=='family_day'){
      const [active]=await tx`select s.session_id from public.member_sessions s
        join public.household_members a on a.id=s.member_id
        where s.session_id=${m.session_id} and s.revoked_at is null and s.expires_at>now()
        and a.id=${m.id} and a.household_id=${m.household_id} and a.role=${m.role}
        and a.active and a.removed_at is null for share of a,s`
      if(!active)fail(403)
    }
    if(b.action==='day_settings'){
      const color=String(b.color)
      const options=adult?['activity','requests']:['activity','chores','star','requests']
      if(!['periwinkle','lavender','sea','coral'].includes(color) || !Array.isArray(b.alerts)
        || b.alerts.length>4 || b.alerts.some(k=>!options.includes(k)))fail(400)
      const favorites=adult && Array.isArray(b.favorites)?b.favorites:[]
      if(favorites.length>10 || favorites.some(v=>typeof v!=='string'||!v.trim()||v.length>240))fail(400)
      const [saved]=await tx`insert into private.day_preferences(member_id,color,alerts,quiet_start,quiet_end,favorites)
        values(${m.id},${color},${tx.array(b.alerts)}::text[],${hour(b.quiet_start)},${hour(b.quiet_end)},${tx.array(favorites)}::text[])
        on conflict(member_id) do update set color=excluded.color, alerts=excluded.alerts,
          quiet_start=excluded.quiet_start, quiet_end=excluded.quiet_end,favorites=excluded.favorites,updated_at=clock_timestamp()
        where private.day_preferences.updated_at::text=${String(b.version||'')} returning member_id`
      if(!saved)fail()
    }
    if(b.action==='day_request'){
      if(adult)fail(403)
      const id=uuid(b.item_id),kind=String(b.kind),version=String(b.version)
      if(!['help','swap','change'].includes(kind))fail(400)
      const [item]=kind==='change'?await tx`select id from public.events
        where household_id=${m.household_id} and id=${id} and visibility='household'
        and (person_slug=${m.slug} or (person_slug is null and owner_member_id=${m.id}))
        and deleted_at is null and status in ('confirmed','tentative') and revision::text=${version}
        and coalesce(ends_at,starts_at)>now() for share`:
        await tx`select id from public.tasks where household_id=${m.household_id} and id=${id}
        and owner_member_id=${m.id} and visibility='household' and deleted_at is null
        and updated_at::text=${version} and status in ('open','in_progress')
        and (${kind}='help' or classification='Chore' or source='pepper_chore') for share`
      if(!item)fail()
      await tx`insert into private.day_requests(household_id,member_id,item_id,version,kind)
        values(${m.household_id},${m.id},${id},${version},${kind}) on conflict do nothing`
      const [same]=await tx`select id from private.day_requests where member_id=${m.id} and household_id=${m.household_id}
        and item_id=${id} and version=${version} and kind=${kind}`
      if(!same)fail()
    }
    if(b.action==='day_review'){
      if(!adult)fail(403)
      const id=uuid(b.request_id),decision=String(b.decision)
      const target=decision==='reassigned'?uuid(b.assigned_id):null
      const [r]=await tx`select * from private.day_requests where id=${id} and household_id=${m.household_id} for update`
      if(!r)fail(403)
      if(!['seen','declined','reassigned'].includes(decision) || (target && r.kind!=='swap') ||
        (decision==='seen' && r.kind==='swap'))fail(400)
      if(r.decision && (r.decision!==decision || r.assigned_id!==target))fail()
      if(!r.decision){
        const [live]=await tx`select id from private.day_open_requests where id=${id} and household_id=${m.household_id}`
        if(!live)fail()
        if(target){
          const [owner]=await tx`select id from public.household_members where id=${target}
            and household_id=${m.household_id} and active and removed_at is null and id<>${r.member_id} for share`
          if(!owner)fail(403)
          await tx`select set_config('pepper.actor_member_id',${m.id}::text,true)`
          const [task]=await tx`update public.tasks set owner_member_id=${target},updated_at=clock_timestamp()
            where id=${r.item_id} and household_id=${m.household_id} and owner_member_id=${r.member_id}
            and visibility='household' and deleted_at is null and status in ('open','in_progress')
            and updated_at::text=${r.version} and (classification='Chore' or source='pepper_chore') returning id`
          if(!task)fail()
          await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary,dedupe_key)
            values(${m.household_id},${m.id},'task_assign','task',${task.id},'Parent approved a chore reassignment.',${'swap:'+id})`
        }
        await tx`update private.day_requests set decision=${decision},assigned_id=${target},
          reviewed_at=now(),reviewer_id=${m.id} where id=${id}`
      }
    }
    const [prefs]=await tx`select color,alerts,quiet_start,quiet_end,favorites,updated_at::text version
      from private.day_preferences where member_id=${m.id}`
    const [device]=await tx`select exists(select from private.pickup_devices where session_id=${m.session_id}) as registered`
    const requests=adult?await tx`select id,member_id,display_name,kind,item_id,title,due
      from private.day_open_requests where household_id=${m.household_id} order by created_at`:
      await tx`select r.id,r.kind,r.item_id,r.version,r.decision from private.day_requests r
        left join private.day_open_requests o on o.id=r.id
        where r.member_id=${m.id} and r.household_id=${m.household_id}
        and (o.id is not null or r.reviewed_at>now()-interval '2 days') order by r.created_at desc`
    return {ok:true,registered:device.registered,requests,prefs:prefs||{color:'periwinkle',alerts:[],
      quiet_start:20,quiet_end:7,favorites:[],version:''}}
  })
}
