import type postgres from 'npm:postgres@3.4.7'
import {sourceItems,hashSource} from '../_shared/planning-source-runtime.ts'

type Member = {id:string; household_id:string; session_id:string; role:string}
function fail(status:number, message:string): never {
  throw Object.assign(new Error(message),{status})
}

// Only the connected member can hide or restore their read-only imports. Never
// send a calendar mutation or accept a calendar, series or cutoff from the UI.
export async function calendarVisibility(sql:ReturnType<typeof postgres>, member:Member, body:Record<string,unknown>) {
  if (!['adult_admin','adult','teen'].includes(member.role)) fail(403,'Unavailable for this profile.')
  return sql.begin(async tx=>{
    const [connection]=await tx`select c.id,c.selected_calendars from private.planning_source_connections c
      join public.household_members m on m.id=c.member_id and m.household_id=c.household_id
      join public.member_sessions s on s.member_id=m.id
      where c.member_id=${member.id} and c.household_id=${member.household_id}
        and c.capability='calendar_read' and c.status<>'disconnected'
        and s.session_id=${member.session_id} and s.revoked_at is null and s.expires_at>now()
        and m.role=${member.role} and m.active and m.removed_at is null
      for update of c for share of m,s`
    if (!connection) fail(404,'Check your calendar connection and refresh.')
    const calendarName=(id:string)=>connection.selected_calendars
      .find((c:{id:string})=>c.id===id)?.summary || null
    // A Pepper-owned event can also be present in the read cache. Its
    // canonical copy must continue to use the normal edit/cancel workflow.
    const canonical=await tx`select external_calendar_id,external_event_id from public.events
      where household_id=${member.household_id} and deleted_at is null and status not in ('canceled','completed')
        and external_calendar_id is not null and external_event_id is not null
        and (visibility='household' or owner_member_id=${member.id} or person_slug=(
          select slug from public.household_members where id=${member.id}))`
    const owned=new Set(canonical.map(r=>`source:${r.external_calendar_id}:${r.external_event_id}`))
    if (body.operation==='list') {
      const {events}=await sourceItems(tx,member)
      const upcoming=events.filter(e=>!owned.has(e.id) && Date.parse(e.ends_at)>Date.now())
        .sort((a,b)=>a.starts_at.localeCompare(b.starts_at))
        .map(e=>({id:e.id,title:e.title,starts_at:e.starts_at,all_day:e.all_day,calendar:calendarName(e.external_calendar_id)}))
      // A series can outlive the original occurrence in the rolling cache.
      const hidden=await tx`select h.id,h.starts_at,h.all_day,h.calendar_id,h.series_id is not null as future,display.title
        from private.calendar_exclusions h
        left join lateral (
          select i.data->>'title' as title from private.planning_source_items i
          where i.connection_id=h.connection_id and i.data->>'external_calendar_id'=h.calendar_id
            and (i.data->>'external_event_id'=h.event_id or i.data->>'series_id'=h.series_id)
          order by (i.data->>'external_event_id'=h.event_id) desc, i.data->>'starts_at' limit 1
        ) display on true
        where h.connection_id=${connection.id} order by h.starts_at desc`
      return {ok:true,upcoming,hidden:hidden.map(({calendar_id,...item})=>({...item,calendar:calendarName(calendar_id)}))}
    }
    if (body.operation==='restore') {
      const [restored]=await tx`delete from private.calendar_exclusions
        where connection_id=${connection.id} and id::text=${String(body.rule_id)} returning id`
      if (!restored) fail(404,'That choice is no longer available. Reload hidden events.')
      return {ok:true}
    }
    if (!['preview','hide'].includes(String(body.operation))) fail(400,'Choose a calendar action.')
    const eventId=String(body.event_id)
    if (owned.has(eventId)) fail(409,'Open the original item in Pepper to change it.')
    const [row]=await tx`select data from private.planning_source_items
      where connection_id=${connection.id} and source_id=${eventId.slice(7)}
        and data->>'id'=${eventId} and data->>'source'='google_read'`
    const e=row?.data
    if (!e?.external_calendar_id || !e.external_event_id || eventId!==`source:${e.external_calendar_id}:${e.external_event_id}`)
      fail(404,'This event is no longer in your selected calendars. Refresh and try again.')
    const recurring=Boolean(e.series_id && e.original_slot)
    const revision=await hashSource(JSON.stringify([connection.id,eventId,e.starts_at,e.ends_at,e.title,e.series_id,e.original_slot]))
    if (body.operation==='preview') return {ok:true,event:{
      id:eventId,title:e.title,calendar:calendarName(e.external_calendar_id),starts_at:e.starts_at,all_day:e.all_day,can_hide_future:recurring,revision,
    }}
    const future=body.scope==='future'
    if (!future && body.scope!=='one') fail(400,'Choose which dates to hide.')
    if (future && !recurring) fail(409,'Sync your calendar to check for a recurring series.')
    if (body.revision!==revision) fail(409,'The event changed. Close and reopen it to check the date.')
    const [saved]=await tx`insert into private.calendar_exclusions as h
      (connection_id,calendar_id,event_id,starts_at,all_day,series_id,from_occurrence)
      values (${connection.id},${e.external_calendar_id},${e.external_event_id},${e.starts_at},${Boolean(e.all_day)},
        ${future?e.series_id:null},${future?e.original_slot:null})
      on conflict(connection_id,calendar_id,event_id) do update set event_id=excluded.event_id
      where h.series_id is not distinct from excluded.series_id and h.from_occurrence is not distinct from excluded.from_occurrence
      returning id`
    if (!saved) fail(409,'A different choice was saved. Check hidden events in Connections.')
    return {ok:true}
  })
}
