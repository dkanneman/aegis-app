import type postgres from 'npm:postgres@3.4.7'
type Sql = ReturnType<typeof postgres>

export async function pickupDevice(sql:Sql, session:string, token:unknown) {
  if(typeof token!=='string'||!/^[0-9a-f]{32,256}$/.test(token))return {ok:false,error:'Invalid Apple device registration.'}
  await sql.begin(async tx=>{
    // Pending alerts for another login must never follow a device across users.
    await tx`delete from private.pickup_devices where token=${token} and session_id<>${session}`
    await tx`insert into private.pickup_devices(token,session_id) values(${token},${session}) on conflict do nothing`
  })
  return {ok:true,configured:Boolean(configuration())}
}

function configuration(){
  const pem=Deno.env.get('PEPPER_APNS_KEY'),kid=Deno.env.get('PEPPER_APNS_KEY_ID')
  if(!pem||!kid)return null
  return {pem:pem.replaceAll('\\n','\n'),kid}
}

let cached:{jwt:string;until:number;kid:string}|undefined
async function authorization(config:{pem:string;kid:string}){
  if(cached?.kid===config.kid && cached.until>Date.now())return cached.jwt
  const {SignJWT,importPKCS8}=await import('npm:jose@6.1.3')
  const key=await importPKCS8(config.pem,'ES256')
  const jwt=await new SignJWT({}).setProtectedHeader({alg:'ES256',kid:config.kid})
    .setIssuer('6H88BCZW6P').setIssuedAt().sign(key)
  cached={jwt,until:Date.now()+45*60000,kid:config.kid}
  return jwt
}

// A push is only a hint to fetch the current authorized feed. Never include
// school, child, email, time, driver or event data in the lock-screen payload.
export async function sendPickupAlerts(sql:Sql,household?:string) {
  const config=configuration()
  if(!config)return {configured:false,accepted:0}
  const jwt=await authorization(config)
  const pending=await sql`
    with due as (
      select p.alert_id,p.token from private.pickup_push p
      join private.pickup_alerts a on a.id=p.alert_id
      join private.pickup_devices d on d.token=p.token
      join public.member_sessions s on s.session_id=d.session_id and s.member_id=a.recipient_id
      join public.household_members m on s.member_id=m.id
      left join public.events e on e.id=a.event_id and e.household_id=m.household_id
      left join private.school_notices n on n.id=a.notice_id
      left join private.planning_source_connections c on c.id=n.connection_id and c.household_id=m.household_id and c.member_id=m.id
      where p.accepted_at is null and p.attempts<5 and p.retry_at<=now() and a.seen_at is null
        and a.created_at>now()-interval '1 day' and s.revoked_at is null and s.expires_at>now() and m.active and m.removed_at is null
        and (${household||null}::uuid is null or m.household_id=${household||null}::uuid)
        and ((e.id is not null and e.kind='school_pickup' and e.visibility='household' and e.deleted_at is null
          and (m.role in ('adult_admin','adult') or m.slug=e.person_slug)
          and exists(select 1 from public.household_members s where s.slug=e.person_slug and s.household_id=e.household_id and s.active and s.removed_at is null)
          and not exists(select from private.pickup_alerts newer where newer.event_id=e.id and newer.recipient_id=m.id and newer.revision>a.revision))
          or (c.id is not null and c.status<>'disconnected' and n.decision is null and m.role in ('adult_admin','adult')))
      order by p.retry_at limit 20 for update of p skip locked
    )
    update private.pickup_push p set attempts=attempts+1,retry_at=now()+interval '1 minute'*(1<<attempts)
      from due where p.alert_id=due.alert_id and p.token=due.token returning p.alert_id,p.token`
  let accepted=0
  await Promise.all(pending.map(async row=>{
    const result=await fetch('https://api.push.apple.com/3/device/'+row.token,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(4500),
      headers:{authorization:'bearer '+jwt,'apns-topic':'com.dkanneman.pepper','apns-push-type':'alert',
        'apns-collapse-id':row.alert_id,'apns-expiration':String(Math.floor(Date.now()/1000)+3600)},
      body:JSON.stringify({aps:{alert:{title:'Pepper',body:'School pickup update. Open Pepper to review.'},sound:'default'}})
    }).catch(()=>null)
    if(result?.status===200){
      await sql`update private.pickup_push set accepted_at=now() where alert_id=${row.alert_id} and token=${row.token}`
      accepted++
    }else if(result?.status===410){
      await sql`delete from private.pickup_devices where token=${row.token}`
    }
  }))
  return {configured:true,accepted}
}

export async function familyPush(token:string,id:string,body:string) {
  const config=configuration()
  if(!config)return 0
  const jwt=await authorization(config)
  const result=await fetch('https://api.push.apple.com/3/device/'+token,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(4500),
    headers:{authorization:'bearer '+jwt,'apns-topic':'com.dkanneman.pepper','apns-push-type':'alert',
      'apns-collapse-id':id,'apns-expiration':'0'},
    body:JSON.stringify({aps:{alert:{title:'Pepper',body},sound:'default'}})
  }).catch(()=>null)
  return result?.status||0
}
