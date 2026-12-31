import {calendarVisibility} from './calendar-visibility.ts'
import {familyDay} from './family-day.ts'
import postgres from 'npm:postgres@3.4.7'
import {chooseMealWeek,uniqueGroceriesForWeek,wantsMealPlanRefresh} from './meal-planning.ts'
import {
  buildDailyPlan,
  dailyPlanActionPatch,
  warningIsHidden,
  type DailyPlanTaskAction,
  type TaskImportance,
  type WarningDecision,
} from './day-planning.ts'
import {publicAppointmentSyncResult} from '../aegis-bridge-worker/logic.ts'
import {calendarMutationActionKey,calendarMutationKind,isAdultHouseholdRole,parseExpectedEventRevision} from '../_shared/calendar-contribution.ts'
import {sourceItems,readSourceStatus} from '../_shared/planning-source-runtime.ts'
import {pickupFeed,schoolDecision} from './school-pickup.ts'
import {studentDay,requestPickup} from './my-day.ts'
import {familyRewards,recordCheckoff} from './chore-rewards.ts'
import {pickupDevice,sendPickupAlerts} from '../_shared/pickup-push.ts'
const DATABASE_SSL=Deno.env.get('PEPPER_DB_SSL')==='disable'?false:'require'
const sql=postgres(Deno.env.get('SUPABASE_DB_URL')!,{ssl:DATABASE_SSL,prepare:false,max:1,idle_timeout:20,connect_timeout:10})
const SUPABASE_URL=Deno.env.get('SUPABASE_URL')||''
if(!SUPABASE_URL)throw new Error('SUPABASE_URL is not configured.')
const BASE=SUPABASE_URL+'/functions/v1'
const PRODUCTION_ORIGIN='https://pepper-family-beta.vercel.app'
const LEGACY_PREVIEW_ORIGIN='https://pepper-v6-private-preview.vercel.app'
const APP_ORIGIN=Deno.env.get('PEPPER_APP_ORIGIN')||PRODUCTION_ORIGIN
const SUPABASE_ANON_KEY=Deno.env.get('SUPABASE_ANON_KEY')||''
const SUPABASE_SERVICE_ROLE_KEY=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')||''
const PROFILE_PHOTO_BUCKET='pepper-profile-photos'
const TARGET=BASE+'/pepper-family-beta-01'
const TELL=BASE+'/pepper-tell-v2'
const CONSEQUENCES=BASE+'/pepper-consequences'
const REFLECTIONS=BASE+'/pepper-reflections'
const HORIZON=BASE+'/pepper-horizon'
const PREPARATION=BASE+'/pepper-preparation'
const RITUALS=BASE+'/pepper-rituals'
const INTEGRATIONS=BASE+'/pepper-integrations'
const CALENDAR=BASE+'/pepper-calendar'
const APPOINTMENT_BRIDGE=BASE+'/aegis-bridge-worker'
const TZ='America/Los_Angeles'
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
function previewOrigin(origin:string){try{const host=new URL(origin).hostname;return /^pepper-family-beta-[a-z0-9-]+-dkanneman-8936s-projects\.vercel\.app$/.test(host)}catch{return false}}
function cors(req:Request){const o=req.headers.get('origin')||'';const allowed=!o||o===APP_ORIGIN||o===PRODUCTION_ORIGIN||o===LEGACY_PREVIEW_ORIGIN||previewOrigin(o)||o.startsWith('http://localhost:')||o.startsWith('http://127.0.0.1:');return {'Access-Control-Allow-Origin':allowed&&o?o:APP_ORIGIN,'Access-Control-Allow-Headers':'apikey,authorization,content-type,x-pepper-session','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Max-Age':'86400','Cache-Control':'no-store','Content-Type':'application/json; charset=utf-8','Vary':'Origin','X-Content-Type-Options':'nosniff'}}
function json(req:Request,body:any,status=200){return new Response(JSON.stringify(body),{status,headers:cors(req)})}
async function validSession(token:string){if(!UUID.test(token))return null;const rows=await sql<any[]>`select m.id,m.household_id,m.slug,m.display_name,m.role,m.active,m.removed_at,s.session_id,s.expires_at from public.member_sessions s join public.household_members m on m.id=s.member_id where s.token=${token}::uuid and s.revoked_at is null and s.expires_at>now() and m.active=true and m.removed_at is null limit 1`;return rows[0]||null}
async function proxy(url:string,headers:any,body:any){const r=await fetch(url,{method:'POST',headers,body:JSON.stringify(body)});const text=await r.text();let data:any;try{data=JSON.parse(text)}catch{data={error:text||'Pepper service error.'}}return {ok:r.ok,status:r.status,data}}
function adult(member:any){return isAdultHouseholdRole(member.role)}
function dateLA(d=new Date()){return new Intl.DateTimeFormat('en-CA',{timeZone:TZ,year:'numeric',month:'2-digit',day:'2-digit'}).format(d)}
function addDays(date:string,n:number){const [y,m,d]=date.split('-').map(Number);return new Date(Date.UTC(y,m-1,d+n)).toISOString().slice(0,10)}
function dayDistance(from:string,to:string){return Math.round((Date.parse(`${to}T00:00:00Z`)-Date.parse(`${from}T00:00:00Z`))/86400000)}
function cleanList(value:any,limit=20){const values=Array.isArray(value)?value:String(value||'').split(/[\n,]/);return [...new Set(values.map((item:any)=>String(item).trim().slice(0,160)).filter(Boolean))].slice(0,limit)}
function eventWithRevision(event:any){
  if(!event)return event
  const revision=Number(event.revision)
  if(!Number.isSafeInteger(revision)||revision<1)throw new Error('Pepper received an invalid event revision.')
  return {...event,revision}
}
function encodedStoragePath(path:string){return path.split('/').map(encodeURIComponent).join('/')}
function storageObjectUrl(path:string){return `${SUPABASE_URL}/storage/v1/object/${PROFILE_PHOTO_BUCKET}/${encodedStoragePath(path)}`}
function storageSignUrl(path:string){return `${SUPABASE_URL}/storage/v1/object/sign/${PROFILE_PHOTO_BUCKET}/${encodedStoragePath(path)}`}
function profilePhotoBytes(value:any){
  const match=String(value||'').match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/)
  if(!match)throw Object.assign(new Error('Choose a JPEG profile photo.'),{status:400})
  let binary=''
  try{binary=atob(match[1])}catch{throw Object.assign(new Error('That profile photo could not be read.'),{status:400})}
  if(!binary.length||binary.length>1048576)throw Object.assign(new Error('Profile photos must be smaller than 1 MB.'),{status:400})
  const bytes=Uint8Array.from(binary,(character)=>character.charCodeAt(0))
  if(bytes.length<4||bytes[0]!==0xff||bytes[1]!==0xd8||bytes[2]!==0xff)throw Object.assign(new Error('That file is not a valid JPEG profile photo.'),{status:400})
  return bytes
}
async function signedProfilePhoto(path:any){
  if(!path||!SUPABASE_SERVICE_ROLE_KEY)return null
  const response=await fetch(storageSignUrl(String(path)),{
    method:'POST',
    headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,authorization:`Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,'content-type':'application/json'},
    body:JSON.stringify({expiresIn:3600}),
  })
  if(!response.ok)return null
  const data=await response.json()
  const signed=data.signedURL||data.signedUrl
  if(!signed)return null
  if(/^https?:\/\//i.test(signed))return signed
  const normalized=String(signed).startsWith('/storage/v1/')
    ?String(signed)
    :String(signed).startsWith('/object/')
      ?`/storage/v1${signed}`
      :`/storage/v1/${String(signed).replace(/^\/+/, '')}`
  return new URL(normalized,SUPABASE_URL).toString()
}
async function profileWithSignedPhoto(profile:any){
  const {avatar_path,...safe}=profile
  return {...safe,avatar_url:await signedProfilePhoto(avatar_path)}
}
async function uploadProfilePhoto(path:string,bytes:Uint8Array){
  if(!SUPABASE_SERVICE_ROLE_KEY)throw new Error('Profile photo storage is not configured.')
  const response=await fetch(storageObjectUrl(path),{
    method:'POST',
    headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,authorization:`Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,'content-type':'image/jpeg','cache-control':'60','x-upsert':'true'},
    body:bytes,
  })
  if(response.ok)return
  const detail=await response.text()
  console.error('Profile photo upload failed',response.status,detail.slice(0,500))
  throw Object.assign(new Error('Pepper could not store that profile photo.'),{status:502})
}
async function deleteProfilePhoto(path:string){
  if(!SUPABASE_SERVICE_ROLE_KEY)throw new Error('Profile photo storage is not configured.')
  const response=await fetch(storageObjectUrl(path),{
    method:'DELETE',
    headers:{apikey:SUPABASE_SERVICE_ROLE_KEY,authorization:`Bearer ${SUPABASE_SERVICE_ROLE_KEY}`},
  })
  if(response.ok||response.status===404)return
  const detail=await response.text()
  console.error('Profile photo delete failed',response.status,detail.slice(0,500))
  throw Object.assign(new Error('Pepper could not remove that profile photo.'),{status:502})
}
async function calendarState(member:any){const rows=await sql<any[]>`select id,connected_by_member_id,provider_calendar_id,calendar_name,calendar_time_zone,status,sync_status,last_attempt_at,last_synced_at,last_error from public.calendar_connections where household_id=${member.household_id}::uuid order by updated_at desc limit 1`;const connection=rows[0]||null;return {configured:false,connected:connection?.status==='connected',connection}}
async function setupProfiles(member:any){
  const profiles=await sql<any[]>`
    select
      m.id as member_id,
      m.household_id,
      coalesce(p.activities,'{}'::text[]) as activities,
      coalesce(nullif(p.school_name,''),school.school_name,'') as school_name,
      coalesce(nullif(p.grade_label,''),school.grade_label,'') as grade_label,
      coalesce(p.dietary_preferences,'{}'::text[]) as dietary_preferences,
      coalesce(p.medications,'{}'::text[]) as medications,
      coalesce(p.goals,'{}'::text[]) as goals,
      p.avatar_path,
      p.avatar_updated_at,
      p.updated_at
    from public.household_members m
    left join private.member_setup_profiles p on p.member_id=m.id
    left join lateral (
      select sp.school_name,sp.grade_label
      from private.school_profiles sp
      where sp.household_id=m.household_id and sp.student_member_id=m.id
      order by sp.last_day desc
      limit 1
    ) school on true
    where m.household_id=${member.household_id}::uuid
    order by m.created_at
  `
  return Promise.all(profiles.map(async(profile:any)=>profileWithSignedPhoto(adult(member)||profile.member_id===member.id?profile:{...profile,medications:[]})))
}
async function trustedDriverState(member:any){
  return sql<any[]>`
    select id,display_name,relationship,active,created_at,updated_at
    from public.trusted_drivers
    where household_id=${member.household_id}::uuid
      and active=true
    order by lower(display_name),created_at
  `
}
function sourceEventKind(event:any){
  const text=`${event?.title||''} ${event?.location||''}`.toLowerCase()
  return ['doctor','dentist','dental','orthodont','pediatr','pulmon','dermat','therapy','physical','checkup','check-up','clinic'].some(token=>text.includes(token))?'appointment':'event'
}
function sourceEventMatchesMember(event:any,target:any){
  const text=String(event?.title||'').toLowerCase()
  return [target?.display_name,target?.slug].map(value=>String(value||'').trim().toLowerCase()).filter(Boolean).some(name=>text.includes(name))
}
function sourceEventForView(event:any,member:any,personSlug:string|null=null){
  const kind=sourceEventKind(event)
  return {
    ...event,
    person_slug:personSlug,
    kind,
    appointment_type:kind==='appointment'?'medical':null,
    visibility:'private',
    owner_member_id:member.id,
    transport_owner_member_id:null,
    trusted_driver_id:null,
    transport_status:null,
    notes:null,
    external_url:event.source_url||null,
    external_organizer_email:null,
    external_organizer_name:null,
    clinician_name:null,
    facility_name:null,
    preparation_instructions:null,
    sync_status:'read_only',
    last_sync_error:null,
    sync_retry_at:null,
    sync_attempt_count:0,
    revision:1,
    updated_at:event.source_updated_at||null,
    read_only:true,
  }
}
async function monthState(member:any){
  const start=dateLA(),end=addDays(start,30)
  const [events,privateInputs,members]=await Promise.all([
    sql<any[]>`
      select e.id,e.title,e.person_slug,e.starts_at,e.ends_at,e.location,e.notes,
        e.status,e.visibility,e.owner_member_id,e.kind,e.transport_owner_member_id,e.trusted_driver_id,
        e.transport_status,e.source,e.external_url,e.external_organizer_email,
        e.external_organizer_name,e.appointment_type,e.clinician_name,e.facility_name,
        e.preparation_instructions,e.source_timezone,e.sync_status,e.last_sync_error,
        e.sync_retry_at,e.sync_attempt_count,e.revision,e.updated_at,e.external_event_id,e.external_calendar_id
      from public.events e
      where e.household_id=${member.household_id}::uuid
        and e.deleted_at is null
        and e.status<>'canceled'
        and e.starts_at>=(${start}::date at time zone 'America/Los_Angeles')
        and e.starts_at<(${end}::date at time zone 'America/Los_Angeles')
        and lower(coalesce(e.kind,'')) not in ('work','task','chore','meal')
        and lower(coalesce(e.title,'')) not like 'house reset%'
        and (
          e.visibility='household'
          or e.owner_member_id=${member.id}::uuid
          or e.person_slug=${member.slug}
        )
      order by e.starts_at
      limit 320
    `,
    sourceItems(sql,member),
    sql<any[]>`select slug,display_name from public.household_members where household_id=${member.household_id}::uuid and active=true and removed_at is null`,
  ])
  const canonicalKeys=new Set(events.filter((event:any)=>event.external_event_id&&event.external_calendar_id).map((event:any)=>`${event.external_calendar_id}:${event.external_event_id}`))
  const imported=privateInputs.events
    .filter((event:any)=>event.starts_at.slice(0,10)>=start&&event.starts_at.slice(0,10)<end)
    .filter((event:any)=>!canonicalKeys.has(`${event.external_calendar_id}:${event.external_event_id}`))
    .map((event:any)=>{
      const title=String(event.title||'').toLowerCase()
      const matched=members.find((candidate:any)=>[candidate.display_name,candidate.slug].map((value:any)=>String(value||'').toLowerCase()).filter(Boolean).some((name:string)=>title.includes(name)))
      return sourceEventForView(event,member,matched?.slug||null)
    })
  return [...events.map(eventWithRevision),...imported].sort((left:any,right:any)=>+new Date(left.starts_at)-+new Date(right.starts_at))
}
async function memberState(member:any,targetSlug:string){
  const targets=await sql<any[]>`select id,slug,display_name,role from public.household_members where household_id=${member.household_id}::uuid and slug=${targetSlug} limit 1`
  const target=targets[0]
  if(!target)throw Object.assign(new Error('Family member not found.'),{status:404})
  const [events,appointments,tasks,profiles,schoolChanges,setup,privateInputs]=await Promise.all([
    sql<any[]>`select e.id,e.title,e.person_slug,e.starts_at,e.ends_at,e.location,e.notes,e.status,e.visibility,e.owner_member_id,e.kind,e.transport_owner_member_id,e.trusted_driver_id,e.transport_status,e.source,(to_jsonb(e)->>'source_url') as source_url,(to_jsonb(e)->>'source_capture_id') as source_capture_id,e.appointment_type,e.clinician_name,e.facility_name,e.preparation_instructions,e.source_timezone,e.sync_status,e.last_sync_error,e.sync_retry_at,e.sync_attempt_count,e.revision,e.updated_at from public.events e where e.household_id=${member.household_id}::uuid and e.deleted_at is null and e.starts_at>=now()-interval '1 day' and e.starts_at<now()+interval '31 days' and (e.person_slug=${target.slug} or e.owner_member_id=${target.id}::uuid or e.transport_owner_member_id=${target.id}::uuid) and (e.visibility='household' or e.owner_member_id=${member.id}::uuid or e.person_slug=${member.slug}) order by e.starts_at limit 120`,
    sql<any[]>`select e.id,e.title,e.person_slug,e.starts_at,e.ends_at,e.location,e.notes,e.status,e.visibility,e.owner_member_id,e.kind,e.transport_owner_member_id,e.trusted_driver_id,e.transport_status,e.source,(to_jsonb(e)->>'source_url') as source_url,(to_jsonb(e)->>'source_capture_id') as source_capture_id,e.appointment_type,e.clinician_name,e.facility_name,e.preparation_instructions,e.source_timezone,e.sync_status,e.last_sync_error,e.sync_retry_at,e.sync_attempt_count,e.revision,e.updated_at from public.events e where e.household_id=${member.household_id}::uuid and e.deleted_at is null and e.starts_at>=now()-interval '1 day' and (e.person_slug=${target.slug} or e.owner_member_id=${target.id}::uuid or e.transport_owner_member_id=${target.id}::uuid) and (e.visibility='household' or e.owner_member_id=${member.id}::uuid or e.person_slug=${member.slug}) and (lower(coalesce(e.kind,''))='appointment' or lower(coalesce(e.title,'')) ~ '(^|[^a-z])dr([^a-z]|$)' or lower(concat_ws(' ',e.title,e.notes,e.location)) ~ '(^|[^a-z])(doctor|dentist|dental|orthodont[a-z]*|pediatri[a-z]*|pulmonolog[a-z]*|cardiolog[a-z]*|dermatolog[a-z]*|endocrinolog[a-z]*|neurolog[a-z]*|allerg[a-z]*|specialist|medical|therapy|therapist|physical|optometr[a-z]*|vision|eye exam|check[ -]?up|well child|wellness|urgent care|clinic)([^a-z]|$)') order by e.starts_at limit 160`,
    sql<any[]>`select t.id,t.title,t.owner_member_id,t.creator_member_id,t.visibility,t.status,t.due_at,t.source,(to_jsonb(t)->>'source_url') as source_url,(to_jsonb(t)->>'source_capture_id') as source_capture_id,t.updated_at,t.created_at,t.area,t.project,t.priority,t.classification,t.tags,t.notes,t.waiting_on,t.recurrence,t.completed_at,t.next_action,t.importance,t.urgency,t.deadline_type,t.due_date_confidence,t.waiting_follow_up_at,t.blocked,t.snoozed_until,t.dismissed_for_date::text,t.manually_pinned,t.daily_plan_state,t.priority_score,t.priority_reason,t.estimated_minutes,t.priority_classification_confidence from public.tasks t where t.household_id=${member.household_id}::uuid and t.deleted_at is null and (t.owner_member_id=${target.id}::uuid or ((lower(concat_ws(' ',t.title,t.project,t.notes,array_to_string(t.tags,' '))) like ${`%${String(target.display_name).toLowerCase()}%`} or lower(concat_ws(' ',t.title,t.project,t.notes,array_to_string(t.tags,' '))) like ${`%${String(target.slug).toLowerCase()}%`}) and lower(coalesce(t.area,'')) in ('health','kids') and lower(concat_ws(' ',t.title,t.project,t.notes,t.classification,array_to_string(t.tags,' '))) ~ '(^|[^a-z])(dr|doctor|dentist|dental|orthodont[a-z]*|pediatri[a-z]*|pulmonolog[a-z]*|cardiolog[a-z]*|dermatolog[a-z]*|endocrinolog[a-z]*|neurolog[a-z]*|allerg[a-z]*|specialist|medical|therapy|therapist|physical|optometr[a-z]*|vision|eye exam|check[ -]?up|well child|wellness|urgent care|clinic)([^a-z]|$)')) and (t.visibility='household' or t.owner_member_id=${member.id}::uuid or t.creator_member_id=${member.id}::uuid) order by case t.status when 'open' then 0 when 'in_progress' then 1 when 'on_hold' then 2 when 'completed' then 3 else 4 end,t.due_at nulls last,t.updated_at desc limit 160`,
    sql<any[]>`select p.id,p.academic_year,p.school_name,p.district_name,p.grade_label,p.timezone,p.family_arrival_target_local::text,p.first_bell_local::text,p.normal_dismissal_local::text,p.first_day::text,p.last_day::text,p.source_label,p.source_url,p.source_checked_on::text from private.school_profiles p where p.household_id=${member.household_id}::uuid and p.student_member_id=${target.id}::uuid order by p.last_day desc limit 1`,
    sql<any[]>`select schedule_date::text,schedule_kind,schedule_title,day_starts_at,dismissal_at,precedence,resolution_level,source_label,source_url from private.resolve_school_schedule(${member.household_id}::uuid,(now() at time zone 'America/Los_Angeles')::date,((now() at time zone 'America/Los_Angeles')::date+interval '31 days')::date) where person_slug=${target.slug} and resolution_level='dated_exception' and transportation_impact=true order by schedule_date limit 6`,
    sql<any[]>`select member_id,activities,school_name,grade_label,dietary_preferences,medications,goals,avatar_path,avatar_updated_at,updated_at from private.member_setup_profiles where household_id=${member.household_id}::uuid and member_id=${target.id}::uuid limit 1`,
    sourceItems(sql,member),
  ])
  const canonicalMemberEvents=[...new Map([...events,...appointments].map((event:any)=>[event.id,eventWithRevision(event)])).values()]
  const canonicalKeys=new Set(canonicalMemberEvents.filter((event:any)=>event.external_event_id&&event.external_calendar_id).map((event:any)=>`${event.external_calendar_id}:${event.external_event_id}`))
  const start=addDays(dateLA(),-1),end=addDays(dateLA(),31)
  const importedMemberEvents=privateInputs.events
    .filter((event:any)=>sourceEventMatchesMember(event,target))
    .filter((event:any)=>event.starts_at.slice(0,10)>=start&&event.starts_at.slice(0,10)<end)
    .filter((event:any)=>!canonicalKeys.has(`${event.external_calendar_id}:${event.external_event_id}`))
    .map((event:any)=>sourceEventForView(event,member,target.slug))
  const memberEvents=[...canonicalMemberEvents,...importedMemberEvents]
    .sort((left:any,right:any)=>+new Date(left.starts_at)-+new Date(right.starts_at))
  const memberProfile=setup[0]||(profiles[0]?{
    member_id:target.id,
    activities:[],
    school_name:profiles[0].school_name,
    grade_label:profiles[0].grade_label,
    dietary_preferences:[],
    medications:[],
    goals:[],
    avatar_path:null,
    avatar_updated_at:null,
    updated_at:null,
  }:null)
  if(memberProfile&&!adult(member)&&target.id!==member.id)memberProfile.medications=[]
  return {member:target,events:memberEvents,tasks,school:profiles[0]?{profile:profiles[0],upcoming_changes:schoolChanges}:null,setup:memberProfile?await profileWithSignedPhoto(memberProfile):null}
}
async function choreState(member:any){
  return sql<any[]>`
    select t.id,t.title,t.owner_member_id,t.creator_member_id,t.visibility,t.status,
      t.due_at,t.source,t.updated_at,t.created_at,t.area,t.project,t.priority,
      t.classification,t.tags,t.notes,t.waiting_on,t.recurrence,t.completed_at,t.next_action,
      t.importance,t.urgency,t.deadline_type,t.due_date_confidence,t.waiting_follow_up_at,
      t.blocked,t.snoozed_until,t.dismissed_for_date::text,t.manually_pinned,t.daily_plan_state,
      t.priority_score,t.priority_reason,t.estimated_minutes,t.priority_classification_confidence
    from public.tasks t
    where t.household_id=${member.household_id}::uuid
      and t.deleted_at is null
      and t.visibility='household'
      and (
        lower(coalesce(t.classification,''))='chore'
        or lower(coalesce(t.area,''))='chores'
        or lower(coalesce(t.project,''))='family chores'
        or lower(coalesce(t.title,'')) ~ '\\m((empty|unload|load)( the)? dishwasher|(wash|put away|fold)( the)? laundry|(do|wash)( the)? dishes|(take out|empty)( the)? trash|clean|cleanup|tidy|vacuum|sweep|mop|(feed|walk)( maggie| the (dog|cat|pet))|set( the)? table|room reset)\\M'
        or exists (
          select 1
          from unnest(coalesce(t.tags,'{}'::text[])) tag
          where lower(tag) in ('chore','chores')
        )
      )
    order by
      case t.status when 'open' then 0 when 'in_progress' then 1 when 'completed' then 2 else 3 end,
      t.due_at nulls last,
      t.updated_at desc
    limit 240
  `
}
async function mealState(member:any){
  const [meals,groceries,mealNeeds]=await Promise.all([
    sql<any[]>`select mp.id,mp.meal_date::text,mp.meal_name,mp.prep_at,mp.eat_at,mp.owner_member_id,mp.shopping_owner_member_id,mp.updated_at from public.meal_plan mp where mp.household_id=${member.household_id}::uuid and mp.meal_date>=(now() at time zone 'America/Los_Angeles')::date and mp.meal_date<((now() at time zone 'America/Los_Angeles')::date+interval '14 days') order by mp.meal_date`,
    sql<any[]>`select g.id,g.item,g.status,g.added_by_member_id,g.completed_by_member_id,g.owner_member_id,g.meal_plan_id,g.origin,g.updated_at,g.created_at from public.groceries g where g.household_id=${member.household_id}::uuid order by case g.status when 'open' then 0 else 1 end,g.created_at desc`,
    sql<any[]>`select n.id,n.member_id,n.need_type,n.label,n.details,n.active,n.updated_at from public.family_meal_needs n where n.household_id=${member.household_id}::uuid and n.active=true order by n.member_id,n.need_type,n.label`,
  ])
  return {meals,groceries,mealNeeds}
}
async function frontSeatConfig(member:any){
  const rows=await sql<any[]>`select id,rotation_key,label,anchor_date::text,participant_member_ids from private.family_rotations where household_id=${member.household_id}::uuid and rotation_key='front-seat' limit 1`
  return rows[0]||null
}
function rotationMemberId(config:any,date:string){
  const participants=Array.isArray(config?.participant_member_ids)?config.participant_member_ids:[]
  if(!participants.length)return null
  const offset=dayDistance(config.anchor_date,date)
  return participants[((offset%participants.length)+participants.length)%participants.length]
}
async function frontSeatState(member:any){
  const config=await frontSeatConfig(member)
  if(!config)return null
  const today=dateLA(),end=addDays(today,6)
  const [members,records]=await Promise.all([
    sql<any[]>`select id,slug,display_name,role from public.household_members where household_id=${member.household_id}::uuid and id=any(${config.participant_member_ids}::uuid[])`,
    sql<any[]>`select id,rotation_date::text,assigned_member_id,status,source,confirmed_at,confirmed_by_member_id from private.family_rotation_days where rotation_id=${config.id}::uuid and rotation_date>=${today}::date and rotation_date<=${end}::date order by rotation_date`,
  ])
  const memberById=new Map(members.map((item:any)=>[item.id,item]))
  const recordByDate=new Map(records.map((item:any)=>[item.rotation_date,item]))
  const participants=config.participant_member_ids.map((id:string)=>memberById.get(id)).filter(Boolean)
  const days=Array.from({length:7},(_,index)=>{
    const date=addDays(today,index)
    const scheduledMemberId=rotationMemberId(config,date)
    const record=recordByDate.get(date)
    const assignedMemberId=record?.assigned_member_id||scheduledMemberId
    return {
      date,
      scheduled_member_id:scheduledMemberId,
      assigned_member_id:assignedMemberId,
      assigned_member:memberById.get(assignedMemberId)||null,
      status:record?.status||'planned',
      source:record?.source||'rotation',
      confirmed_at:record?.confirmed_at||null,
      can_confirm:date===today&&(adult(member)||assignedMemberId===member.id),
    }
  })
  return {id:config.id,key:config.rotation_key,label:config.label,anchor_date:config.anchor_date,participants,days,today:days[0],can_manage:adult(member)}
}
async function updateFrontSeat(member:any,body:any){
  const operation=String(body.operation||'')
  const today=dateLA()
  const requestedDate=String(body.date||today)
  if(requestedDate!==today)throw Object.assign(new Error('Only today’s front-seat turn can be changed here.'),{status:400})
  if(!['assign','reset','confirm'].includes(operation))throw Object.assign(new Error('Choose a front-seat action.'),{status:400})
  const config=await frontSeatConfig(member)
  if(!config)throw Object.assign(new Error('The front-seat rotation is not configured.'),{status:404})
  const existing=await sql<any[]>`select assigned_member_id,status,source from private.family_rotation_days where rotation_id=${config.id}::uuid and rotation_date=${today}::date limit 1`
  const currentMemberId=existing[0]?.assigned_member_id||rotationMemberId(config,today)
  if(operation==='assign'||operation==='reset'){
    if(!adult(member))throw Object.assign(new Error('Only Danielle or Matt can change the front-seat turn.'),{status:403})
  }
  const result=await sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    let assignedMemberId=currentMemberId
    let recordId=config.id
    if(operation==='assign'){
      assignedMemberId=String(body.assigned_member_id||'')
      if(!config.participant_member_ids.includes(assignedMemberId))throw Object.assign(new Error('Choose Posey, Chloe, or Lyra.'),{status:400})
      const rows=await tx<any[]>`insert into private.family_rotation_days(rotation_id,household_id,rotation_date,assigned_member_id,status,source,updated_by_member_id,updated_at) values(${config.id}::uuid,${member.household_id}::uuid,${today}::date,${assignedMemberId}::uuid,'planned','manual',${member.id}::uuid,now()) on conflict(rotation_id,rotation_date) do update set assigned_member_id=excluded.assigned_member_id,status='planned',source='manual',updated_by_member_id=excluded.updated_by_member_id,confirmed_by_member_id=null,confirmed_at=null,updated_at=now() returning id`
      recordId=rows[0].id
    }else if(operation==='reset'){
      await tx`delete from private.family_rotation_days where rotation_id=${config.id}::uuid and rotation_date=${today}::date`
      assignedMemberId=rotationMemberId(config,today)
    }else{
      if(!adult(member)&&member.id!==currentMemberId)throw Object.assign(new Error('Only today’s rider or an adult can confirm this turn.'),{status:403})
      const rows=await tx<any[]>`insert into private.family_rotation_days(rotation_id,household_id,rotation_date,assigned_member_id,status,source,updated_by_member_id,confirmed_by_member_id,confirmed_at,updated_at) values(${config.id}::uuid,${member.household_id}::uuid,${today}::date,${currentMemberId}::uuid,'confirmed',${existing[0]?.source||'rotation'},${member.id}::uuid,${member.id}::uuid,now(),now()) on conflict(rotation_id,rotation_date) do update set status='confirmed',updated_by_member_id=excluded.updated_by_member_id,confirmed_by_member_id=excluded.confirmed_by_member_id,confirmed_at=now(),updated_at=now() returning id`
      recordId=rows[0].id
    }
    const assigned=await tx<any[]>`select display_name from public.household_members where id=${assignedMemberId}::uuid and household_id=${member.household_id}::uuid limit 1`
    const summary=operation==='reset'?`Front-seat turn reset to the regular rotation: ${assigned[0]?.display_name||'assigned rider'}.`:operation==='confirm'?`${assigned[0]?.display_name||'Assigned rider'} confirmed the front-seat turn.`:`Front-seat turn assigned to ${assigned[0]?.display_name||'assigned rider'}.`
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,${`front_seat_${operation}`},'family_rotation',${recordId}::uuid,${summary})`
    return {ok:true,operation}
  })
  return {...result,frontSeat:await frontSeatState(member)}
}
async function householdMember(tx:any,member:any,id:string){
  if(!id)return null
  if(!UUID.test(id))throw Object.assign(new Error('Choose someone in this household.'),{status:400})
  const rows=await tx<any[]>`select id from public.household_members where id=${id}::uuid and household_id=${member.household_id}::uuid and active=true and removed_at is null limit 1`
  if(!rows[0])throw Object.assign(new Error('Choose someone in this household.'),{status:400})
  return rows[0]
}
async function upsertMeal(member:any,body:any){
  if(!adult(member))throw Object.assign(new Error('Only an adult can change the family meal plan.'),{status:403})
  const mealDate=String(body.meal_date||'').trim()
  const mealName=String(body.meal_name||'').trim().slice(0,240)
  const ownerId=body.owner_member_id==null?'':String(body.owner_member_id)
  const shoppingOwnerId=body.shopping_owner_member_id==null?'':String(body.shopping_owner_member_id)
  if(!/^\d{4}-\d{2}-\d{2}$/.test(mealDate)||!mealName)throw Object.assign(new Error('Choose a day and name the meal.'),{status:400})
  return sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    await householdMember(tx,member,ownerId)
    await householdMember(tx,member,shoppingOwnerId)
    const rows=await tx<any[]>`insert into public.meal_plan(household_id,meal_date,meal_name,owner_member_id,shopping_owner_member_id,updated_at) values(${member.household_id}::uuid,${mealDate}::date,${mealName},${ownerId||null}::uuid,${shoppingOwnerId||null}::uuid,now()) on conflict(household_id,meal_date) do update set meal_name=excluded.meal_name,owner_member_id=excluded.owner_member_id,shopping_owner_member_id=excluded.shopping_owner_member_id,updated_at=now() returning id,meal_date::text,meal_name,prep_at,eat_at,owner_member_id,shopping_owner_member_id,updated_at`
    const meal=rows[0]
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'meal_upserted','meal',${meal.id}::uuid,${`${mealName} saved for ${mealDate}.`})`
    return {ok:true,meal}
  })
}
async function upsertMealNeed(member:any,body:any){
  if(!adult(member))throw Object.assign(new Error('Only an adult can change family meal needs.'),{status:403})
  const id=String(body.id||'')
  const memberId=String(body.member_id||'')
  const needType=String(body.need_type||'preference').trim().toLowerCase()
  const label=String(body.label||'').trim().slice(0,160)
  const details=String(body.details||'').trim().slice(0,500)
  const active=body.active!==false
  if(id&&!UUID.test(id))throw Object.assign(new Error('Meal need not found.'),{status:400})
  if(!['allergy','avoidance','preference','nutrition','schedule'].includes(needType))throw Object.assign(new Error('Choose a valid meal need type.'),{status:400})
  return sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    if(id){
      const rows=await tx<any[]>`update public.family_meal_needs set active=${active},updated_at=now() where id=${id}::uuid and household_id=${member.household_id}::uuid returning id,member_id,need_type,label,details,active,updated_at`
      if(!rows[0])throw Object.assign(new Error('Meal need not found.'),{status:404})
      await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'meal_need_updated','meal_need',${id}::uuid,${active?'Family meal need restored.':'Family meal need removed.'})`
      return {ok:true,mealNeed:rows[0]}
    }
    if(!label)throw Object.assign(new Error('Describe the meal need.'),{status:400})
    await householdMember(tx,member,memberId)
    const rows=await tx<any[]>`insert into public.family_meal_needs(household_id,member_id,need_type,label,details,active,created_by_member_id) values(${member.household_id}::uuid,${memberId}::uuid,${needType},${label},${details||null},true,${member.id}::uuid) on conflict(household_id,member_id,lower(label)) do update set need_type=excluded.need_type,details=excluded.details,active=true,updated_at=now() returning id,member_id,need_type,label,details,active,updated_at`
    const mealNeed=rows[0]
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'meal_need_added','meal_need',${mealNeed.id}::uuid,${`${label} added to family meal needs.`})`
    return {ok:true,mealNeed}
  })
}
async function validateMeal(tx:any,member:any,id:string){
  if(!id)return null
  if(!UUID.test(id))throw Object.assign(new Error('Choose a meal in this plan.'),{status:400})
  const rows=await tx<any[]>`select id from public.meal_plan where id=${id}::uuid and household_id=${member.household_id}::uuid limit 1`
  if(!rows[0])throw Object.assign(new Error('Choose a meal in this plan.'),{status:400})
  return rows[0]
}
async function createGrocery(member:any,body:any){
  const item=String(body.item||'').trim().slice(0,200)
  const mealPlanId=body.meal_plan_id==null?'':String(body.meal_plan_id)
  const requestedOwner=body.owner_member_id==null?'':String(body.owner_member_id)
  const ownerId=adult(member)?requestedOwner:member.id
  if(!item)throw Object.assign(new Error('Add a grocery item first.'),{status:400})
  return sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    await householdMember(tx,member,ownerId)
    await validateMeal(tx,member,mealPlanId)
    const rows=await tx<any[]>`insert into public.groceries(household_id,item,status,added_by_member_id,owner_member_id,meal_plan_id,origin) values(${member.household_id}::uuid,${item},'open',${member.id}::uuid,${ownerId||null}::uuid,${mealPlanId||null}::uuid,'manual') on conflict(household_id,(lower(btrim(item)))) where status='open' do update set owner_member_id=coalesce(excluded.owner_member_id,groceries.owner_member_id),meal_plan_id=coalesce(excluded.meal_plan_id,groceries.meal_plan_id),origin='manual',updated_at=now() returning id,item,status,added_by_member_id,completed_by_member_id,owner_member_id,meal_plan_id,origin,updated_at,created_at`
    const grocery=rows[0]
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'grocery_created','grocery',${grocery.id}::uuid,${`${item} added to the weekly grocery plan.`})`
    return {ok:true,grocery}
  })
}
async function updateGrocery(member:any,body:any){
  const id=String(body.id||'')
  const operation=String(body.operation||'')
  const ownerId=body.owner_member_id==null?'':String(body.owner_member_id)
  const mealPlanId=body.meal_plan_id==null?'':String(body.meal_plan_id)
  if(!UUID.test(id)||!['assign','attach','edit','complete','reopen'].includes(operation))throw Object.assign(new Error('Invalid grocery update.'),{status:400})
  return sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    const rows=await tx<any[]>`select id,item,status,owner_member_id,meal_plan_id from public.groceries where id=${id}::uuid and household_id=${member.household_id}::uuid for update`
    const grocery=rows[0]
    let resultId=id
    if(!grocery)throw Object.assign(new Error('Grocery item not found.'),{status:404})
    if(operation==='assign'){
      if(!adult(member))throw Object.assign(new Error('Only an adult can assign groceries.'),{status:403})
      await householdMember(tx,member,ownerId)
      await tx`update public.groceries set owner_member_id=${ownerId||null}::uuid,updated_at=now() where id=${id}::uuid`
    }else if(operation==='attach'){
      if(!adult(member))throw Object.assign(new Error('Only an adult can change the meal link.'),{status:403})
      await validateMeal(tx,member,mealPlanId)
      await tx`update public.groceries set meal_plan_id=${mealPlanId||null}::uuid,updated_at=now() where id=${id}::uuid`
    }else if(operation==='edit'){
      if(!adult(member))throw Object.assign(new Error('Only an adult can edit shared groceries.'),{status:403})
      const item=String(body.item||'').trim().slice(0,240)
      if(!item)throw Object.assign(new Error('A grocery item needs a name.'),{status:400})
      const duplicates=await tx<any[]>`select id from public.groceries where household_id=${member.household_id}::uuid and status='open' and lower(btrim(item))=lower(btrim(${item})) and id<>${id}::uuid limit 1`
      if(grocery.status==='open'&&duplicates.length)throw Object.assign(new Error('That item is already on the list. Keep both meal links for review.'),{status:409})
      await tx`update public.groceries set item=${item},updated_at=now() where id=${id}::uuid`
    }else{
      if(!adult(member)&&grocery.owner_member_id&&grocery.owner_member_id!==member.id)throw Object.assign(new Error('That grocery is assigned to someone else.'),{status:403})
      if(operation==='reopen'){
        const duplicates=await tx<any[]>`select id from public.groceries where household_id=${member.household_id}::uuid and status='open' and lower(btrim(item))=lower(btrim(${grocery.item})) and id<>${id}::uuid limit 1 for update`
        if(duplicates[0])resultId=duplicates[0].id
        else await tx`update public.groceries set status='open',completed_by_member_id=null,updated_at=now() where id=${id}::uuid`
      }else{
        await tx`update public.groceries set status='completed',completed_by_member_id=${member.id}::uuid,updated_at=now() where id=${id}::uuid`
      }
    }
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,${`grocery_${operation}`},'grocery',${resultId}::uuid,${resultId===id?`${grocery.item} grocery ${operation} saved.`:`${grocery.item} was already open, so the existing grocery was kept.`})`
    const updatedRows=await tx<any[]>`select id,item,status,added_by_member_id,completed_by_member_id,owner_member_id,meal_plan_id,origin,updated_at,created_at from public.groceries where id=${resultId}::uuid and household_id=${member.household_id}::uuid`
    return {ok:true,id:resultId,operation,merged:resultId!==id,grocery:updatedRows[0]}
  })
}
async function saveMemberSetup(member:any,body:any){
  if(!adult(member))throw Object.assign(new Error('Only an adult can add or edit another family member.'),{status:403})
  const requestedId=String(body.member_id||'')
  const displayName=String(body.display_name||'').trim().slice(0,100)
  const role=String(body.role||'child').trim().toLowerCase()
  const pin=String(body.pin||'').trim()
  const activities=cleanList(body.activities)
  const dietaryPreferences=cleanList(body.dietary_preferences)
  const medications=cleanList(body.medications)
  const goals=cleanList(body.goals)
  const schoolName=String(body.school_name||'').trim().slice(0,180)
  const gradeLabel=String(body.grade_label||'').trim().slice(0,80)
  if(!displayName)throw Object.assign(new Error('Add the family member’s name.'),{status:400})
  if(!['adult_admin','adult','teen','child'].includes(role))throw Object.assign(new Error('Choose a valid family role.'),{status:400})
  if(requestedId&&!UUID.test(requestedId))throw Object.assign(new Error('Family member not found.'),{status:400})
  if(!requestedId&&!/^\d{4,12}$/.test(pin))throw Object.assign(new Error('New family members need a 4–12 digit invitation code.'),{status:400})
  if(pin&&!/^\d{4,12}$/.test(pin))throw Object.assign(new Error('Invitation codes must contain 4–12 digits.'),{status:400})
  return sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    let target:any
    if(requestedId){
      const rows=await tx<any[]>`select id,slug from public.household_members where id=${requestedId}::uuid and household_id=${member.household_id}::uuid for update`
      target=rows[0]
      if(!target)throw Object.assign(new Error('Family member not found.'),{status:404})
      if(pin){
        await tx`update public.household_members set display_name=${displayName},role=${role},pin_hash=extensions.crypt(${pin},extensions.gen_salt('bf')),pin_setup_completed_at=null where id=${target.id}::uuid`
        await tx`update public.member_sessions set revoked_at=now(),last_seen_at=now() where member_id=${target.id}::uuid and revoked_at is null`
      }
      else await tx`update public.household_members set display_name=${displayName},role=${role} where id=${target.id}::uuid`
    }else{
      const base=displayName.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,60)||'member'
      const siblings=await tx<any[]>`select slug from public.household_members where household_id=${member.household_id}::uuid and (slug=${base} or slug like ${`${base}-%`})`
      const used=new Set(siblings.map((item:any)=>item.slug))
      let slug=base
      let suffix=2
      while(used.has(slug)){slug=`${base}-${suffix++}`}
      const rows=await tx<any[]>`insert into public.household_members(household_id,slug,display_name,role,pin_hash,pin_setup_completed_at) values(${member.household_id}::uuid,${slug},${displayName},${role},extensions.crypt(${pin},extensions.gen_salt('bf')),null) returning id,slug`
      target=rows[0]
    }
    const profiles=await tx<any[]>`insert into private.member_setup_profiles(member_id,household_id,activities,school_name,grade_label,dietary_preferences,medications,goals,updated_by_member_id,updated_at) values(${target.id}::uuid,${member.household_id}::uuid,${activities}::text[],${schoolName},${gradeLabel},${dietaryPreferences}::text[],${medications}::text[],${goals}::text[],${member.id}::uuid,now()) on conflict(member_id) do update set activities=excluded.activities,school_name=excluded.school_name,grade_label=excluded.grade_label,dietary_preferences=excluded.dietary_preferences,medications=excluded.medications,goals=excluded.goals,updated_by_member_id=excluded.updated_by_member_id,updated_at=now() returning member_id,activities,school_name,grade_label,dietary_preferences,medications,goals,updated_at`
    await tx`update public.family_meal_needs set active=false,updated_at=now() where household_id=${member.household_id}::uuid and member_id=${target.id}::uuid and need_type='preference' and details='Family setup'`
    for(const preference of dietaryPreferences){
      await tx`insert into public.family_meal_needs(household_id,member_id,need_type,label,details,active,created_by_member_id) values(${member.household_id}::uuid,${target.id}::uuid,'preference',${preference},'Family setup',true,${member.id}::uuid) on conflict(household_id,member_id,lower(label)) do update set active=true,details='Family setup',updated_at=now()`
    }
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'member_setup_saved','member',${target.id}::uuid,${`${displayName} family setup saved.`})`
    return {ok:true,member_id:target.id,slug:target.slug,profile:profiles[0]}
  })
}
async function saveMemberPhoto(member:any,body:any){
  const targetId=String(body.member_id||'')
  if(!UUID.test(targetId))throw Object.assign(new Error('Family member not found.'),{status:400})
  const targets=await sql<any[]>`select id,display_name from public.household_members where id=${targetId}::uuid and household_id=${member.household_id}::uuid limit 1`
  const target=targets[0]
  if(!target)throw Object.assign(new Error('Family member not found.'),{status:404})
  if(target.id!==member.id&&!adult(member))throw Object.assign(new Error('You can only change your own profile photo.'),{status:403})
  const bytes=profilePhotoBytes(body.image_data_url)
  const path=`${member.household_id}/${target.id}/profile.jpg`
  await uploadProfilePhoto(path,bytes)
  await sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    await tx`insert into private.member_setup_profiles(member_id,household_id,updated_by_member_id,avatar_path,avatar_updated_at,updated_at) values(${target.id}::uuid,${member.household_id}::uuid,${member.id}::uuid,${path},now(),now()) on conflict(member_id) do update set avatar_path=excluded.avatar_path,avatar_updated_at=excluded.avatar_updated_at,updated_by_member_id=excluded.updated_by_member_id,updated_at=now()`
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'member_photo_updated','member',${target.id}::uuid,${`${target.display_name} profile photo updated.`})`
  })
  return {ok:true,member_id:target.id,avatar_url:await signedProfilePhoto(path)}
}
async function removeMemberPhoto(member:any,body:any){
  const targetId=String(body.member_id||'')
  if(!UUID.test(targetId))throw Object.assign(new Error('Family member not found.'),{status:400})
  const targets=await sql<any[]>`select m.id,m.display_name,p.avatar_path from public.household_members m left join private.member_setup_profiles p on p.member_id=m.id where m.id=${targetId}::uuid and m.household_id=${member.household_id}::uuid limit 1`
  const target=targets[0]
  if(!target)throw Object.assign(new Error('Family member not found.'),{status:404})
  if(target.id!==member.id&&!adult(member))throw Object.assign(new Error('You can only change your own profile photo.'),{status:403})
  if(target.avatar_path)await deleteProfilePhoto(String(target.avatar_path))
  await sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    await tx`update private.member_setup_profiles set avatar_path=null,avatar_updated_at=null,updated_by_member_id=${member.id}::uuid,updated_at=now() where member_id=${target.id}::uuid and household_id=${member.household_id}::uuid`
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'member_photo_removed','member',${target.id}::uuid,${`${target.display_name} profile photo removed.`})`
  })
  return {ok:true,member_id:target.id,avatar_url:null}
}
async function deleteAccount(member:any,body:any){
  if(String(body.confirmation||'')!=='DELETE MY ACCOUNT')throw Object.assign(new Error('Type DELETE MY ACCOUNT to confirm account deletion.'),{status:400})
  return sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    const members=await tx<any[]>`select id,role from public.household_members where household_id=${member.household_id}::uuid and id<>${member.id}::uuid for update`
    const nextAdult=members.find((candidate:any)=>candidate.role==='adult_admin'||candidate.role==='adult')
    const deletingHousehold=member.role==='adult_admin'&&!nextAdult
    const sources=await tx`delete from private.planning_source_connections where household_id=${member.household_id}::uuid and (${deletingHousehold}::boolean or member_id=${member.id}::uuid) returning vault_secret_id`
    for(const source of sources)await tx`delete from vault.secrets where id=${source.vault_secret_id}::uuid`
    await tx`delete from private.planning_source_oauth where household_id=${member.household_id}::uuid and (${deletingHousehold}::boolean or member_id=${member.id}::uuid)`
    if(member.role==='adult_admin'&&!nextAdult){
      await tx`delete from public.households where id=${member.household_id}::uuid`
      return {ok:true,household_deleted:true}
    }
    if(member.role==='adult_admin'&&nextAdult){
      await tx`update public.household_members set role='adult_admin' where id=${nextAdult.id}::uuid`
    }
    await tx`update private.family_routines set transport_owner_member_id=null,updated_at=now() where transport_owner_member_id=${member.id}::uuid`
    await tx`update private.future_watch_items set owner_member_id=null,updated_at=now() where owner_member_id=${member.id}::uuid`
    await tx`delete from public.tasks where household_id=${member.household_id}::uuid and visibility='private' and (owner_member_id=${member.id}::uuid or creator_member_id=${member.id}::uuid)`
    await tx`delete from public.events where household_id=${member.household_id}::uuid and visibility='private' and (owner_member_id=${member.id}::uuid or person_slug=${member.slug})`
    await tx`delete from private.family_rotations where ${member.id}::uuid=any(participant_member_ids) and cardinality(participant_member_ids)<=2`
    await tx`update private.family_rotations set participant_member_ids=array_remove(participant_member_ids,${member.id}::uuid),updated_at=now() where ${member.id}::uuid=any(participant_member_ids)`
    await tx`delete from public.calendar_connections where connected_by_member_id=${member.id}::uuid`
    await tx`delete from public.household_members where id=${member.id}::uuid and household_id=${member.household_id}::uuid`
    return {ok:true,household_deleted:false}
  })
}
async function createPersonalTask(member:any,body:any){
  const title=String(body.title||'').trim().slice(0,240)
  const dueDate=String(body.due_date||'').trim()
  const priority=String(body.priority||'P2').trim().toUpperCase()
  if(!title)throw Object.assign(new Error('Add a to-do first.'),{status:400})
  if(dueDate&&!/^\d{4}-\d{2}-\d{2}$/.test(dueDate))throw Object.assign(new Error('Choose a valid due date.'),{status:400})
  if(!['P0','P1','P2','P3'].includes(priority))throw Object.assign(new Error('Choose a valid priority.'),{status:400})
  return sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    const rows=await tx<any[]>`insert into public.tasks(household_id,title,owner_member_id,creator_member_id,visibility,status,due_at,source,area,project,priority,classification,tags,next_action) values(${member.household_id}::uuid,${title},${member.id}::uuid,${member.id}::uuid,'private','open',(nullif(${dueDate},'')::date+time '17:00') at time zone 'America/Los_Angeles','pepper','Personal','My to-do',${priority},'To-do',array['personal']::text[],${title}) returning id,title,owner_member_id,creator_member_id,visibility,status,due_at,source,area,project,priority,classification,tags,next_action,created_at,updated_at`
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'personal_task_created','task',${rows[0].id}::uuid,${`${title} added to ${member.display_name}’s to-do list.`})`
    return {ok:true,task:rows[0]}
  })
}
async function generateMealPlan(member:any,body:any){
  if(!adult(member))throw Object.assign(new Error('Only an adult can generate the family meal plan.'),{status:403})
  const startDate=String(body.start_date||'').trim()
  if(!/^\d{4}-\d{2}-\d{2}$/.test(startDate))throw Object.assign(new Error('Choose a valid week.'),{status:400})
  const refresh=body.refresh===true
  const instruction=String(body.instruction||'').trim().slice(0,1000)
  const [needs,currentMeals]=await Promise.all([
    sql<any[]>`select label,details from public.family_meal_needs where household_id=${member.household_id}::uuid and active=true order by created_at`,
    sql<any[]>`select meal_name from public.meal_plan where household_id=${member.household_id}::uuid and meal_date>=${startDate}::date and meal_date<${startDate}::date+7 order by meal_date`,
  ])
  const recipes=chooseMealWeek(needs,currentMeals.map((meal:any)=>meal.meal_name),instruction)
  return sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    const generated:any[]=[]
    for(let index=0;index<7;index+=1){
      const date=new Date(`${startDate}T12:00:00Z`)
      date.setUTCDate(date.getUTCDate()+index)
      const mealDate=date.toISOString().slice(0,10)
      const recipe=recipes[index]
      const meals=await tx<any[]>`insert into public.meal_plan(household_id,meal_date,meal_name,owner_member_id,shopping_owner_member_id,updated_at) values(${member.household_id}::uuid,${mealDate}::date,${recipe.name},null,null,now()) on conflict(household_id,meal_date) do update set meal_name=case when ${refresh} then excluded.meal_name when public.meal_plan.meal_name='' then excluded.meal_name else public.meal_plan.meal_name end,updated_at=now() returning id,meal_date::text,meal_name,owner_member_id,shopping_owner_member_id`
      const meal=meals[0]
      generated.push(meal)
    }
    const plannedRecipes=generated.map((meal:any,index:number)=>meal.meal_name===recipes[index].name?recipes[index]:{name:meal.meal_name,flags:[],groceries:[]})
    const groceryPlan=uniqueGroceriesForWeek(plannedRecipes)
    const mealIds=generated.map((meal:any)=>meal.id)
    const desiredItems=groceryPlan.map((grocery)=>grocery.normalizedItem)
    if(refresh&&desiredItems.length){
      await tx`delete from public.groceries where household_id=${member.household_id}::uuid and status='open' and origin='meal_plan' and meal_plan_id=any(${mealIds}::uuid[]) and lower(btrim(item))<>all(${desiredItems}::text[])`
    }
    for(const grocery of groceryPlan){
      const meal=generated[grocery.mealIndex]
      await tx`insert into public.groceries(household_id,item,status,added_by_member_id,owner_member_id,meal_plan_id,origin) values(${member.household_id}::uuid,${grocery.item},'open',${member.id}::uuid,null,${meal.id}::uuid,'meal_plan') on conflict(household_id,(lower(btrim(item)))) where status='open' do update set meal_plan_id=case when groceries.origin='meal_plan' then excluded.meal_plan_id else groceries.meal_plan_id end,updated_at=now()`
    }
    const eventType=refresh?'meal_week_refreshed':'meal_week_generated'
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,summary) values(${member.household_id}::uuid,${member.id}::uuid,${eventType},'meal_plan',${`Seven-day meal plan ${refresh?'refreshed':'generated'} from ${needs.length} active family meal need${needs.length===1?'':'s'} with ${groceryPlan.length} unique groceries.`})`
    return {ok:true,meals:generated,needs_considered:needs.length,grocery_count:groceryPlan.length,refreshed:refresh}
  })
}
async function createChore(member:any,body:any){
  return sql.begin(tx=>insertChore(tx,member,body))
}
async function createChoreBatch(member:any,body:any){
  if(!adult(member))throw Object.assign(new Error('A parent assigns routines.'),{status:403})
  const items=body.items
  if(!Array.isArray(items)||!items.length||items.length>30||
      items.some(row=>typeof row?.request_id!=='string'||!UUID.test(row.request_id)||!row.owner_member_id||!row.due_date||typeof row.title!=='string'||!row.title.trim()||row.title.length>240)||
      new Set(items.map(row=>row.request_id)).size!==items.length)
    throw Object.assign(new Error('Check the routine dates and assignments.'),{status:400})
  return sql.begin(async tx=>{
    const ids=[]
    for(const item of items){
      const {chore}=await insertChore(tx,member,{...item,recurrence:'none'})
      ids.push(chore.id)
    }
    return {ok:true,ids}
  })
}
async function insertChore(tx:postgres.TransactionSql,member:any,body:any){
  const requestId=String(body.request_id||'')
  if(requestId&&!UUID.test(requestId))throw Object.assign(new Error('Reopen Add a chore.'),{status:400})
  const title=String(body.title||'').trim().slice(0,240)
  const requestedOwner=body.owner_member_id==null?'':String(body.owner_member_id)
  const ownerId=adult(member)?requestedOwner:member.id
  const dueDate=String(body.due_date||'').trim()
  const recurrence=String(body.recurrence||'none').trim().toLowerCase()
  if(!title)throw Object.assign(new Error('A chore needs a name.'),{status:400})
  if(ownerId&&!UUID.test(ownerId))throw Object.assign(new Error('Choose someone in this household.'),{status:400})
  if(dueDate&&!/^\d{4}-\d{2}-\d{2}$/.test(dueDate))throw Object.assign(new Error('Choose a valid due date.'),{status:400})
  if(!['none','daily','weekly','monthly'].includes(recurrence))throw Object.assign(new Error('Choose a valid repeat schedule.'),{status:400})
  if(recurrence!=='none'&&!dueDate)throw Object.assign(new Error('Choose the first date for this repeating chore.'),{status:400})
  await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
  const key=requestId?'chore:'+member.id+':'+requestId:null
  if(key){
    await tx`select pg_advisory_xact_lock(hashtextextended(${key},0))`
    const [existing]=await tx`select t.id,t.title,t.owner_member_id,t.creator_member_id,t.visibility,t.status,
      t.due_at,t.source,t.updated_at,t.created_at,t.area,t.project,t.priority,t.classification,t.tags,
      t.notes,t.waiting_on,t.recurrence,t.completed_at,t.next_action,t.deleted_at,
      (t.due_at at time zone ${TZ})::date::text as due_date
      from public.audit_log a join public.tasks t on t.id::text=a.entity_id and t.household_id=a.household_id
      where a.household_id=${member.household_id} and a.actor_member_id=${member.id} and a.event_type='task_created'
        and a.entity_type='task' and a.dedupe_key=${key} limit 1`
    if(existing){
      if(existing.visibility!=='household'||existing.deleted_at||existing.status!=='open'||
        existing.title!==title||(existing.owner_member_id||'')!==ownerId||(existing.due_date||'')!==dueDate||
        existing.recurrence!==recurrence)throw Object.assign(new Error('This chore was already added. Refresh to see it.'),{status:409})
      return {ok:true,chore:existing}
    }
  }
  if(ownerId){
    const owners=await tx<any[]>`select id from public.household_members where id=${ownerId}::uuid and household_id=${member.household_id}::uuid and active=true and removed_at is null limit 1`
    if(!owners[0])throw Object.assign(new Error('Choose someone in this household.'),{status:400})
  }
  const rows=await tx<any[]>`insert into public.tasks(household_id,title,owner_member_id,creator_member_id,visibility,status,due_at,source,area,project,classification,tags,recurrence,next_action) values(${member.household_id}::uuid,${title},${ownerId||null}::uuid,${member.id}::uuid,'household','open',(nullif(${dueDate},'')::date+time '17:00') at time zone 'America/Los_Angeles','pepper','Home','Family chores','Chore',array['home','chores']::text[],${recurrence},${title}) returning id,title,owner_member_id,creator_member_id,visibility,status,due_at,source,updated_at,created_at,area,project,classification,tags,recurrence,completed_at,next_action`
  const chore=rows[0]
  await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary,dedupe_key) values(${member.household_id}::uuid,${member.id}::uuid,'task_created','task',${chore.id}::uuid,${`${title} added to family chores.`},${key})`
  return {ok:true,chore}
}
async function resolveConflict(member:any,body:any){
  if(!adult(member))throw Object.assign(new Error('Only an adult can resolve a family schedule conflict.'),{status:403})
  const consequenceId=String(body.consequence_id||'')
  const keepEventId=String(body.keep_event_id||'')
  const rejectEventId=String(body.reject_event_id||'')
  if(!UUID.test(consequenceId)||!UUID.test(keepEventId)||!UUID.test(rejectEventId)||keepEventId===rejectEventId)throw Object.assign(new Error('Choose which event the family is keeping.'),{status:400})
  const result=await sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    const findings=await tx<any[]>`select id,consequence_type,event_id,related_event_id,status from public.consequences where id=${consequenceId}::uuid and household_id=${member.household_id}::uuid for update`
    const finding=findings[0]
    if(!finding||!['person_conflict','driver_conflict'].includes(finding.consequence_type))throw Object.assign(new Error('That conflict is no longer available.'),{status:404})
    const expected=new Set([finding.event_id,finding.related_event_id].filter(Boolean))
    if(expected.size!==2||!expected.has(keepEventId)||!expected.has(rejectEventId))throw Object.assign(new Error('Those events do not match this conflict.'),{status:409})
    const events=await tx<any[]>`select id,title,visibility,owner_member_id,starts_at,external_organizer_email,external_organizer_name from public.events where household_id=${member.household_id}::uuid and id in (${keepEventId}::uuid,${rejectEventId}::uuid) for update`
    const kept=events.find((item:any)=>item.id===keepEventId)
    const rejected=events.find((item:any)=>item.id===rejectEventId)
    if(!kept||!rejected)throw Object.assign(new Error('One of those events is no longer available.'),{status:404})
    if(rejected.visibility==='private'&&rejected.owner_member_id!==member.id)throw Object.assign(new Error('That private event can only be changed by its owner.'),{status:403})
    await tx`update public.events set status='canceled',canonical_status_override='canceled',updated_at=now() where id=${rejectEventId}::uuid and household_id=${member.household_id}::uuid`
    await tx`update public.consequences set status='resolved',resolved_at=now(),last_seen_at=now() where id=${consequenceId}::uuid and household_id=${member.household_id}::uuid`
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'conflict_resolved','consequence',${consequenceId}::uuid,${`${kept.title} kept; ${rejected.title} canceled.`})`
    await tx`select public.recompute_household_consequences(${member.household_id}::uuid)`
    return {kept,rejected}
  })
  return {ok:true,...result}
}
async function saveTrustedDriver(member:any,body:any){
  if(!adult(member))throw Object.assign(new Error('Only an adult can manage trusted drivers.'),{status:403})
  const driverId=body.trusted_driver_id==null?'':String(body.trusted_driver_id)
  const displayName=String(body.display_name||'').trim().slice(0,100)
  const relationship=String(body.relationship||'').trim().slice(0,100)
  if(driverId&&!UUID.test(driverId))throw Object.assign(new Error('Invalid trusted driver.'),{status:400})
  if(!displayName)throw Object.assign(new Error('Give this trusted driver a name.'),{status:400})
  return sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    const duplicates=await tx<any[]>`select id from public.trusted_drivers where household_id=${member.household_id}::uuid and active=true and lower(btrim(display_name))=lower(btrim(${displayName})) and id is distinct from nullif(${driverId},'')::uuid limit 1`
    if(duplicates[0])throw Object.assign(new Error('That trusted driver is already listed.'),{status:409})
    let rows:any[]
    if(driverId){
      rows=await tx<any[]>`update public.trusted_drivers set display_name=${displayName},relationship=nullif(${relationship},''),active=true,updated_at=now() where id=${driverId}::uuid and household_id=${member.household_id}::uuid returning id,display_name,relationship,active,created_at,updated_at`
      if(!rows[0])throw Object.assign(new Error('Trusted driver not found.'),{status:404})
    }else{
      rows=await tx<any[]>`insert into public.trusted_drivers(household_id,display_name,relationship,created_by_member_id) values(${member.household_id}::uuid,${displayName},nullif(${relationship},''),${member.id}::uuid) returning id,display_name,relationship,active,created_at,updated_at`
    }
    const driver=rows[0]
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'trusted_driver_saved','trusted_driver',${driver.id},${`${driver.display_name} is available for family ride assignments.`})`
    return {ok:true,trusted_driver:driver}
  })
}
async function removeTrustedDriver(member:any,body:any){
  if(!adult(member))throw Object.assign(new Error('Only an adult can manage trusted drivers.'),{status:403})
  const driverId=String(body.trusted_driver_id||'')
  if(!UUID.test(driverId))throw Object.assign(new Error('Invalid trusted driver.'),{status:400})
  return sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    const rows=await tx<any[]>`select id,display_name from public.trusted_drivers where id=${driverId}::uuid and household_id=${member.household_id}::uuid and active=true for update`
    const driver=rows[0]
    if(!driver)throw Object.assign(new Error('Trusted driver not found.'),{status:404})
    const assignments=await tx<any[]>`select id,title from public.events where household_id=${member.household_id}::uuid and trusted_driver_id=${driverId}::uuid and deleted_at is null and status in ('tentative','confirmed') and starts_at>=now()-interval '2 hours' order by starts_at limit 1`
    if(assignments[0])throw Object.assign(new Error(`Reassign ${assignments[0].title} before removing ${driver.display_name}.`),{status:409})
    await tx`update public.trusted_drivers set active=false,updated_at=now() where id=${driverId}::uuid and household_id=${member.household_id}::uuid`
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'trusted_driver_removed','trusted_driver',${driverId},${`${driver.display_name} was removed from new ride assignments.`})`
    return {ok:true,id:driverId}
  })
}
const DAILY_PLAN_TASK_ACTIONS=new Set<DailyPlanTaskAction>([
  'pin','not_today','snooze_tomorrow','snooze_next_week','choose_date',
  'return_to_list','lower_priority','waiting_on','complete',
])
async function updateDailyPlanTask(member:any,body:any){
  const taskId=String(body.task_id||'')
  const operation=String(body.operation||'') as DailyPlanTaskAction
  const selectedDate=body.selected_date==null?'':String(body.selected_date)
  const followUpDate=body.follow_up_date==null?'':String(body.follow_up_date)
  if(!UUID.test(taskId)||!DAILY_PLAN_TASK_ACTIONS.has(operation))throw Object.assign(new Error('Choose a valid daily task action.'),{status:400})
  if(selectedDate&&!/^\d{4}-\d{2}-\d{2}$/.test(selectedDate))throw Object.assign(new Error('Choose a valid snooze date.'),{status:400})
  if(followUpDate&&!/^\d{4}-\d{2}-\d{2}$/.test(followUpDate))throw Object.assign(new Error('Choose a valid follow-up date.'),{status:400})
  const today=dateLA()
  if(operation==='choose_date'&&selectedDate<=today)throw Object.assign(new Error('Choose a future date.'),{status:400})
  return sql.begin(async(tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    const rows=await tx<any[]>`select id,title,owner_member_id,creator_member_id,visibility,status,due_at,importance,urgency,deadline_type,due_date_confidence,waiting_on,waiting_follow_up_at,blocked,snoozed_until,dismissed_for_date::text,manually_pinned,daily_plan_state,priority_score,priority_reason,completed_at from public.tasks where id=${taskId}::uuid and household_id=${member.household_id}::uuid and deleted_at is null for update`
    const task=rows[0]
    if(!task)throw Object.assign(new Error('Task not found.'),{status:404})
    if(task.visibility==='private'&&task.owner_member_id!==member.id&&task.creator_member_id!==member.id)throw Object.assign(new Error('That task is private.'),{status:403})
    if(!adult(member)&&task.owner_member_id!==member.id&&task.creator_member_id!==member.id)throw Object.assign(new Error('You cannot change that task.'),{status:403})
    let followUpAt:string|null=null
    if(followUpDate){
      followUpAt=String(dailyPlanActionPatch('choose_date',{today,now:new Date().toISOString(),timeZone:TZ,selectedDate:followUpDate}).snoozed_until||'')||null
    }
    const patch=dailyPlanActionPatch(operation,{
      today,
      now:new Date().toISOString(),
      timeZone:TZ,
      selectedDate,
      currentImportance:task.importance as TaskImportance,
      waitingOn:body.waiting_on,
      followUpAt,
    })
    const has=(key:string)=>Object.prototype.hasOwnProperty.call(patch,key)
    const nextImportance=has('importance')?patch.importance:task.importance
    const nextWaitingOn=has('waiting_on')?patch.waiting_on:task.waiting_on
    const nextWaitingFollowUpAt=has('waiting_follow_up_at')?patch.waiting_follow_up_at:task.waiting_follow_up_at
    const nextBlocked=has('blocked')?patch.blocked:task.blocked
    const nextSnoozedUntil=has('snoozed_until')?patch.snoozed_until:task.snoozed_until
    const nextDismissedForDate=has('dismissed_for_date')?patch.dismissed_for_date:task.dismissed_for_date
    const nextPinned=has('manually_pinned')?patch.manually_pinned:task.manually_pinned
    const nextPlanState=has('daily_plan_state')?patch.daily_plan_state:task.daily_plan_state
    const nextStatus=has('status')?patch.status:task.status
    const nextCompletedAt=has('completed_at')?patch.completed_at:task.completed_at
    const nextScore=operation==='pin'?Math.max(100,Number(task.priority_score||0)):operation==='lower_priority'?0:Number(task.priority_score||0)
    const nextReason=operation==='pin'?'User pinned':operation==='lower_priority'?'Priority lowered by user':String(task.priority_reason||'')
    const updated=await tx<any[]>`update public.tasks set importance=${nextImportance},waiting_on=${nextWaitingOn},waiting_follow_up_at=${nextWaitingFollowUpAt}::timestamptz,blocked=${nextBlocked},snoozed_until=${nextSnoozedUntil}::timestamptz,dismissed_for_date=${nextDismissedForDate}::date,manually_pinned=${nextPinned},daily_plan_state=${nextPlanState},status=${nextStatus},completed_at=${nextCompletedAt}::timestamptz,priority_score=${nextScore},priority_reason=${nextReason},updated_at=now() where id=${taskId}::uuid and household_id=${member.household_id}::uuid returning id,title,owner_member_id,creator_member_id,visibility,status,due_at,source,area,project,priority,classification,tags,notes,waiting_on,recurrence,completed_at,next_action,deleted_at,updated_at,importance,urgency,deadline_type,due_date_confidence,waiting_follow_up_at,blocked,snoozed_until,dismissed_for_date::text,manually_pinned,daily_plan_state,priority_score,priority_reason,estimated_minutes,priority_classification_confidence`
    if(operation==='complete'&&task.status!=='completed'&&updated[0]?.classification==='Chore')await recordCheckoff(tx,member,taskId)
    const labels:Record<DailyPlanTaskAction,string>={
      pin:'pinned for today',not_today:'removed from today',snooze_tomorrow:'snoozed until tomorrow',
      snooze_next_week:'snoozed until next week',choose_date:'snoozed to the chosen date',
      return_to_list:'returned to the task list',lower_priority:'moved to a lower priority',
      waiting_on:'marked as waiting',complete:'completed',
    }
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'day_plan_task_action','task',${taskId}::uuid,${`${task.title} ${labels[operation]}.`})`
    return {ok:true,operation,item:updated[0],replan_required:true}
  })
}

function safeAppointmentSyncError(error:unknown){
  return String(error instanceof Error?error.message:error||'Calendar synchronization failed.')
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi,'Bearer [redacted]')
    .slice(0,500)
}

async function syncPublishedAppointment(member:any,event:any,operation:string){
  const appointment=event?.appointment_type||String(event?.kind||'').toLowerCase()==='appointment'
  if(event?.visibility!=='household')return {status:'needs_review',retryable:false,operation,reason:'private_event_not_publishable'}
  const deliveries=await sql<any[]>`
    select capture_id from private.appointment_bridge_deliveries
    where event_id=${event.id}::uuid and household_id=${member.household_id}::uuid
    limit 1
  `
  const captureId=deliveries[0]?.capture_id||event.source_capture_id||''
  const useBridge=Boolean(appointment&&captureId&&event.dedupe_key)
  const endpoint=useBridge?APPOINTMENT_BRIDGE:CALENDAR
  const requestBody=useBridge
    ?{action:'appointment.sync',event_id:event.id,capture_id:captureId,dedupe_key:event.dedupe_key}
    :{action:'publish_event',event_id:event.id,capture_id:captureId}
  try{
    const response=await fetch(endpoint,{
      method:'POST',
      headers:{authorization:`Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,'content-type':'application/json'},
      body:JSON.stringify(requestBody),
      signal:AbortSignal.timeout(20000),
    })
    const text=await response.text()
    let data:any={}
    try{data=text?JSON.parse(text):{}}catch{data={}}
    if(!response.ok)throw new Error(data.error||'Appointment calendar synchronization failed.')
    return publicAppointmentSyncResult({useBridge,data,operation})
  }catch(error){
    const reason=safeAppointmentSyncError(error)
    await sql.begin(async(tx:any)=>{
      await tx`update public.events set sync_status='retry_required',last_sync_error=${reason},sync_retry_at=now()+interval '15 minutes',updated_at=now() where id=${event.id}::uuid and household_id=${member.household_id}::uuid`
      await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,'calendar_sync_retry_required','event',${event.id},${reason})`
    })
    return {status:'retry_required',retryable:true,operation,error:reason}
  }
}
async function updateFamilyItem(member:any,body:any){
  const itemType=String(body.item_type||'')
  const itemId=String(body.id||'')
  const operation=String(body.operation||'')
  const ownerId=body.owner_member_id==null?'':String(body.owner_member_id)
  const trustedDriverId=body.trusted_driver_id==null?'':String(body.trusted_driver_id)
  const expectedUpdatedAt=itemType==='task'&&body.expected_updated_at!=null?String(body.expected_updated_at):''
  const expectedRevision=itemType==='event'?parseExpectedEventRevision(body.expected_revision):null
  const mutationId=itemType==='event'?String(body.mutation_id||''):''
  if(!['task','event'].includes(itemType)||!UUID.test(itemId))throw Object.assign(new Error('Invalid family item.'),{status:400})
  if(!['assign','accept','edit','complete','cancel','delete','reopen','restore'].includes(operation))throw Object.assign(new Error('Invalid update.'),{status:400})
  if(operation==='accept'&&itemType!=='event')throw Object.assign(new Error('Only a ride can be accepted.'),{status:400})
  if(ownerId&&!UUID.test(ownerId))throw Object.assign(new Error('Invalid family member.'),{status:400})
  if(trustedDriverId&&!UUID.test(trustedDriverId))throw Object.assign(new Error('Invalid trusted driver.'),{status:400})
  if(ownerId&&trustedDriverId)throw Object.assign(new Error('Choose one driver for this ride.'),{status:400})
  if(itemType==='task'&&trustedDriverId)throw Object.assign(new Error('A trusted driver can only be assigned to a ride.'),{status:400})
  if(expectedUpdatedAt&&Number.isNaN(Date.parse(expectedUpdatedAt)))throw Object.assign(new Error('Invalid item version.'),{status:400})
  if(itemType==='event'&&!UUID.test(mutationId))throw Object.assign(new Error('A valid event mutation ID is required.'),{status:400})
  const result=await sql.begin(async (tx:any)=>{
    await tx`select set_config('pepper.actor_member_id',${member.id}::text,true)`
    if(itemType==='task'){
      const rows=await tx<any[]>`select id,title,owner_member_id,creator_member_id,visibility,status,classification from public.tasks where id=${itemId}::uuid and household_id=${member.household_id}::uuid and ((${operation}='restore' and deleted_at is not null) or (${operation}<>'restore' and deleted_at is null)) and updated_at=coalesce(nullif(${expectedUpdatedAt},'')::timestamptz,updated_at) for update`
      const item=rows[0]
      if(!item)throw Object.assign(new Error(expectedUpdatedAt?'That task changed somewhere else. Refresh before changing it again.':'Task not found.'),{status:expectedUpdatedAt?409:404})
      const privateAllowed=item.visibility!=='private'||item.owner_member_id===member.id||item.creator_member_id===member.id
      if(!privateAllowed)throw Object.assign(new Error('That task is private.'),{status:403})
      if(!adult(member)&&item.visibility==='household'&&item.classification==='Chore'&&
        (item.owner_member_id!==member.id||!['complete','reopen'].includes(operation))){
        throw Object.assign(new Error('Ask a parent to change the assignment.'),{status:403})
      }
      if(item.classification==='Chore'&&((operation==='complete'&&!['open','in_progress'].includes(item.status))||
         (operation==='reopen'&&item.status!=='completed'))){
        throw Object.assign(new Error('This chore has changed. Refresh to see its status.'),{status:409})
      }
      if(operation==='restore'){
        if(!adult(member)&&item.owner_member_id!==member.id&&item.creator_member_id!==member.id)throw Object.assign(new Error('You cannot restore that task.'),{status:403})
        await tx`update public.tasks set status='open',deleted_at=null,deleted_by_member_id=null,completed_at=null,updated_at=now() where id=${itemId}::uuid and household_id=${member.household_id}::uuid`
      }else if(operation==='assign'){
        if(item.visibility==='private')throw Object.assign(new Error('Private tasks cannot be reassigned.'),{status:403})
        if(!adult(member))throw Object.assign(new Error('Only an adult can assign a family task.'),{status:403})
        if(ownerId){
          const owners=await tx<any[]>`select id from public.household_members where id=${ownerId}::uuid and household_id=${member.household_id}::uuid limit 1`
          if(!owners[0])throw Object.assign(new Error('Choose someone in this household.'),{status:400})
          await tx`update public.tasks set owner_member_id=${ownerId}::uuid,updated_at=now() where id=${itemId}::uuid and household_id=${member.household_id}::uuid`
        }else{
          await tx`update public.tasks set owner_member_id=null,updated_at=now() where id=${itemId}::uuid and household_id=${member.household_id}::uuid`
        }
      }else if(operation==='edit'){
        if(!adult(member)&&item.owner_member_id!==member.id&&item.creator_member_id!==member.id)throw Object.assign(new Error('You cannot edit that task.'),{status:403})
        const title=String(body.title||'').trim().slice(0,240)
        const status=String(body.status||'open')
        const dueDate=String(body.due_date||'').trim()
        const priority=String(body.priority||'').trim().toUpperCase()
        const notes=String(body.notes||'').trim().slice(0,8000)
        const waitingOn=String(body.waiting_on||'').trim().slice(0,1000)
        const nextAction=String(body.next_action||'').trim().slice(0,1000)
        if(!title)throw Object.assign(new Error('Give this task a title.'),{status:400})
        if(!['open','in_progress','on_hold'].includes(status))throw Object.assign(new Error('Choose Open, In progress, or On hold.'),{status:400})
        if(dueDate&&!/^\d{4}-\d{2}-\d{2}$/.test(dueDate))throw Object.assign(new Error('Choose a valid due date.'),{status:400})
        if(priority&&!['P0','P1','P2','P3'].includes(priority))throw Object.assign(new Error('Choose a valid priority.'),{status:400})
        await tx`update public.tasks set title=${title},status=${status},due_at=case when ${dueDate}='' then null else (${dueDate}::date + time '17:00') at time zone ${TZ} end,priority=nullif(${priority},''),notes=nullif(${notes},''),waiting_on=nullif(${waitingOn},''),next_action=nullif(${nextAction},''),completed_at=null,updated_at=now() where id=${itemId}::uuid and household_id=${member.household_id}::uuid`
      }else if(operation==='delete'){
        if(!adult(member)&&item.owner_member_id!==member.id&&item.creator_member_id!==member.id)throw Object.assign(new Error('You cannot delete that task.'),{status:403})
        await tx`update public.tasks set status='canceled',deleted_at=now(),deleted_by_member_id=${member.id}::uuid,completed_at=null,updated_at=now() where id=${itemId}::uuid and household_id=${member.household_id}::uuid`
      }else{
        if(!adult(member)&&item.owner_member_id!==member.id&&item.creator_member_id!==member.id)throw Object.assign(new Error('You cannot change that task.'),{status:403})
        const status=operation==='complete'?'completed':operation==='cancel'?'canceled':'open'
        await tx`update public.tasks set status=${status},completed_at=case when ${operation}='complete' then now() else null end,updated_at=now() where id=${itemId}::uuid and household_id=${member.household_id}::uuid`
      }
      const summary=operation==='assign'?`${item.title} was assigned.`:operation==='edit'?`${item.title} details were updated.`:operation==='delete'?`${item.title} was deleted from Pepper.`:`${item.title} was ${operation==='reopen'?'reopened':operation==='restore'?'restored':operation+'ed'}.`
      const auditType=operation==='edit'?'task_edit':operation==='delete'?'task_delete':`task_${operation}`
      if(operation==='complete'&&item.status!=='completed'&&item.classification==='Chore')await recordCheckoff(tx,member,itemId)
      await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,${auditType},'task',${itemId}::uuid,${summary})`
    const updatedRows=await tx<any[]>`select id,title,owner_member_id,creator_member_id,visibility,status,due_at,source,(to_jsonb(tasks)->>'source_url') as source_url,(to_jsonb(tasks)->>'source_capture_id') as source_capture_id,area,project,priority,classification,tags,notes,waiting_on,recurrence,completed_at,next_action,deleted_at,updated_at::text as updated_at,importance,urgency,deadline_type,due_date_confidence,waiting_follow_up_at,blocked,snoozed_until,dismissed_for_date::text,manually_pinned,daily_plan_state,priority_score,priority_reason,estimated_minutes,priority_classification_confidence from public.tasks where id=${itemId}::uuid and household_id=${member.household_id}::uuid`
      return {ok:true,item_type:itemType,id:itemId,operation,item:updatedRows[0]}
    }
    const rows=await tx<any[]>`select id,household_id,title,owner_member_id,visibility,status,transport_owner_member_id,trusted_driver_id,revision,kind,transport_status from public.events where id=${itemId}::uuid and household_id=${member.household_id}::uuid and ((${operation}='restore' and deleted_at is not null) or (${operation}<>'restore' and deleted_at is null)) for update`
    const item=rows[0]
    if(!item)throw Object.assign(new Error('Event not found.'),{status:404})
    if(item.visibility==='private'&&item.owner_member_id!==member.id)throw Object.assign(new Error('That event is private.'),{status:403})
    if(!adult(member))throw Object.assign(new Error('Only an adult can change a family event.'),{status:403})
    if(operation==='accept'&&(item.transport_owner_member_id!==member.id||['canceled','completed'].includes(item.status)))throw Object.assign(new Error('Only the assigned driver can accept an active ride.'),{status:403})
    if(operation==='assign'&&ownerId){
      const drivers=await tx<any[]>`select id from public.household_members where id=${ownerId}::uuid and household_id=${member.household_id}::uuid and role in ('adult_admin','adult') and active=true and removed_at is null limit 1`
      if(!drivers[0])throw Object.assign(new Error('Choose an active adult driver in this household.'),{status:400})
    }
    if(operation==='assign'&&trustedDriverId){
      const drivers=await tx<any[]>`select id from public.trusted_drivers where id=${trustedDriverId}::uuid and household_id=${member.household_id}::uuid and active=true limit 1`
      if(!drivers[0])throw Object.assign(new Error('Choose an active trusted driver for this household.'),{status:400})
    }
    const title=String(body.title||'').trim().slice(0,240)
    const startsLocal=String(body.starts_local||'').trim()
    const endsLocal=String(body.ends_local||'').trim()
    const location=String(body.location||'').trim().slice(0,500)
    const notes=String(body.notes||'').trim().slice(0,8000)
    const hasClinician=body.clinician_name!==undefined
    const hasFacility=body.facility_name!==undefined
    const hasPreparation=body.preparation_instructions!==undefined
    const clinician=String(body.clinician_name||'').trim().slice(0,500)
    const facility=String(body.facility_name||'').trim().slice(0,500)
    const preparation=String(body.preparation_instructions||'').trim().slice(0,8000)
    if(operation==='edit'){
      const localPattern=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/
      if(!title)throw Object.assign(new Error('Give this appointment a title.'),{status:400})
      if(!localPattern.test(startsLocal)||endsLocal&&!localPattern.test(endsLocal))throw Object.assign(new Error('Choose a valid date and time.'),{status:400})
      if(endsLocal&&endsLocal<=startsLocal)throw Object.assign(new Error('The end time must be after the start time.'),{status:400})
    }
    const mutationAction=calendarMutationKind(operation)
    const actionKey=calendarMutationActionKey({
      eventId:itemId,
      action:mutationAction,
      actorMemberId:member.id,
      sessionId:member.session_id,
      requestId:mutationId,
    })
    const mutationEvidence={
      mutation_id:mutationId,
      expected_revision:expectedRevision,
      operation,
      title:body.title??null,
      starts_local:body.starts_local??null,
      ends_local:body.ends_local??null,
      location:body.location??null,
      notes:body.notes??null,
      clinician_name:body.clinician_name??null,
      facility_name:body.facility_name??null,
      preparation_instructions:body.preparation_instructions??null,
      owner_member_id:ownerId||null,
      trusted_driver_id:trustedDriverId||null,
    }
    const priorActions=await tx<any[]>`select id from private.calendar_event_mutation_requests where action_key=${actionKey} limit 1`
    const actionRows=await tx<any[]>`
      select private.pepper_record_calendar_event_mutation(
        ${member.household_id}::uuid,${itemId}::uuid,${member.id}::uuid,
        ${member.session_id}::uuid,${mutationAction},${actionKey},
        ${expectedRevision}::bigint,${expectedRevision}::bigint,${Number(expectedRevision)+1}::bigint,
        ${tx.json(mutationEvidence)}::jsonb
      ) as id
    `
    if(priorActions[0]){
      const replayRows=await tx<any[]>`select id,title,person_slug,starts_at,ends_at,location,status,visibility,owner_member_id,kind,transport_owner_member_id,trusted_driver_id,transport_status,source,(to_jsonb(events)->>'source_url') as source_url,(to_jsonb(events)->>'source_capture_id') as source_capture_id,notes,appointment_type,clinician_name,facility_name,preparation_instructions,original_source_text,source_timezone,dedupe_key,external_provider,external_event_id,external_calendar_id,sync_status,last_sync_error,sync_retry_at,sync_attempt_count,canonical_status_override,canonical_content_override,created_by_member_id,last_modified_by_member_id,last_calendar_action_id,revision,deleted_at,updated_at from public.events where id=${itemId}::uuid and household_id=${member.household_id}::uuid`
      if(!replayRows[0]||Number(replayRows[0].revision)<Number(expectedRevision)+1)throw Object.assign(new Error('That event changed somewhere else. Refresh before changing it again.'),{status:409})
      return {ok:true,item_type:itemType,id:itemId,operation,item:eventWithRevision(replayRows[0]),idempotent_replay:true}
    }
    if(operation==='accept'&&item.kind==='school_pickup'&&item.transport_status!=='assigned')throw Object.assign(new Error('This ride is no longer awaiting confirmation.'),{status:409})
    const updatedRows=await tx<any[]>`
      update public.events set
        title=case when ${operation}='edit' then ${title} else title end,
        starts_at=case when ${operation}='edit' then (nullif(${startsLocal},'')::timestamp at time zone ${TZ}) else starts_at end,
        ends_at=case when ${operation}='edit' then (nullif(${endsLocal},'')::timestamp at time zone ${TZ}) else ends_at end,
        location=case when ${operation}='edit' then nullif(${location},'') else location end,
        notes=case when ${operation}='edit' then nullif(${notes},'') else notes end,
        clinician_name=case when ${operation}='edit' and ${hasClinician} then nullif(${clinician},'') else clinician_name end,
        facility_name=case when ${operation}='edit' and ${hasFacility} then nullif(${facility},'') else facility_name end,
        preparation_instructions=case when ${operation}='edit' and ${hasPreparation} then nullif(${preparation},'') else preparation_instructions end,
        canonical_content_override=case when ${operation}='edit' then canonical_content_override||jsonb_build_object('title',${title}::text,'starts_at',((nullif(${startsLocal},'')::timestamp at time zone ${TZ}))::text,'ends_at',coalesce(((nullif(${endsLocal},'')::timestamp at time zone ${TZ}))::text,''),'location',${location}::text,'notes',${notes}::text) else canonical_content_override end,
        transport_owner_member_id=case when ${operation}='assign' then nullif(${ownerId},'')::uuid else transport_owner_member_id end,
        trusted_driver_id=case when ${operation}='assign' then nullif(${trustedDriverId},'')::uuid else trusted_driver_id end,
        transport_status=case when ${operation}='accept' then 'confirmed' when ${operation}='assign' then case when ${ownerId}<>'' or ${trustedDriverId}<>'' then 'assigned' else 'unassigned' end when ${operation}='complete' and (transport_owner_member_id is not null or trusted_driver_id is not null) then 'completed' else transport_status end,
        status=case when ${operation} in ('cancel','delete') then 'canceled' when ${operation}='complete' then 'completed' when ${operation} in ('reopen','restore') then 'confirmed' else status end,
        canonical_status_override=case when ${operation} in ('cancel','delete') then 'canceled' when ${operation}='complete' then 'completed' when ${operation} in ('reopen','restore') then null else canonical_status_override end,
        deleted_at=case when ${operation}='delete' then now() when ${operation}='restore' then null else deleted_at end,
        deleted_by_member_id=case when ${operation}='delete' then ${member.id}::uuid when ${operation}='restore' then null else deleted_by_member_id end,
        sync_status=case when ${operation} in ('edit','cancel','reopen','restore') and (appointment_type is not null or external_event_id is not null) then 'pending' else sync_status end,
        last_sync_error=case when ${operation} in ('edit','cancel','reopen','restore') then null else last_sync_error end,
        sync_retry_at=case when ${operation} in ('edit','cancel','reopen','restore') then null else sync_retry_at end,
        created_by_member_id=coalesce(created_by_member_id,${member.id}::uuid),
        last_modified_by_member_id=${member.id}::uuid,
        last_modified_session_id=${member.session_id}::uuid,
        last_calendar_action_id=${actionRows[0].id}::uuid,
        revision=revision+1,
        updated_at=now()
      where id=${itemId}::uuid
        and household_id=${member.household_id}::uuid
        and revision=${expectedRevision}::bigint
        and ((${operation}='restore' and deleted_at is not null) or (${operation}<>'restore' and deleted_at is null))
        and (visibility<>'private' or owner_member_id=${member.id}::uuid)
      returning id,title,person_slug,starts_at,ends_at,location,status,visibility,owner_member_id,kind,transport_owner_member_id,trusted_driver_id,transport_status,source,(to_jsonb(events)->>'source_url') as source_url,(to_jsonb(events)->>'source_capture_id') as source_capture_id,notes,appointment_type,clinician_name,facility_name,preparation_instructions,original_source_text,source_timezone,dedupe_key,external_provider,external_event_id,external_calendar_id,sync_status,last_sync_error,sync_retry_at,sync_attempt_count,canonical_status_override,canonical_content_override,created_by_member_id,last_modified_by_member_id,last_calendar_action_id,revision,deleted_at,updated_at
    `
    if(!updatedRows[0])throw Object.assign(new Error('That event changed somewhere else. Refresh before changing it again.'),{status:409})
    if(['complete','cancel','delete'].includes(operation)){
      await tx`
        update public.tasks task
        set status='canceled',daily_plan_state='returned',completed_at=null,updated_at=now()
        where task.household_id=${member.household_id}::uuid
          and task.source='pepper_medical_coordination'
          and task.status not in ('completed','canceled')
          and task.id in (
            select (change.value->>'record_id')::uuid
            from private.capture_plan_applications application
            join public.captures capture on capture.id=application.capture_id
            cross join lateral jsonb_array_elements(
              coalesce(application.result->'applied_changes','[]'::jsonb)
            ) change(value)
            where capture.household_id=${member.household_id}::uuid
              and change.value->>'entity_type'='task'
              and change.value->>'medical_event_id'=${itemId}
              and change.value->>'record_id' ~* '^[0-9a-f-]{36}$'
          )
      `
    }
    const summary=operation==='assign'?`${item.title} driver changed.`:operation==='edit'?`${item.title} appointment details were updated.`:operation==='delete'?`${item.title} was deleted from Pepper.`:`${item.title} was ${operation==='reopen'||operation==='restore'?'restored':operation+'ed'}.`
    const auditType=operation==='edit'?'event_edit':operation==='delete'?'event_delete':`event_${operation}`
    await tx`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,summary) values(${member.household_id}::uuid,${member.id}::uuid,${auditType},'event',${itemId}::uuid,${summary})`
    await tx`select public.recompute_household_consequences(${member.household_id}::uuid)`
    let transportConsequenceResolved:any=null
    if(operation==='assign'&&(ownerId||trustedDriverId)){
      const unresolved=await tx<any[]>`select id from public.consequences where household_id=${member.household_id}::uuid and event_id=${itemId}::uuid and consequence_type='missing_transport' and status='open' limit 1`
      if(unresolved[0])throw Object.assign(new Error('Pepper could not resolve the ride after assigning that driver.'),{status:409})
      transportConsequenceResolved=true
    }
    return {ok:true,item_type:itemType,id:itemId,operation,item:eventWithRevision(updatedRows[0]),transport_consequence_resolved:transportConsequenceResolved}
  })
  if(itemType!=='event'||result.idempotent_replay||!['edit','cancel','reopen','restore'].includes(operation))return result
  const calendarSync=await syncPublishedAppointment(member,result.item,operation)
  const currentRows=await sql<any[]>`select id,title,person_slug,starts_at,ends_at,location,status,visibility,owner_member_id,kind,transport_owner_member_id,trusted_driver_id,transport_status,source,(to_jsonb(events)->>'source_url') as source_url,(to_jsonb(events)->>'source_capture_id') as source_capture_id,notes,appointment_type,clinician_name,facility_name,preparation_instructions,original_source_text,source_timezone,dedupe_key,external_provider,external_event_id,external_calendar_id,sync_status,last_sync_error,sync_retry_at,sync_attempt_count,canonical_status_override,canonical_content_override,created_by_member_id,last_modified_by_member_id,last_calendar_action_id,revision,deleted_at,updated_at from public.events where id=${itemId}::uuid and household_id=${member.household_id}::uuid`
  return {...result,item:eventWithRevision(currentRows[0]||result.item),calendar_sync:calendarSync}
}
async function sectionState(member:any,section:string,headers:any,token:string){
  if(section==='chores')return {chores:await choreState(member)}
  if(section==='meals'){
    const mealPlan=await mealState(member)
    return {meals:mealPlan.meals,groceries:mealPlan.groceries,mealNeeds:mealPlan.mealNeeds}
  }
  if(section==='family'){
    const [memberProfiles,trustedDrivers]=await Promise.all([setupProfiles(member),trustedDriverState(member)])
    return {memberProfiles,trustedDrivers}
  }
  if(section==='connections'){
    const [calendarResult,integrations]=await Promise.all([
      proxy(CALENDAR,headers,{action:'status',session_token:token}),
      proxy(INTEGRATIONS,headers,{action:'status'}),
    ])
    const calendarStatus=calendarResult.ok
      ?calendarResult.data
      :{...await calendarState(member),configured:false,last_error:calendarResult.data?.error||'Calendar service is unavailable.'}
    return {
      calendarStatus,
      integrations:integrations.ok
        ?integrations.data
        :{gmail:{configured:false,connected:false},apple_health:{connected:false,latest:null}},
    }
  }
  throw Object.assign(new Error('Unknown Pepper section.'),{status:400})
}
async function memberDayPlan(member:any,_headers:any,includeDecisions=true){
  const today=dateLA()
  const [privateInputs,sourceStatus]=await Promise.all([sourceItems(sql,member),readSourceStatus(sql,member)])
  const [bounds,tasks,events,meals]=await Promise.all([
    sql<any[]>`select now() as now,(${today}::date::timestamp at time zone ${TZ}) as day_start,((${today}::date+1)::timestamp at time zone ${TZ}) as day_end`,
    sql<any[]>`
      select id,title,status,due_at,priority,area,project,classification,recurrence,tags,next_action,source,(to_jsonb(tasks)->>'source_url') as source_url,(to_jsonb(tasks)->>'source_capture_id') as source_capture_id,
        importance,urgency,deadline_type,due_date_confidence,waiting_on,waiting_follow_up_at,
        blocked,snoozed_until,dismissed_for_date::text,manually_pinned,daily_plan_state,
        priority_score,priority_reason,estimated_minutes
      from public.tasks
      where household_id=${member.household_id}::uuid
        and deleted_at is null
        and owner_member_id=${member.id}::uuid
        and status in ('open','in_progress','on_hold')
        and visibility in ('household','private')
      order by manually_pinned desc,priority_score desc,updated_at desc
      limit 500
    `,
    sql<any[]>`
      select id,title,starts_at,ends_at,all_day,location,person_slug,kind,appointment_type,transport_status,source,external_event_id,external_calendar_id,(to_jsonb(events)->>'source_url') as source_url,(to_jsonb(events)->>'source_capture_id') as source_capture_id
      from public.events
      where household_id=${member.household_id}::uuid
        and deleted_at is null
        and status not in ('canceled','completed')
        and lower(coalesce(kind,''))<>'meal'
        and coalesce(ends_at,starts_at+interval '30 minutes')>(${today}::date::timestamp at time zone ${TZ})
        and starts_at<((${today}::date+1)::timestamp at time zone ${TZ})
        and (
          owner_member_id=${member.id}::uuid
          or person_slug=${member.slug}
          or transport_owner_member_id=${member.id}::uuid
          or (${adult(member)}::boolean and visibility='household')
        )
        and (visibility='household' or owner_member_id=${member.id}::uuid or person_slug=${member.slug})
      order by starts_at
      limit 80
    `,
    sql<any[]>`
      select mp.id,mp.meal_name,
        coalesce(mp.eat_at,(mp.meal_date + time '18:30') at time zone ${TZ}) as eat_at,
        owner.display_name as owner_name
      from public.meal_plan mp
      left join public.household_members owner on owner.id=mp.owner_member_id
      where mp.household_id=${member.household_id}::uuid
        and mp.meal_date=${today}::date
      order by mp.updated_at desc
      limit 1
    `,
  ])
  const clock=bounds[0]||{now:new Date().toISOString(),day_start:new Date().toISOString(),day_end:new Date(Date.now()+86400000).toISOString()}
  const plan=buildDailyPlan({
    now:new Date(clock.now).toISOString(),
    dayStart:new Date(clock.day_start).toISOString(),
    dayEnd:new Date(clock.day_end).toISOString(),
    timeZone:TZ,
    tasks,
    events:[...events,...privateInputs.events.filter(e=>!events.some(owned=>owned.external_event_id===e.external_event_id&&owned.external_calendar_id===e.external_calendar_id))],
    meals,
    emails:privateInputs.emails,
  })
  const decisions=includeDecisions && plan.conflict_items.length ? await sql<WarningDecision[]>`
    select warning_key as key,fingerprint,decision,snoozed_until
    from private.day_plan_warning_decisions
    where household_id=${member.household_id}::uuid and member_id=${member.id}::uuid
  ` : []
  const byKey=new Map(decisions.map(decision=>[decision.key,decision]))
  const hiddenConflicts=plan.conflict_items.filter(warning=>warningIsHidden(warning,byKey.get(warning.key),plan.generated_at))
  const visibleConflicts=plan.conflict_items.filter(warning=>!warningIsHidden(warning,byKey.get(warning.key),plan.generated_at))
  const sourceWarnings=['gmail','calendar_read'].filter(key=>sourceStatus[key]?.status!=='connected'||(key==='calendar_read'&&!sourceStatus[key]?.selected_calendars?.length)).map(key=>`${key==='gmail'?'Email':'Selected calendars'}: ${sourceStatus[key]?.last_error||(key==='calendar_read'&&!sourceStatus[key]?.selected_calendars?.length?'no calendars selected':sourceStatus[key]?.status)||'not connected'}. The plan may be incomplete.`)
  return {
    ok:true,
    plan:{
      ...plan,
      conflict_items:visibleConflicts,
      conflicts:visibleConflicts.map(warning=>warning.message),
      hidden_conflict_items:hiddenConflicts.map(warning=>({...warning,decision:byKey.get(warning.key)?.decision,snoozed_until:byKey.get(warning.key)?.snoozed_until})),
      headline:sourceWarnings.length?'A provisional plan from available information. Check source status before relying on free time.':plan.headline,
      source_status:sourceStatus,
      source_warnings:sourceWarnings,
      private_email_suggestions:privateInputs.emails.map(email=>({id:email.id,title:email.subject,reason:email.reason,source_url:email.source_url})),
      email:{
        status:sourceStatus.gmail?.status==='connected'?'connected_and_current':sourceStatus.gmail?.status||'not_connected',
        scanned:privateInputs.emails.length,
        relevant:privateInputs.emails.length,
        records_created:0,
        needs_review:privateInputs.emails.length,
        last_successful_scan_at:sourceStatus.gmail?.last_success_at||null,
        error:sourceStatus.gmail?.last_error||null,
      },
    },
  }
}
async function decideDayPlanWarning(member:{id:string;household_id:string},body:Record<string,unknown>){
  const operation=String(body.operation||'')
  const key=String(body.warning_key||'')
  const fingerprint=String(body.fingerprint||'')
  if(!['dismiss','snooze','restore'].includes(operation)||!/^[0-9a-f]{16}$/.test(key)||!/^[0-9a-f]{16}$/.test(fingerprint))
    throw Object.assign(new Error('Choose a current schedule warning.'),{status:400})
  const current=await memberDayPlan(member,null,false)
  const warning=current.plan.conflict_items.find(entry=>entry.key===key&&entry.fingerprint===fingerprint)
  if(!warning)throw Object.assign(new Error('This warning changed. Refresh Today before acting.'),{status:409})
  if(operation==='restore'){
    await sql`delete from private.day_plan_warning_decisions where household_id=${member.household_id}::uuid and member_id=${member.id}::uuid and warning_key=${key}`
  }else{
    const decision=operation==='dismiss'?'dismissed':'snoozed'
    await sql`insert into private.day_plan_warning_decisions(household_id,member_id,warning_key,fingerprint,decision,snoozed_until)
      values(${member.household_id}::uuid,${member.id}::uuid,${key},${fingerprint},${decision},${operation==='snooze'?new Date(Date.now()+60*60*1000).toISOString():null}::timestamptz)
      on conflict(member_id,warning_key) do update set fingerprint=excluded.fingerprint,decision=excluded.decision,snoozed_until=excluded.snoozed_until,updated_at=now()
      where private.day_plan_warning_decisions.household_id=excluded.household_id`
  }
  return {ok:true,plan:(await memberDayPlan(member,null)).plan}
}
Deno.serve(async(req:Request)=>{if(req.method==='OPTIONS')return new Response(null,{status:204,headers:cors(req)});if(req.method==='GET')return json(req,{ok:true,service:'pepper-family-api',version:'2.7',backend:'supabase',frontend:'vercel',capabilities:['my_day','family_day','day_settings','day_request','day_review','chore_batch','family_rewards','family_credit','pickup_request','progressive_state','section_state','day_plan','day_plan_task_action','chore_create','pin_setup','conflict_resolve','front_seat_update','item_update','item_edit','item_delete','item_restore','meal_upsert','meal_need_upsert','meal_plan_generate','meal_plan_refresh','grocery_create','grocery_update','member_setup_save','member_photo_save','member_photo_remove','trusted_driver_save','trusted_driver_remove','personal_task_create','capture_undo','account_delete']});if(req.method!=='POST')return json(req,{error:'Method not allowed.'},405);let b:any={};try{b=await req.json()}catch{return json(req,{error:'Invalid request.'},400)}const action=String(b?.action||'');try{
if(action==='login'){const slug=String(b.member_slug||'').trim().toLowerCase(),pin=String(b.pin||'').trim(),device=String(b.device_label||'Pepper web').slice(0,120);const rows=await sql<any[]>`select public.pepper_start_family_session(${slug},${pin},${device}) as result`;const result=rows[0]?.result||{ok:false,error:'Pepper could not start this session.'};return json(req,result,result.ok?200:401)}
if(action==='pin_setup'){
  const setupToken=String(b.setup_token||'').trim()
  const newPin=String(b.new_pin||'').trim()
  const device=String(b.device_label||'Pepper web').slice(0,120)
  if(!UUID.test(setupToken))return json(req,{error:'Start PIN setup again with your invitation code.'},400)
  const rows=await sql<any[]>`select private.pepper_complete_pin_setup(${setupToken}::uuid,${newPin},${device}) as result`
  const result=rows[0]?.result||{ok:false,error:'Pepper could not finish PIN setup.'}
  return json(req,result,result.ok?200:400)
}
const token=req.headers.get('x-pepper-session')||'';const member=await validSession(token);if(!member)return json(req,{error:'Unlock Pepper again to continue.',code:'session_required'},401);await sql`update public.member_sessions set last_seen_at=now() where token=${token}::uuid`;
if(action==='logout'){await sql`update public.member_sessions set revoked_at=now() where token=${token}::uuid`;return json(req,{ok:true})}
if(['family_day','day_settings','day_request','day_review'].includes(action))return json(req,await familyDay(sql,member,b))
if(action==='calendar_visibility')return json(req,await calendarVisibility(sql,member,b))
if(action==='chore_batch')return json(req,await createChoreBatch(member,b))
if(action==='pickup_feed')return json(req,await pickupFeed(sql,member))
if(action==='my_day')return json(req,await studentDay(sql,member,dateLA(),TZ))
if(action==='family_rewards'||action==='family_credit')return json(req,await familyRewards(sql,member,dateLA(),b))
if(action==='pickup_request'){
  if(!UUID.test(b.id)||!Number.isSafeInteger(b.revision)||b.revision<1)return json(req,{error:'Choose a valid pickup.'},400)
  return json(req,await requestPickup(sql,member,b.id,b.revision,dateLA(),TZ))
}
if(action==='pickup_device'){
  try{return json(req,await pickupDevice(sql,member.session_id,b.token))}
  catch{return json(req,{error:'Device registration failed. Retry from Connections.'},503)}
}
if(action==='pickup_seen'){
  await sql`update private.pickup_alerts set seen_at=now() where recipient_id=${member.id} and id=${b.alert_id}::uuid`
  return json(req,{ok:true})
}
if(['school_preview','school_apply','school_ignore'].includes(action)){
  const result=await schoolDecision(sql,member,b)
  if(action==='school_apply')await sendPickupAlerts(sql,member.household_id).catch(()=>null)
  return json(req,result)
}
if(action==='account_delete'){return json(req,await deleteAccount(member,b))}
const headers:any={'content-type':'application/json','x-pepper-session':token,apikey:SUPABASE_ANON_KEY,authorization:`Bearer ${SUPABASE_ANON_KEY}`}
if(action==='state'){
  const progressive=b.progressive===true
  const [core,prep,cr,ir,rr,xr,frontSeat,trustedDrivers]=await Promise.all([proxy(TARGET,headers,{action:'state'}),proxy(PREPARATION,headers,{action:'list'}),proxy(CONSEQUENCES,headers,{}),proxy(REFLECTIONS,headers,{action:'weekly'}),proxy(RITUALS,headers,{action:'get'}),proxy(INTEGRATIONS,headers,{action:'status'}),frontSeatState(member),trustedDriverState(member)])
  if(!core.ok)return json(req,core.data,core.status)
  if(progressive){
    const state=core.data?.state||{}
    const reviews=await proxy(TELL,headers,{action:'review_list'})
    if(reviews.ok)state.captures=reviews.data.reviews
    const dinner=await mealState(member)
    state.meals=dinner.meals
    if(Array.isArray(state.events))state.events=state.events.map(eventWithRevision)
    state.consequences=cr.ok&&Array.isArray(cr.data?.consequences)?cr.data.consequences:[]
    state.weeklyInsight=ir.ok?ir.data?.insight||null:null
    state.integrations=xr.ok?xr.data:{gmail:{configured:false,connected:false},apple_health:{connected:false,latest:null}}
    state.preparation=prep.ok?prep.data:{now:[],watching:[]}
    state.rituals=rr.ok?rr.data:null
    state.frontSeat=frontSeat
    state.trustedDrivers=trustedDrivers
    state.apiVersion='2.7'
    state.progressive=true
    return json(req,{state})
  }
  const [hr,calendarResult,chores,mealPlan,memberProfiles,monthEvents]=await Promise.all([proxy(HORIZON,headers,{}),proxy(CALENDAR,headers,{action:'status',session_token:token}),choreState(member),mealState(member),setupProfiles(member),monthState(member)])
  const csr=calendarResult.ok?calendarResult.data:{...await calendarState(member),configured:false,last_error:calendarResult.data?.error||'Calendar service is unavailable.'}
  const state=core.data?.state||{};if(Array.isArray(state.events))state.events=state.events.map(eventWithRevision);state.consequences=cr.ok&&Array.isArray(cr.data?.consequences)?cr.data.consequences:[];state.weeklyInsight=ir.ok?ir.data?.insight||null:null;state.horizon=hr.ok?hr.data:null;state.calendarStatus=csr;state.integrations=xr.ok?xr.data:{gmail:{configured:false,connected:false},apple_health:{connected:false,latest:null}};state.preparation=prep.ok?prep.data:{now:[],watching:[]};state.rituals=rr.ok?rr.data:null;state.chores=chores;state.meals=mealPlan.meals;state.groceries=mealPlan.groceries;state.mealNeeds=mealPlan.mealNeeds;state.memberProfiles=memberProfiles;state.frontSeat=frontSeat;state.trustedDrivers=trustedDrivers;state.monthEvents=monthEvents;
  if(state.horizon&&prep.ok&&Array.isArray(prep.data?.now)){
    const existing=Array.isArray(state.horizon.readiness)?state.horizon.readiness:[]
    const fingerprints=new Set(existing.map((x:any)=>`${x.type}|${x.title}|${x.summary}`))
    const additions=prep.data.now.map((x:any)=>({type:'preparation',severity:'prepare',date:x.act_on,title:x.title,summary:x.summary,preparation_id:x.id})).filter((x:any)=>!fingerprints.has(`${x.type}|${x.title}|${x.summary}`))
    state.horizon.readiness=[...additions,...existing]
    if(state.horizon.coverage)state.horizon.coverage.preparation_now=additions.length
  }
  const reviews=await proxy(TELL,headers,{action:'review_list'})
  if(reviews.ok)state.captures=reviews.data.reviews
  state.apiVersion='2.7';return json(req,{state})
}
if(action==='section_state'){
  const section=String(b.section||'')
  return json(req,{section,state:await sectionState(member,section,headers,token)})
}
if(action==='day_plan'){
  const failedSources:string[]=[]
  if(b.refresh_sources===true){
    const sources=await readSourceStatus(sql,member)
    await Promise.all(['gmail','calendar_read'].filter(key=>sources[key]&&sources[key].status!=='disconnected'&&sources[key].status!=='reconnect_required').map(async capability=>{
      const result=await proxy(INTEGRATIONS,headers,{action:'source_sync',capability}).catch(()=>({ok:false}))
      if(!result.ok)failedSources.push(capability==='gmail'?'Email':'Selected calendars')
    }))
  }
  const result=await memberDayPlan(member,headers)
  if(failedSources.length){result.plan.source_warnings.push(`${failedSources.join(' and ')} could not refresh. Cached information may be outdated.`);result.plan.headline='Source refresh is incomplete. This plan uses cached information.'}
  return json(req,result)
}
if(action==='day_plan_task_action'){return json(req,await updateDailyPlanTask(member,b))}
if(action==='day_plan_warning_decide'){return json(req,await decideDayPlanWarning(member,b))}
if(action==='member_state'){return json(req,{state:await memberState(member,String(b.member_slug||''))})}
if(action==='item_update'){
  const result=await updateFamilyItem(member,b)
  if(result.item?.kind==='school_pickup')await sendPickupAlerts(sql,member.household_id).catch(()=>null)
  return json(req,result)
}
if(action==='member_setup_save'){return json(req,await saveMemberSetup(member,b))}
if(action==='member_photo_save'){return json(req,await saveMemberPhoto(member,b))}
if(action==='member_photo_remove'){return json(req,await removeMemberPhoto(member,b))}
if(action==='trusted_driver_save'){return json(req,await saveTrustedDriver(member,b))}
if(action==='trusted_driver_remove'){return json(req,await removeTrustedDriver(member,b))}
if(action==='personal_task_create'){return json(req,await createPersonalTask(member,b))}
if(action==='chore_create'){return json(req,await createChore(member,b))}
if(action==='front_seat_update'){return json(req,await updateFrontSeat(member,b))}
if(action==='meal_upsert'){return json(req,await upsertMeal(member,b))}
if(action==='meal_need_upsert'){return json(req,await upsertMealNeed(member,b))}
if(action==='meal_plan_generate'){return json(req,await generateMealPlan(member,b))}
if(action==='grocery_create'){return json(req,await createGrocery(member,b))}
if(action==='grocery_update'){return json(req,await updateGrocery(member,b))}
if(action==='conflict_resolve'){return json(req,await resolveConflict(member,b))}
if(action==='tell'&&wantsMealPlanRefresh(String(b.text||''))){const result=await generateMealPlan(member,{start_date:dateLA(),refresh:true,instruction:b.text});return json(req,{...result,reply:`I refreshed the next seven dinners and rebuilt the shopping list as ${result.grocery_count} unique items.`})}
if(action==='tell'){const r=await proxy(TELL,headers,{action:'tell',text:b.text,source:b.source,idempotency_key:b.idempotency_key});return json(req,r.data,r.status)}
if(action==='capture_reviews'){const r=await proxy(TELL,headers,{action:'review_list',limit:b.limit});return json(req,r.data,r.status)}
if(action==='capture_review_decide'){const r=await proxy(TELL,headers,{action:'review_decide',capture_id:b.capture_id,decision:b.decision});return json(req,r.data,r.status)}
if(action==='capture_review_retry'){const r=await proxy(TELL,headers,{action:'review_retry',capture_id:b.capture_id,clarification_text:b.clarification_text,idempotency_key:b.idempotency_key});return json(req,r.data,r.status)}
if(action==='capture_undo'){const r=await proxy(TELL,headers,{action:'undo',capture_id:b.capture_id});return json(req,r.data,r.status)}
if(action==='capture_review_resolve'){const r=await proxy(TELL,headers,{action:'review_resolve',capture_id:b.capture_id,idempotency_key:b.idempotency_key,resolution:b.resolution});return json(req,r.data,r.status)}
if(action==='task'||action==='grocery'){
  if(!['open','completed'].includes(b.status))return json(req,{error:'Invalid completion state.'},400)
  const operation=b.status==='completed'?'complete':'reopen'
  return json(req,action==='task'?await updateFamilyItem(member,{...b,item_type:'task',operation}):await updateGrocery(member,{...b,operation}))
}
if(action==='reflect'){const r=await proxy(TARGET,headers,b);return json(req,r.data,r.status)}
if(action==='reflection_explore'){const r=await proxy(REFLECTIONS,headers,{action:'explore',insight_id:b.insight_id});return json(req,r.data,r.status)}
if(action==='reflection_weekly'){const r=await proxy(REFLECTIONS,headers,{action:'weekly'});return json(req,r.data,r.status)}
if(action==='preparation_list'){const r=await proxy(PREPARATION,headers,{action:'list'});return json(req,r.data,r.status)}
if(action==='preparation_handle'){const r=await proxy(PREPARATION,headers,{action:'handle',id:b.id});return json(req,r.data,r.status)}
if(action==='preparation_dismiss'){const r=await proxy(PREPARATION,headers,{action:'dismiss',id:b.id});return json(req,r.data,r.status)}
if(action==='rituals'){const r=await proxy(RITUALS,headers,{action:'get'});return json(req,r.data,r.status)}
if(action==='ritual_preferences'){const r=await proxy(RITUALS,headers,{action:'set_preferences',...b});return json(req,r.data,r.status)}
if(action==='horizon'){await proxy(PREPARATION,headers,{action:'list'});const r=await proxy(HORIZON,headers,{});return json(req,r.data,r.status)}
if(action==='calendar_status'){const r=await proxy(CALENDAR,headers,{action:'status',session_token:token});return json(req,r.data,r.status)}
if(action==='calendar_start'){const r=await proxy(CALENDAR,headers,{action:'start',session_token:token,return_target:b.return_target});return json(req,r.data,r.status)}
if(action==='calendar_sync'){const r=await proxy(CALENDAR,headers,{action:'sync',session_token:token,force:true});return json(req,r.data,r.status)}
if(action==='email_start'){const r=await proxy(INTEGRATIONS,headers,{action:'gmail_start',return_target:b.return_target});return json(req,r.data,r.status)}
if(['school_auto_check','school_scan'].includes(action)){const r=await proxy(INTEGRATIONS,headers,{action,enabled:b.enabled});return json(req,r.data,r.status)}
if(['calendar_read_start','source_calendars','source_select','source_sync','source_disconnect'].includes(action)){const r=await proxy(INTEGRATIONS,headers,{action,return_target:b.return_target,calendar_ids:b.calendar_ids,capability:b.capability});return json(req,r.data,r.status)}
if(action==='health_pair'){const r=await proxy(INTEGRATIONS,headers,{action:'health_pair',client:b.client});return json(req,r.data,r.status)}
if(action==='integration_status'){const r=await proxy(INTEGRATIONS,headers,{action:'status'});return json(req,r.data,r.status)}
return json(req,{error:'Unknown Pepper action.',code:'unknown_action'},400)
}catch(e){
  const status=typeof (e as any)?.status==='number'?(e as any).status:500
  if(action==='calendar_visibility')return json(req,{error:status<500 && e instanceof Error?e.message:'Could not confirm calendar visibility. Check your hidden events before retrying.'},status)
  if(action==='my_day')return json(req,{error:'Could not load My Day. Refresh and try again.'},status)
  if(action==='family_rewards'||action==='family_credit')return json(req,{error:status<500&&e instanceof Error?e.message:'Check family rewards again before retrying.'},status)
  if(action.startsWith('pickup_')||action.startsWith('school_')){
    return json(req,{error:status<500&&e instanceof Error?e.message:'Could not verify the school change. Refresh and try again.'},status)
  }
  console.error(e)
  return json(req,{error:e instanceof Error?e.message:'Pepper hit an unexpected error.'},status)
}})
