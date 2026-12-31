// Exact loopback-only disposable database. No real Google or Apple requests.
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {readFile} from 'node:fs/promises'
import {randomUUID,generateKeyPairSync} from 'node:crypto'
import test from 'node:test'
import postgres from 'postgres'

registerHooks({resolve(specifier,context,next){
  return next(({'npm:postgres@3.4.7':'postgres','npm:jose@6.1.3':'jose'})[specifier]||specifier,context)
}})
const url='postgres://postgres:school_local_fixture@127.0.0.1:55683/postgres'
const sql=postgres(url,{prepare:false,connect_timeout:3,idle_timeout:1})
const {privateKey}=generateKeyPairSync('ec',{namedCurve:'P-256'})
const env={SUPABASE_URL:'http://127.0.0.1:54321',SUPABASE_DB_URL:url,PEPPER_DB_SSL:'disable',
  GOOGLE_CLIENT_ID:'fixture',GOOGLE_CLIENT_SECRET:'fixture',PEPPER_APNS_KEY_ID:'fixture',
  PEPPER_APNS_KEY:privateKey.export({type:'pkcs8',format:'pem'}),PEPPER_PICKUP_WORKER_KEY:'local-only-'.repeat(4)}
let handler
globalThis.Deno={env:{get:key=>env[key]},serve:fn=>{handler=fn}}
const pushes=[]
let rejectPush=false
const messageId=randomUUID()
const deliveryDay=(await sql`select ((now() at time zone 'America/Los_Angeles')::date+i)::text as day
  from generate_series(2,6) i where extract(isodow from (now() at time zone 'America/Los_Angeles')::date+i)<6
  order by i desc limit 1`)[0].day
const date=deliveryDay.split('-').reverse()
const usDate=[date[1],date[0],date[2]].join('/')
const mail={id:messageId,threadId:messageId,internalDate:String(Date.now()),payload:{mimeType:'text/plain',
  headers:[{name:'Subject',value:'Harbor Elementary · minimum day private memo'},{name:'From',value:'School office'}],
  body:{data:Buffer.from('Students will be dismissed at noon on '+usDate+' instead of 3 PM.').toString('base64url')}}}
let refreshFailure
globalThis.fetch=async (input,init)=>{
  const {hostname,pathname}=new URL(input)
  if(hostname==='127.0.0.1' && pathname.endsWith('/pepper-integrations'))return integration(new Request(input,init))
  if(hostname==='oauth2.googleapis.com' && refreshFailure)return refreshFailure()
  if(hostname==='oauth2.googleapis.com')return Response.json({access_token:'fixture',scope:'openid email https://www.googleapis.com/auth/gmail.readonly'})
  if(hostname==='openidconnect.googleapis.com')return Response.json({sub:messageId,email:'test@example.invalid',email_verified:true})
  if(hostname==='gmail.googleapis.com'){
    assert.equal(init.method,'GET')
    return Response.json(pathname.endsWith('/messages')?{messages:[{id:mail.id}]}:mail)
  }
  if(hostname==='api.push.apple.com'){
    assert.doesNotMatch(init.body,/private memo|Harbor|example.invalid|School office|StudentOne/)
    assert.equal(init.headers['apns-topic'],'com.dkanneman.pepper')
    if(rejectPush)return new Response(null,{status:503})
    pushes.push(pathname.split('/').pop())
    return new Response(null,{status:200})
  }
  throw Error('External requests blocked')
}
await import('../functions/pepper-integrations/index.ts')
const integration=handler
// Only the loopback fixture substitutes non-TLS postgres. The hosted ingest requires TLS.
const localPg=`import pg from ${JSON.stringify(import.meta.resolve('postgres'))};export default function(url,opts){if(url!==${JSON.stringify(url)})throw Error('loopback only');return pg(url,{...opts,ssl:false})}`
const hook=registerHooks({resolve(s,ctx,next){return next(s==='npm:postgres@3.4.7'?'data:text/javascript,'+encodeURIComponent(localPg):s,ctx)}})
await import('../functions/pepper-health-ingest/index.ts')
hook.deregister()
const ingest=handler
await import('../functions/pepper-tell-v2/index.ts')
const tell=handler
await import('../functions/pepper-horizon/index.ts')
const horizon=handler
await import('../functions/pepper-family-api/index.ts')
const api=handler
const call=async(member,action,data={},expect=200,fn=api)=>{
  const response=await fn(new Request('http://127.0.0.1:54321',{method:'POST',headers:{'x-pepper-session':member.token},body:JSON.stringify({action,...data})}))
  const body=await response.json()
  assert.equal(response.status,expect,JSON.stringify(body))
  return body
}
test('synthetic Gmail through private review, changed ride, acceptance, re-open and participant alerts',async t=>{
  // Connections also reads two older tables supplied by the preview baseline.
  // Load their real definitions, without any rows, only in this loopback fixture.
  const foundation=await readFile(new URL('../preview/20260901093000_preview_runtime_foundation.sql',import.meta.url),'utf8')
  for(const table of ['integration_connections','health_daily_metrics']){
    const ddl=foundation.split(';').map(s=>s.trim()).find(s=>s.startsWith('create table if not exists public.'+table+' ('))
    assert.ok(ddl)
    await sql.unsafe(ddl)
    await sql`alter table public.${sql(table)} enable row level security`
  }
  const [home,other]=await sql`insert into public.households(slug,name) values(${randomUUID()},'[PEPPER TEST]'),(${randomUUID()},'[PEPPER TEST]') returning id`
  const tokenDDL=foundation.split(';').map(s=>s.trim()).find(s=>s.startsWith('create table if not exists private.health_ingest_tokens ('))
  assert.ok(tokenDDL)
  await sql.unsafe(tokenDDL)
  await sql`alter table private.health_ingest_tokens enable row level security`
  async function member(name,role,h=home){
    const [person]=await sql`insert into public.household_members(household_id,slug,display_name,role)
      values(${h.id},${name.toLowerCase()+messageId},${name},${role}) returning id,slug`
    const [session]=await sql`insert into public.member_sessions(member_id) values(${person.id}) returning token,session_id`
    const token=randomUUID().replaceAll('-','').repeat(2)
    await call(session,'pickup_device',{token})
    return {...session,...person,device:token}
  }
  const mom=await member('ParentOne','adult_admin'),dad=await member('ParentTwo','adult'),kid=await member('StudentOne','teen')
  const usual=await member('UsualDriver','adult')
  const sibling=await member('Sibling','child'), outsider=await member('Elsewhere','adult',other)
  await t.test('private iPhone pairing, partial readings, repeat upload, re-pair and disconnected rollback',async()=>{
    const pair=async()=> (await call(mom,'health_pair',{client:'native_ios'})).pairing_token
    const key=await pair()
    assert.ok(key?.length>=32)
    const status=async p=>(await call(p,'integration_status')).apple_health
    const submit=async(k,body,expected=200)=>{
      const res=await ingest(new Request('http://127.0.0.1:54321',{method:'POST',headers:{'x-pepper-health-token':k},
        body:JSON.stringify({metric_date:deliveryDay,...body})}))
      assert.equal(res.status,expected)
      if(res.ok)assert.deepEqual(await res.json(),{ok:true,metric_date:deliveryDay})
    }
    await submit(key,{},400)
    assert.equal((await status(mom)).connected,false)
    await submit(key,{step_count:15})
    const first=await status(mom)
    assert.equal(first.connected,true)
    assert.equal(first.latest.active_minutes,null)
    assert.equal(first.latest.metric_date,deliveryDay)
    const answer=await call(mom,'tell',{text:'How many steps do I have?'},200,tell)
    assert.match(answer.answer.items[0],/unavailable/)
    await submit(key,{active_minutes:8})
    await submit(key,{active_minutes:8})
    assert.equal((await status(mom)).latest.step_count,15)
    assert.equal((await sql`select id from public.health_daily_metrics where member_id=${mom.id}`).length,1)
    for(const p of [dad,kid,outsider])assert.equal((await status(p)).latest,null)
    const newer=await pair()
    await submit(key,{step_count:20},401)
    await submit(newer,{step_count:0})
    assert.equal((await status(mom)).latest.step_count,0)
    await sql`update public.integration_connections set status='disconnected' where member_id=${mom.id} and provider='apple_health'`
    await submit(newer,{step_count:60},401)
    assert.equal((await status(mom)).latest.step_count,0)
  })
  const [profile]=await sql`insert into private.school_profiles(household_id,student_member_id,academic_year,school_name,district_name,normal_dismissal_local,first_day,last_day,source_label,source_url,source_checked_on)
    values(${home.id},${kid.id},'2026-27','Harbor Elementary','Test district','15:00',current_date-30,current_date+40,'fixture','https://example.invalid',current_date) returning id`
  await sql`insert into private.school_schedule_rules(school_profile_id,rule_kind,title,days_of_week,dismissal_local,starts_on,ends_on,source_label,source_url,source_checked_on)
    values(${profile.id},'normal_day','Standard',array[0,1,2,3,4,5,6]::smallint[],'15:00',current_date-30,current_date+40,'test','https://example.invalid',current_date)`
  const [ride]=await sql`insert into public.events(household_id,title,kind,person_slug,visibility,owner_member_id,transport_owner_member_id,starts_at,ends_at)
    values(${home.id},'[PEPPER TEST] Pickup','school_pickup',${kid.slug},'household',${mom.id},${dad.id},
      (${deliveryDay}::date+time '15:00') at time zone 'America/Los_Angeles',(${deliveryDay}::date+time '15:15') at time zone 'America/Los_Angeles') returning id`
  await sql`update public.events set transport_status='confirmed',revision=2 where id=${ride.id}`
  await sql`delete from private.pickup_alerts where event_id=${ride.id}`
  const [connection]=await sql`insert into private.planning_source_connections(member_id,household_id,capability,subject,email,scopes,vault_secret_id,status)
    values(${mom.id},${home.id},'gmail',${messageId},'test@example.invalid','openid email https://www.googleapis.com/auth/gmail.readonly',vault.create_secret('local fixture'),'connected') returning id`
  await sql`insert into private.family_routines(household_id,person_slug,title,location,days_of_week,starts_local,kind,transport_owner_member_id)
    values(${home.id},${kid.slug},'Routine pickup','East gate',array[0,1,2,3,4,5,6]::smallint[],'15:00','school_pickup',${usual.id})`
  await t.test('scanning twice alerts only recipient, never changes the old ride',async()=>{
    await call(mom,'source_sync',{capability:'gmail'})
    await call(mom,'school_scan')
    assert.deepEqual(pushes,[mom.device])
    for(const person of [dad,kid,outsider,sibling])assert.equal((await call(person,'pickup_feed')).notices.length,0)
    assert.equal((await sql`select revision from public.events where id=${ride.id}`)[0].revision,'2')
  })
  const {notices}=await call(mom,'pickup_feed')
  assert.equal(notices.length,1)
  const notice=notices[0]
  assert.deepEqual(notice.hint,{date:deliveryDay,time:'12:00',student_id:kid.id})
  const choice={...notice.hint,notice_id:notice.id,driver_id:dad.id}
  await t.test('other adults, minors and other households cannot approve or direct the private email',async()=>{
    for(const person of [dad,kid,sibling,outsider])await call(person,'school_apply',choice,403)
    await call(mom,'school_preview',{...choice,driver_id:outsider.id},409)
    await call(mom,'school_preview',{...choice,driver_id:kid.id},409)
    await sql`insert into private.school_schedule_exceptions
      (school_profile_id,exception_date,exception_type,title,attendance_required,source_label,source_url,source_checked_on)
      values(${profile.id},${deliveryDay}::date+1,'no_school','Closed',false,'Official','https://example.invalid',current_date)`
    const [closed]=await sql`select (${deliveryDay}::date+1)::text as day`
    await call(mom,'school_preview',{...choice,date:closed.day},409)
  })
  await t.test('ignoring a possible change persists without a pickup or new request on replay',async()=>{
    const original=mail.id
    mail.id=randomUUID()
    await call(mom,'school_scan')
    const ignored=(await call(mom,'pickup_feed')).notices.find(n=>n.id!==notice.id)
    await call(mom,'school_ignore',{notice_id:ignored.id})
    await call(mom,'school_scan')
    assert.deepEqual((await call(mom,'pickup_feed')).notices.map(n=>n.id),[notice.id])
    await call(mom,'school_apply',{...choice,notice_id:ignored.id},409)
    assert.equal((await sql`select revision from public.events where id=${ride.id}`)[0].revision,'2')
    mail.id=original
    assert.deepEqual(pushes,[mom.device,mom.device])
  })
  const [conflict]=await sql`insert into public.events(household_id,title,kind,starts_at,ends_at,owner_member_id,visibility)
    values(${home.id},'[PEPPER TEST] Conflict','event',(${deliveryDay}::date+time '11:30') at time zone 'America/Los_Angeles',
    (${deliveryDay}::date+time '12:30') at time zone 'America/Los_Angeles',${dad.id},'household') returning id`
  const {version,preview}=await call(mom,'school_preview',choice)
  assert.equal(preview.busy,true)
  await t.test('review is bound to the actual input and replayed once, without false coverage',async()=>{
    await call(mom,'school_apply',{...choice,version,time:'13:30'},409)
    const requests=await Promise.all([1,2].map(()=>call(mom,'school_apply',{...choice,version})))
    assert.equal(requests.filter(r=>r.replay).length,1)
    await call(mom,'school_apply',{...choice,version,driver_id:mom.id},409)
    assert.equal(requests[0].event_id,ride.id)
    assert.deepEqual(pushes.slice(2).sort(),[mom.device,dad.device,kid.device].sort())
    const rows=await sql`select revision,transport_status,(starts_at at time zone 'America/Los_Angeles')::time::text as actual_time,
      ends_at-starts_at=interval '15 minutes' duration_ok from public.events where household_id=${home.id} and kind='school_pickup'`
    assert.deepEqual([...rows],[{revision:'3',transport_status:'assigned',actual_time:'12:00:00',duration_ok:true}])
    assert.equal((await sql`select dismissal_local::text as time from private.resolve_school_schedule(${home.id},${deliveryDay},${deliveryDay})`)[0].time,'12:00:00')
    await sql`update public.events set status='canceled' where id=${conflict.id}`
  })
  const accept={id:ride.id,item_type:'event',operation:'accept',expected_revision:3,mutation_id:randomUUID()}
  await t.test('only the driver accepts the revised time, including after retry',async()=>{
    await call(mom,'item_update',accept,403)
    await call(dad,'item_update',{...accept,expected_revision:2},409)
    rejectPush=true
    await call(dad,'item_update',accept)
    assert.equal(pushes.length,5)
    assert.equal((await call(dad,'item_update',accept)).idempotent_replay,true)
    await sql`update private.pickup_push p set retry_at=now() from private.pickup_alerts a
      where a.id=p.alert_id and a.event_id=${ride.id} and p.accepted_at is null`
    rejectPush=false
    await call(mom,'school_scan',{},200,integration)
    assert.deepEqual(pushes.slice(5).sort(),[mom.device,dad.device,kid.device].sort())
    for(const person of [mom,kid,dad]){
      const feed=await call(person,'pickup_feed')
      assert.equal(feed.rides.length,1)
      assert.equal(feed.rides[0].transport_status,'confirmed')
      assert.equal(feed.rides[0].revision,4)
      assert.doesNotMatch(JSON.stringify(feed),/private memo|School office|example.invalid/)
    }
    for(const person of [sibling,outsider])assert.equal((await call(person,'pickup_feed')).rides.length,0)
  })
  await t.test('a second time change invalidates the previous confirmation',async()=>{
    await sql`update public.events set starts_at=starts_at+interval '3 hours',ends_at=ends_at+interval '3 hours' where id=${ride.id}`
    const {rides}=await call(kid,'pickup_feed')
    assert.equal(rides[0].transport_status,'assigned')
    assert.equal(rides[0].revision,5)
    await call(dad,'item_update',{...accept,mutation_id:randomUUID(),expected_revision:4},409)
  })
  await t.test('scheduled checks accept one unexpired ticket once and return no private details',async()=>{
    const value=randomUUID().replaceAll('-','').repeat(2)
    const send=(ticket)=>integration(new Request('http://127.0.0.1:54321',{method:'POST',headers:{'x-pepper-pickup-tick':ticket}}))
    await sql`insert into private.pickup_worker_tick values(true,sha256(convert_to(${value},'UTF8')),now()-interval '1 second')`
    assert.equal((await send(value)).status,401)
    await sql`update private.pickup_worker_tick set expires_at=now()+interval '30 seconds'`
    assert.equal((await send('f'.repeat(64))).status,401)
    assert.equal((await send('invalid')).status,401)
    const responses=await Promise.all([send(value),send(value)])
    assert.deepEqual(responses.map(r=>r.status).sort(),[200,401])
    assert.deepEqual(await responses.find(r=>r.ok).json(),{ok:true})
    assert.equal((await send(value)).status,401)
    const [check]=await sql`select ticket_hash is null as consumed from private.pickup_worker_tick`
    assert.equal(check.consumed,true)
  })
  await t.test('worker needs authorization and opt-in, then scans one account with a cooldown',async t=>{
    const tick=async (key,expected=200)=>{
      const r=await integration(new Request('http://127.0.0.1:54321',{method:'POST',headers:{'x-pepper-pickup-worker':key}}))
      assert.equal(r.status,expected)
      return r.json()
    }
    await tick('invalid',401)
    const worker=env.PEPPER_PICKUP_WORKER_KEY
    assert.equal((await tick(worker)).scan.checked,false)
    await call(kid,'school_auto_check',{enabled:true},403)
    const available=async()=> (await call(mom,'status',{},200,integration)).sources.gmail.school_checks_available
    assert.equal(await available(),false)
    await call(mom,'school_auto_check',{enabled:true},503)
    assert.equal((await sql`select school_auto_check from private.planning_source_connections where id=${connection.id}`)[0].school_auto_check,false)
    await sql`select cron.schedule('pepper-school-pickup','* * * * *','select 1')`
    assert.equal(await available(),true)
    await call(mom,'school_auto_check',{enabled:true})
    mail.id=randomUUID()
    mail.threadId=mail.id
    mail.payload.body.data=Buffer.from('Dismissal tomorrow at 1:30 pm.').toString('base64url')
    await sql`update private.planning_source_connections set school_attempted_at=null where id=${connection.id}`
    assert.equal((await tick(worker)).scan.checked,true)
    assert.equal((await tick(worker)).scan.checked,false)
    await t.test('scheduled Gmail failures retain evidence, pause on lost access and recover after reconnect',async()=>{
      const report=async()=> (await call(mom,'status',{},200,integration)).sources.gmail
      const due=()=>sql`update private.planning_source_connections set school_attempted_at=null where id=${connection.id}`
      const previous=await report()
      const denied=()=>Response.json({error:'invalid_grant',error_description:'private provider message'},{status:400})
      try {
        refreshFailure=()=>Response.json({error:'unavailable'},{status:503})
        await due()
        await tick(worker,503)
        assert.equal((await report()).status,'connected')
        assert.equal((await report()).school_checked_at,previous.school_checked_at)
        refreshFailure=async()=>{
          await sql`update private.planning_source_connections set generation=generation+1 where id=${connection.id}`
          return denied()
        }
        await due()
        await tick(worker,503)
        assert.equal((await report()).status,'connected','older failure cannot disable a new grant')
        refreshFailure=denied
        await due()
        const failed=await tick(worker,503)
        assert.doesNotMatch(JSON.stringify(failed),/private provider|example.invalid|invalid_grant/)
        const current=await report()
        assert.equal(current.status,'reconnect_required')
        assert.equal(current.school_auto_check,true)
        assert.equal(current.school_checked_at,previous.school_checked_at)
        assert.equal(current.last_success_at,previous.last_success_at)
        assert.match(current.last_error,/Reconnect/)
        await due()
        assert.equal((await tick(worker)).scan.checked,false)
        assert.match((await call(mom,'school_scan',{},401,integration)).error,/Reconnect/)
      } finally {refreshFailure=undefined}
      await sql`update private.planning_source_connections set generation=generation+1,status='pending',last_error=null where id=${connection.id}`
      assert.equal((await tick(worker)).scan.checked,true)
      await call(mom,'source_sync',{capability:'gmail'})
      assert.equal((await report()).status,'connected')
    })
    await sql`select cron.unschedule('pepper-school-pickup')`
    assert.equal(await available(),false)
    await call(mom,'school_auto_check',{enabled:false})
    assert.equal((await call(mom,'pickup_feed')).notices.length,1)
  })
  await t.test('routine only becomes one ride, decline reopens coverage, new adult confirms and student acknowledges',async()=>{
    const [second]=(await call(mom,'pickup_feed')).notices
    const plan={...second.hint,driver_id:dad.id,notice_id:second.id}
    const preview=await call(mom,'school_preview',plan)
    assert.equal(preview.preview.previous_driver,'UsualDriver')
    assert.equal(preview.preview.location,'East gate')
    const count=pushes.length
    const {event_id:id}=await call(mom,'school_apply',{...plan,version:preview.version})
    assert.deepEqual(pushes.slice(count).sort(),[mom.device,dad.device,kid.device,usual.device].sort())
    assert.notEqual(id,ride.id)
    const change=(member,operation,revision,owner)=>call(member,'item_update',{item_type:'event',operation,id,
      expected_revision:revision,mutation_id:randomUUID(),owner_member_id:owner})
    const status=async member=>(await call(member,'pickup_feed')).rides.find(r=>r.id===id)
    assert.equal((await status(dad)).revision,1)
    await change(dad,'assign',1,null)
    assert.equal((await status(mom)).transport_status,'unassigned')
    await change(mom,'assign',2,mom.id)
    await change(mom,'accept',3)
    const confirmation=await status(kid)
    assert.equal(confirmation.recipients,null)
    assert.equal(confirmation.transport_status,'confirmed')
    assert.equal(confirmation.driver_id,mom.id)
    await call(sibling,'pickup_seen',{alert_id:confirmation.alert_id})
    assert.equal((await status(kid)).seen_at,null)
    await call(kid,'pickup_seen',{alert_id:confirmation.alert_id})
    assert.ok((await status(kid)).seen_at)
    assert.ok((await status(mom)).recipients.find(r=>r.name==='StudentOne').acknowledged)
    assert.equal((await sql`select count(*)::int n from public.events where household_id=${home.id} and kind='school_pickup'`)[0].n,2)
    assert.equal((await sql`select count(*)::int n from private.school_schedule_exceptions where school_profile_id=${profile.id}
      and exception_type='special_schedule'`)[0].n,2)
    assert.equal((await sql`select count(*)::int n from private.school_schedule_exceptions where school_profile_id=${profile.id}
      and exception_type='no_school' and not attendance_required`)[0].n,1)
    assert.equal((await call(sibling,'pickup_feed')).rides.length,0)
    const {days}=await call(mom,'week',{},200,horizon)
    const pickups=days.find(d=>d.date===plan.date).items.filter(i=>i.kind==='school_pickup'||i.kind==='school_schedule')
    assert.equal(pickups.length,1)
    assert.equal(pickups[0].id,id)
    assert.equal(pickups[0].transport_status,'confirmed')
    assert.equal(pickups[0].item_type,'event')
    assert.ok(days.some(d=>d.items.some(i=>i.title==='Routine pickup')))
  })
  if(process.env.PEPPER_PICKUP_BROWSER==='1'){
    await t.test('phone-width private review, pickup request, driver confirmation and acknowledgement',async()=>{
      mail.id=randomUUID()
      mail.threadId=mail.id
      mail.payload.body.data=Buffer.from('Early release at noon on '+usDate).toString('base64url')
      await call(mom,'school_scan')
      const {phoneFlow}=await import('./school_pickup_browser.mjs')
      await phoneFlow({mom,dad,kid,call})
    })
  }
  const [{today,tomorrow}]=await sql`select (now() at time zone 'America/Los_Angeles')::date::text as today,
    ((now() at time zone 'America/Los_Angeles')::date+1)::text as tomorrow`
  const [practice,rideRequest]=await sql`insert into public.events
    (household_id,title,person_slug,kind,starts_at,location,preparation_instructions,owner_member_id,visibility)
    values
    (${home.id},'Track practice',${kid.slug},'event',(${tomorrow}::date+time '08:15') at time zone 'America/Los_Angeles',
      'West field','Bring: water bottle, track shoes',${mom.id},'household'),
    (${home.id},'School pickup',${kid.slug},'school_pickup',(${tomorrow}::date+time '12:15') at time zone 'America/Los_Angeles',
      'Front gate',null,${mom.id},'household'),
    (${home.id},'Private appointment',${kid.slug},'event',now(),null,null,${mom.id},'private'),
    (${other.id},'Outside event',${kid.slug},'event',now(),null,null,${outsider.id},'household'),
    (${home.id},'Dentist',${sibling.slug},'event',now(),null,null,${dad.id},'household')
    returning id,revision::int`
  const [chore]=await sql`insert into public.tasks
    (household_id,title,owner_member_id,creator_member_id,visibility,due_at,recurrence,classification)
    values
    (${home.id},'Walk the dog',${kid.id},${mom.id},'household',now(),'daily','Chore'),
    (${home.id},'Library book',${kid.id},${mom.id},'household',null,'none','Open'),
    (${home.id},'Future chore',${kid.id},${mom.id},'household',now()+interval '4 days','weekly','Chore'),
    (${home.id},'Parent only',${mom.id},${mom.id},'private',now(),'none','Open'),
    (${home.id},'Feed the fish',${sibling.id},${mom.id},'household',null,'none','Chore') returning id`
  const mine=()=>call(kid,'my_day',{member_id:mom.id,member_slug:sibling.slug})
  await t.test('My Day scopes tasks, practices and appointments to the active student and replaces the routine pickup',async()=>{
    const day=await mine()
    assert.equal(day.member_id,kid.id)
    assert.equal(day.today,today)
    assert.equal(day.events.find(e=>e.id===practice.id).location,'West field')
    const pickups=day.events.filter(e=>e.kind==='school_pickup')
    const actual=await sql`select id from public.events where household_id=${home.id} and person_slug=${kid.slug}
      and kind='school_pickup' and status='confirmed' and deleted_at is null and visibility='household'
      and (starts_at at time zone 'America/Los_Angeles')::date between ${today} and ${tomorrow}`
    assert.deepEqual(pickups.filter(e=>e.status!=='routine').map(e=>e.id).sort(),actual.map(e=>e.id).sort())
    assert.deepEqual(pickups.filter(e=>e.status==='routine').map(e=>e.id.split(':').at(-1)),[today])
    assert.equal(day.events.find(e=>e.id===rideRequest.id).ride_request,'ask')
    assert.deepEqual(day.tasks.map(t=>t.title),['Walk the dog','Library book'])
    assert.doesNotMatch(JSON.stringify(day),/Parent only|Private appointment|Outside event|Dentist|private memo/)
    const child=await call(sibling,'my_day',{member_id:kid.id})
    assert.deepEqual(child.events.map(e=>e.title),['Dentist'])
    assert.deepEqual(child.tasks.map(t=>t.title),['Feed the fish'])
    await call(mom,'my_day',{},403)
    await call(sibling,'item_update',{item_type:'task',id:chore.id,operation:'complete'},403)
    await call({...kid,token:randomUUID()},'my_day',{},401)
  })
  await t.test('My Day honors task version conflicts and materializes one successor across undo and retry',async()=>{
    const current=async()=>(await mine()).tasks.find(t=>t.id===chore.id)
    const change=(operation,version,status)=>call(kid,'item_update',{item_type:'task',id:chore.id,expected_updated_at:version,operation},status)
    const v=(await current()).updated_at
    await change('complete',v)
    await change('complete',v,409)
    assert.equal((await current()).status,'completed')
    await change('reopen',(await current()).updated_at)
    await change('complete',(await current()).updated_at)
    const tasks=(await mine()).tasks
    assert.equal(tasks.filter(t=>t.title==='Walk the dog'&&t.due_date===tomorrow).length,1)
    assert.equal(tasks.filter(t=>t.title==='Walk the dog'&&t.status==='completed').length,1)
  })
  await t.test('Only the student can ask for their own unassigned school ride once per revision',async()=>{
    await call(sibling,'pickup_request',rideRequest,409)
    await call(outsider,'pickup_request',rideRequest,403)
    await call(kid,'pickup_request',practice,409)
    await call(kid,'pickup_request',{...rideRequest,revision:rideRequest.revision+1},409)
    assert.equal((await call(mom,'pickup_feed')).rides.some(r=>r.id===rideRequest.id),false)
    await Promise.all([call(kid,'pickup_request',rideRequest),call(kid,'pickup_request',rideRequest)])
    assert.equal((await mine()).events.find(e=>e.id===rideRequest.id).ride_request,'requested')
    for(const parent of [mom,dad])assert.equal((await call(parent,'pickup_feed')).rides.filter(r=>r.id===rideRequest.id).length,1)
    assert.equal((await call(outsider,'pickup_feed')).rides.length,0)
    assert.equal((await sql`select id from private.pickup_alerts where event_id=${rideRequest.id}`).length,3)
    const update=(person,operation,version,driver)=>call(person,'item_update',{item_type:'event',operation,id:rideRequest.id,
      expected_revision:version,mutation_id:randomUUID(),owner_member_id:driver})
    await update(mom,'assign',rideRequest.revision,dad.id)
    await update(dad,'accept',rideRequest.revision+1)
    await call(kid,'pickup_request',rideRequest,409)
    const pickup=async()=>(await mine()).events.find(e=>e.id===rideRequest.id)
    const info=await pickup()
    assert.equal(info.driver,'ParentTwo')
    assert.equal(info.transport_status,'confirmed')
    assert.equal(info.seen_at,null)
    await call(sibling,'pickup_seen',{alert_id:info.alert_id})
    assert.equal((await pickup()).seen_at,null)
    await call(kid,'pickup_seen',{alert_id:info.alert_id})
    assert.ok((await pickup()).seen_at)
  })
  await t.test('Five different chore days, one manual family credit, retries and concurrent parent decisions',async()=>{
    const child=sibling.id
    const summaries=async()=>(await call(mom,'family_rewards')).rewards
    const wallet=async()=>(await summaries()).find(r=>r.id===child)
    const op=(who,operation,key,code=200)=>call(who,'family_credit',{child,operation,key},code)
    const assign=async(name)=>(await call(mom,'chore_create',{owner_member_id:child,due_date:today,title:name})).chore
    const mark=async (task,operation='complete')=>call(sibling,'item_update',{item_type:'task',id:task.id,operation})
    assert.equal((await wallet()).total,0)
    const request={owner_member_id:child,due_date:today,title:'Set the table',request_id:randomUUID()}
    const [{chore:first},{chore:retry}]=await Promise.all([call(mom,'chore_create',request),call(mom,'chore_create',request)])
    assert.equal(first.id,retry.id)
    await call(mom,'chore_create',{...request,title:'A different request'},409)
    const second=await assign('Water plants')
    await call(sibling,'chore_create',{title:'Self assigned',due_date:today})
    await call(mom,'chore_create',{title:'Different household',owner_member_id:outsider.id,due_date:today},400)
    await call(sibling,'item_update',{item_type:'task',id:first.id,operation:'delete'},403)
    await call(sibling,'item_update',{item_type:'task',id:first.id,operation:'edit',title:'Easy'},403)
    await mark(first)
    assert.equal((await wallet()).total,2)
    assert.equal((await wallet()).done,1)
    assert.equal((await wallet()).stars.length,0)
    await mark(second)
    assert.deepEqual((await wallet()).stars,[today])
    await mark(first,'reopen')
    assert.equal((await wallet()).stars.length,0)
    await mark(first)
    assert.deepEqual((await call(sibling,'my_day')).rewards.stars,[today])
    await op(mom,'confirm',today,409)
    await call(kid,'family_rewards',{},403)
    // Simulate four previously checked days, plus one old completion with no checkoff receipt.
    const past=await sql`insert into public.tasks(household_id,owner_member_id,creator_member_id,title,classification,
        due_at,completed_at,visibility,status)
      select ${home.id},${child},${mom.id},'Earlier day','Chore',ts,ts,'household','completed'
      from (select ((${today}::date-i+time '10:00') at time zone 'America/Los_Angeles') ts from generate_series(1,5) i) q
      returning id,(due_at at time zone 'America/Los_Angeles')::date::text as day`
    for(const task of past.slice(0,4)){
      await sql`update public.tasks set completed_at=due_at where id=${task.id}`
      await sql`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,dedupe_key,summary)
        values(${home.id},${child},'chore_checked','task',${task.id},${task.day},'Prior test checkoff')`
    }
    const stars=(await wallet()).stars
    assert.equal(stars.length,5)
    const key=stars.join(',')
    await op(sibling,'confirm',key,403)
    await op(outsider,'confirm',key,403)
    await op(dad,'confirm',[today,today,today,today,today].join(','),409)
    await Promise.all([op(mom,'confirm',key),op(dad,'confirm',key)])
    await op(mom,'confirm',key)
    const confirmed=await wallet()
    assert.equal(confirmed.unpaid.length,1)
    assert.equal(confirmed.stars.length,0)
    assert.equal(confirmed.earned_today,true)
    const receipt=confirmed.unpaid[0].id
    await op(kid,'settle',receipt,403)
    await op(mom,'settle','invalid',409)
    await Promise.all([op(mom,'settle',receipt),op(dad,'settle',receipt)])
    await mark(first,'reopen')
    await mark(first)
    assert.equal((await wallet()).settled,1)
    assert.deepEqual((await wallet()).stars,[])
    assert.equal((await wallet()).unpaid.length,0)
    assert.equal((await sql`select id from public.audit_log where entity_type='chore_rewards' and entity_id=${child}`).length,2)
  })
  if(process.env.PEPPER_PICKUP_BROWSER==='1')await t.test('My Day phone assignment, checkoff, undo, packing and parent progress',async()=>{
    const {myDayFlow}=await import('./my_day_browser.mjs')
    const days=await sql`insert into public.tasks(household_id,owner_member_id,creator_member_id,title,classification,
        due_at,completed_at,visibility,status)
      select ${home.id},${kid.id},${mom.id},'Past chore','Chore',ts,ts,'household','completed'
      from (select ((${today}::date-i+time '10:00') at time zone 'America/Los_Angeles') ts from generate_series(1,4) i) q
      returning id,(due_at at time zone 'America/Los_Angeles')::date::text as day`
    for(const task of days){
      await sql`update public.tasks set completed_at=due_at where id=${task.id}`
      await sql`insert into public.audit_log(household_id,actor_member_id,event_type,entity_type,entity_id,dedupe_key,summary)
        values(${home.id},${kid.id},'chore_checked','task',${task.id},${task.day},'Prior test checkoff')`
    }
    const [read]=await sql`insert into private.planning_source_connections(member_id,household_id,capability,subject,email,scopes,vault_secret_id,status)
      values(${mom.id},${home.id},'calendar_read',${randomUUID()},'test@example.invalid','dummy',${randomUUID()},'connected') returning id`
    const {normalizeSourceEvent}=await import('../functions/_shared/planning-sources.ts')
    const calendar={id:'track@example.invalid',timeZone:'America/Los_Angeles'}
    await sql`update private.planning_source_connections set selected_calendars=${sql.json([{...calendar,summary:'Athletics'}])} where id=${read.id}`
    const dates=await sql`select (${today}::date+i)::text as day from generate_series(0,3) i order by i`
    for(const n of [0,1,2]){
      const start={date:dates[n].day}
      const e=normalizeSourceEvent({id:'run'+n,summary:'[PEPPER TEST] Track practice',start,end:{date:dates[n+1].day},
        recurringEventId:'track',originalStartTime:start},calendar)
      await sql`insert into private.planning_source_items(connection_id,source_id,data) values(${read.id},${e.source_id},${sql.json(e)})`
    }
    await myDayFlow({mom,kid,sibling,call})
    assert.equal((await sql`select id from private.calendar_exclusions where connection_id=${read.id}`).length,0)
    await sql`delete from private.planning_source_connections where id=${read.id}`
  })
  await t.test('Family Day routines commit together, replays are stable, and requests stay with their actors',async()=>{
    const items=['Collect towels','Sort laundry'].map(title=>({title,owner_member_id:kid.id,due_date:today,request_id:randomUUID()}))
    await call(kid,'chore_batch',{items},403)
    await call(mom,'chore_batch',{items:[items[0],{...items[1],owner_member_id:outsider.id}]},400)
    assert.equal((await sql`select id from public.tasks where title='Collect towels'`).length,0)
    const batch=await call(mom,'chore_batch',{items})
    assert.deepEqual((await call(mom,'chore_batch',{items})).ids,batch.ids)
    const day=await call(kid,'my_day')
    const [swap,help]=batch.ids.map(item_id=>({item_id,version:day.tasks.find(t=>t.id===item_id).updated_at}))
    const request={...swap,kind:'swap'}
    await call(sibling,'day_request',request,409)
    await call(mom,'day_request',request,403)
    await call(kid,'day_request',request)
    await call(kid,'day_request',request)
    await call(kid,'day_request',{...help,kind:'help'})
    await call(kid,'day_request',{item_id:practice.id,version:practice.revision,kind:'change'})
    const open=async who=>(await call(who,'family_day')).requests.filter(r=>[...batch.ids,practice.id].includes(r.item_id))
    assert.equal((await open(outsider)).length,0)
    assert.equal((await open(sibling)).length,0)
    const requests=await open(dad)
    assert.equal(requests.length,3)
    const review={request_id:requests.find(r=>r.kind==='swap').id,decision:'reassigned',assigned_id:sibling.id}
    await call(kid,'day_review',review,403)
    await call(outsider,'day_review',review,403)
    await call(mom,'day_review',{...review,assigned_id:outsider.id},403)
    await Promise.all([call(mom,'day_review',review),call(dad,'day_review',review)])
    await call(mom,'day_review',{...review,decision:'declined'},409)
    assert.equal((await open(dad)).length,2)
    assert.equal((await sql`select id from public.audit_log where dedupe_key=${'swap:'+review.request_id}`).length,1)
    assert.ok((await call(sibling,'my_day')).tasks.some(t=>t.id===swap.item_id))
    await sql`update public.tasks set status='canceled',updated_at=clock_timestamp() where id=${help.item_id}`
    assert.equal((await open(mom)).length,1)
    await call(mom,'day_review',{request_id:requests.find(r=>r.kind==='help').id,decision:'seen'},409)
    assert.equal((await sql`select revision::int from public.events where id=${practice.id}`)[0].revision,practice.revision)
  })
  await t.test('Optional reminders respect quiet hours, privacy, device ownership, retry and deduplication',async()=>{
    const {sendDayReminders}=await import('../functions/_shared/day-reminders.ts')
    const {familyPush}=await import('../functions/_shared/pickup-push.ts')
    const old=(await call(kid,'family_day')).prefs
    await call(kid,'day_settings',{...old,alerts:[]})
    const token=mom.device
    await call(mom,'pickup_device',{token})
    const send=()=>sendDayReminders(sql,familyPush)
    assert.equal(await send(),0)
    const [{hour}]=await sql`select extract(hour from now() at time zone 'America/Los_Angeles')::int as hour`
    const current=await call(mom,'family_day')
    const prefs={...current.prefs,alerts:['requests'],color:'coral',quiet_start:hour,quiet_end:(hour+1)%24,favorites:['Water plants']}
    const saved=await call(mom,'day_settings',prefs)
    assert.equal(saved.registered,true)
    assert.equal(saved.prefs.color,'coral')
    assert.equal(await send(),0)
    assert.deepEqual((await call(sibling,'family_day')).prefs.favorites,[])
    await call(mom,'day_settings',prefs,409)
    await call(mom,'day_settings',{...saved.prefs,quiet_end:hour})
    rejectPush=true
    assert.equal(await send(),0)
    rejectPush=false
    await sql`update private.day_push set retry_at=now() where session_id=${mom.session_id}`
    const sends=await Promise.all([send(),send()])
    assert.equal(sends.reduce((a,b)=>a+b,0),1)
    assert.equal(pushes.at(-1),token)
    assert.equal(await send(),0)
    await call(kid,'pickup_device',{token})
    assert.equal((await call(mom,'family_day')).registered,false)
    assert.equal(await send(),0)
    const settings=(await call(kid,'family_day')).prefs
    await call(kid,'day_settings',{...settings,alerts:['activity'],quiet_start:0,quiet_end:0})
    const [lesson]=await sql`insert into public.events(household_id,title,person_slug,kind,starts_at,owner_member_id,visibility,status)
      values(${home.id},'Evening practice',${kid.slug},'event',now()+interval '20 minutes',${mom.id},'household','confirmed') returning id`
    assert.equal(await send(),1)
    assert.equal(await send(),0)
    await sql`update public.events set starts_at=now()+interval '35 minutes' where id=${lesson.id}`
    assert.equal(await send(),1)
    await sql`update public.events set status='canceled' where id=${lesson.id}`
    assert.equal(await send(),0)
    assert.equal((await sql`select 1 from pg_class where relnamespace='private'::regnamespace
      and relname in ('day_requests','day_preferences','day_push') and relrowsecurity
      and not has_table_privilege('authenticated',oid,'SELECT') and not has_table_privilege('anon',oid,'SELECT')`).length,3)
  })
  await sql`update public.member_sessions set revoked_at=now() where session_id=${dad.session_id}`
  await call(dad,'pickup_feed',{},401)
  assert.ok(connection.id)
})
test.after(async()=>{await sql.end()})
