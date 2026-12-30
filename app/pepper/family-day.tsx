"use client";

import {useCallback,useEffect,useRef,useState} from "react";
import {ArrowRightLeft,Check,ChevronRight,HandHeart,Clock3} from "lucide-react";
import {routineRows} from "./family-day-model";
import s from "./family-day.module.css";

type Body=Record<string,unknown>;
type Call=(b:Body)=>Promise<unknown>;
type Person={id?:string;display_name:string};
type Prefs={color:string;version:string;alerts:string[];quiet_start:number;quiet_end:number;favorites:string[]};
type Ask={id:string;item_id:string;version:string;kind:"help"|"change"|"swap";decision?:string;member_id:string;display_name:string;due?:string;title:string};
type Summary={prefs:Prefs;requests:Ask[];registered:boolean;ok:true};
const names={help:"Needs help",swap:"Chore swap",change:"Schedule change"};
const colors={periwinkle:"Periwinkle",sea:"Sea green",lavender:"Lavender",coral:"Coral"};
const alerts={activity:"Upcoming activities · within 45 minutes",requests:"Family requests",chores:"Chores left after 4 PM",star:"Star earned"};
const hours=Array.from({length:24},(_,i)=><option key={i} value={i}>{i%12||12} {i<12?"AM":"PM"}</option>);

export function useFamilyDay(call:Call,version?:Date|null,live=false){
  const [data,setData]=useState<Summary>();
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const pending=useRef(false);
  const sequence=useRef(0);
  const current=useRef(call);
  useEffect(()=>{current.current=call;});
  const run=useCallback(async (b:Body={action:"family_day"})=>{
    if(pending.current)return;
    const id=++sequence.current;
    pending.current=b.action!=="family_day";
    if(b.action!=="family_day")setBusy(true);
    try{
      const updated=await current.current(b) as Summary;
      if(id!==sequence.current)return;
      if(!updated?.ok||!updated.prefs||!Array.isArray(updated.requests))throw Error();
      setData(updated);setError("");
      return updated;
    }catch{
      if(id===sequence.current)setError("Couldn’t verify this update. Refresh before trying again.");
    }finally{if(id===sequence.current){pending.current=false;setBusy(false);}}
  },[]);
  useEffect(()=>{
    const check=()=>{if(!document.hidden)void run();};
    const timer=setTimeout(check,0);
    const interval=live?setInterval(check,60000):undefined;
    document.addEventListener("visibilitychange",check);
    window.addEventListener("pepper:pickup",check);
    window.addEventListener("pepper:pickup-registration",check);
    return ()=>{clearTimeout(timer);clearInterval(interval);document.removeEventListener("visibilitychange",check);window.removeEventListener("pepper:pickup",check);window.removeEventListener("pepper:pickup-registration",check);};
  },[run,version,live]);
  const failure=error && <p role="alert" className={s.error}>{error} <button type="button" onClick={()=>void run()}>Refresh</button></p>;
  return {data,run,busy,failure};
}
type Feed=ReturnType<typeof useFamilyDay>;

export function DaySettings({call,adult}:{call:Call;adult:boolean}){
  const {data,run,failure,busy}=useFamilyDay(call);
  const [edit,setEdit]=useState<Prefs>();
  const [saved,setSaved]=useState(false);
  const p=edit||data?.prefs;
  const update=(patch:Partial<Prefs>)=>{if(p){setSaved(false);setEdit({...p,...patch});}};
  return <details className={s.controls}>
    <summary>My colors & reminders</summary>
    {failure}
    {p && <fieldset disabled={busy}>
      <legend>Choose your Today accent</legend>
      <div className={s.row}>{Object.entries(colors).map(([color,label])=><button type="button" key={color}
        className={s.swatch} data-color={color} aria-pressed={p.color===color} onClick={()=>update({color})}>
        {color===p.color && <Check size={15}/>}{label}</button>)}</div>
      <h3>Optional iPhone reminders</h3>
      <p>{data?.registered?"This device is registered.":"On your iPhone, tap Enable iPhone alerts under School pickups first."} These use the school check cycle. Times are approximate and checks can pause. Existing pickup alerts are separate.</p>
      {Object.entries(alerts).filter(([key])=>!adult||["activity","requests"].includes(key)).map(([key,label])=>
        <label key={key}><input type="checkbox" checked={p.alerts.includes(key)} onChange={e=>update({
          alerts:e.target.checked?[...p.alerts,key]:p.alerts.filter(k=>k!==key)})}/>{label}</label>)}
      <p>Quiet hours · Pacific · {p.quiet_start===p.quiet_end?"off":"optional reminders only"}</p>
      <div className={s.row}>{(["quiet_start","quiet_end"] as const).map((key,i)=>
        <label key={key}>{i?"Until":"From"}<select value={p[key]} onChange={e=>update({[key]:+e.target.value})}>{hours}</select></label>)}</div>
      <button className={s.primary} type="button" disabled={!edit} onClick={async()=>{
        if(await run({...p,action:"day_settings"})){setSaved(true);setEdit(undefined);}
        else setEdit(undefined);
      }}>{busy?"Saving…":"Save my settings"}</button>
      {saved && <p role="status">Saved for your profile.</p>}
    </fieldset>}
  </details>;
}

export function AskParent({feed,id,version,chore=false,event=false}:{feed:Feed;id:string;version:string;chore?:boolean;event?:boolean}){
  if(!feed.data)return null;
  const previous=feed.data.requests.find(r=>r.item_id===id && r.version===version);
  if(previous)return <small className={s.note} role="status">{names[previous.kind]} · {previous.decision==="seen"?(previous.kind==="help"?"A parent offered to help":"Reviewed by a parent"):
    previous.decision==="declined"?"Parent kept the current plan":previous.decision==="reassigned"?"Reassigned":"Waiting for a parent"}</small>;
  const ask=(kind:string)=>void feed.run({action:"day_request",item_id:id,version,kind});
  return <div className={s.ask}>
    <button type="button" disabled={feed.busy} onClick={()=>ask(event?"change":"help")}>
      {event?<Clock3 size={15}/>:<HandHeart size={15}/>}{event?"Request a change":"Need help"}</button>
    {chore && <button type="button" disabled={feed.busy} onClick={()=>ask("swap")}><ArrowRightLeft size={15}/>Ask to swap</button>}
  </div>;
}

export function Requests({feed,members,onOpen,changed}:{feed:Feed;members:Person[];onOpen:(id:string)=>void;changed:()=>void}){
  const [targets,setTargets]=useState<Record<string,string>>({});
  const [notice,setNotice]=useState("");
  const decide=async(r:Ask,decision:string)=>{
    setNotice("");
    if(await feed.run({action:"day_review",request_id:r.id,decision,assigned_id:targets[r.id]})){
      setNotice(decision==="reassigned"?"Chore reassigned.":decision==="seen"?r.kind==="help"?"You offered to help.":"Reviewed. No schedule change was made.":"Current plan kept.");
      changed();
    }
  };
  return <>{feed.failure}{notice && <small role="status">{notice}</small>}
    {feed.data?.requests.map(r=><div key={r.id} className={s.request}>
      <strong>{r.display_name} · {names[r.kind]}</strong>
      <p>{r.title}</p>
      {r.due && <small>{new Date(r.due).toLocaleString("en-US",{timeZone:"America/Los_Angeles",dateStyle:"medium",timeStyle:r.kind==="change"?"short":undefined})}</small>}
      <div className={s.row}>
        {r.kind==="swap"?<>
          <select aria-label="New chore owner" value={targets[r.id]||""} onChange={e=>setTargets({...targets,[r.id]:e.target.value})}>
            <option value="">Choose a new owner</option>
            {members.filter(m=>m.id&&m.id!==r.member_id).map(m=><option key={m.id} value={m.id}>{m.display_name}</option>)}
          </select>
          <button type="button" disabled={feed.busy||!targets[r.id]} onClick={()=>void decide(r,"reassigned")}>Reassign</button>
        </>:<>
          {r.kind==="change" && <button type="button" onClick={()=>onOpen(r.item_id)}>Open event <ChevronRight size={16}/></button>}
          <button type="button" disabled={feed.busy} onClick={()=>void decide(r,"seen")}>{r.kind==="change"?"Mark reviewed":"I’ll help"}</button>
        </>}
        <button type="button" disabled={feed.busy} onClick={()=>void decide(r,"declined")}>Keep as is</button>
      </div>
    </div>)}
  </>;
}

export function Routine({members,call,owner,date,name,choose,saved,toggle,saving}:{toggle:(open:boolean)=>void;saving:(busy:boolean)=>void;members:Person[];call:Call;owner:string;date:string;name:string;choose:(s:string)=>void;saved:()=>void}){
  const {data,run,busy,failure}=useFamilyDay(call);
  const [more,setMore]=useState("");
  const [second,setSecond]=useState("");
  const [pattern,setPattern]=useState("once");
  const [sending,setSending]=useState(false);
  const [error,setError]=useState("");
  const lock=useRef(false);
  const retry=useRef<{key:string;items:Body[]}|null>(null);
  const p=data?.prefs;
  const favorite=p?.favorites.includes(name.trim());
  const rows=routineRows(name+"\n"+more,date,owner,second,pattern);
  async function submit(){
    if(!rows.length||lock.current)return;
    lock.current=true;saving(true);setSending(true);setError("");
    const key=JSON.stringify(rows);
    if(retry.current?.key!==key)retry.current={key,items:rows.map(row=>({...row,request_id:crypto.randomUUID()}))};
    try{
      const response=await call({action:"chore_batch",items:retry.current.items}) as {ok:boolean;ids:string[]};
      if(!response.ok||response.ids.length!==rows.length)throw Error();
      saved();
    }catch{setError("Couldn’t confirm the routine. Retry this same list to check it safely.");}
    finally{lock.current=false;saving(false);setSending(false);}
  }
  return <details className={s.controls} onToggle={e=>toggle(e.currentTarget.open)}>
    <summary>Favorites & group assignments</summary>
    {failure}
    <fieldset disabled={busy||sending}>
      <legend>My favorite chores</legend>
      <p>Pick a favorite or add a group. Close this section for a single chore.</p>
      <div className={s.row}>
        {p?.favorites.map(f=><button key={f} type="button" onClick={()=>choose(f)}>{f}</button>)}
        {p && <button type="button" disabled={!name.trim()||(!favorite&&p.favorites.length>=10)}
          onClick={()=>void run({...p,action:"day_settings",favorites:favorite?p.favorites.filter(f=>f!==name.trim()):[...p.favorites,name.trim()]})}>
          {favorite?"Remove favorite":"Save as favorite"}</button>}
      </div>
      <label>More chores · one per line<textarea rows={2} value={more} maxLength={1500} onChange={e=>setMore(e.target.value)}/></label>
      <label>Schedule · seven days from due date
        <select value={pattern} onChange={e=>setPattern(e.target.value)}><option value="once">Due date only</option>
          <option value="weekday">Weekdays</option><option value="weekend">Weekend</option><option value="daily">Every day</option></select></label>
      <label>Alternate chores with<select value={second} onChange={e=>setSecond(e.target.value)}>
        <option value="">No rotation</option>
        {members.filter(m=>m.id&&m.id!==owner).map(m=><option key={m.id} value={m.id}>{m.display_name}</option>)}
      </select></label>
      {rows.length?<details><summary>Preview {rows.length} assignments</summary>
        {rows.map((r,i)=><p key={i}>{r.due_date.slice(5)} · {members.find(m=>m.id===r.owner_member_id)?.display_name} · {r.title}</p>)}
      </details>:<p>Pick an owner and due date. Use up to 30 assignments, 240 characters each.</p>}
      {error && <p role="alert">{error}</p>}
      <button type="button" className={s.primary} disabled={!rows.length} onClick={()=>void submit()}>
        {sending?"Assigning…":"Assign group · "+rows.length}</button>
    </fieldset>
  </details>;
}
