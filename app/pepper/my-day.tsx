"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Car, Check, ChevronDown, ChevronRight, Plus, Star } from "lucide-react";
import { dateAt, dayView, packList, type Activity, type Reward, type StudentDay } from "./my-day-model";
import {AskParent,Requests,useFamilyDay} from "./family-day";
import {timeUntil} from "./family-day-model";
import s from "./my-day.module.css";

type Body = Record<string, unknown>;
type Call = (body: Body) => Promise<unknown>;

function Stars({reward}: {reward: Reward}) {
  const ready = Math.floor(reward.stars.length / 5);
  const balance = reward.unpaid.length * 5;
  return <div className={s.stars} aria-live="polite">
    <div aria-hidden="true">{[1,2,3,4,5].map(n =>
      <Star key={n} size={22} className={n<=reward.stars.length?s.gold:s.pale} />)}</div>
    <strong>{ready ? `$${ready*5} ready for parent review` : `${reward.stars.length} of 5 stars`}</strong>
    {!ready && reward.stars.length>0 && <small>{5-reward.stars.length} more for a $5 family credit</small>}
    {balance>0 && <strong>{`$${balance} family credit`}</strong>}
    {reward.settled>0 && <small>{`$${reward.settled*5} settled so far`}</small>}
    {!!reward.history?.length && <details className={s.history}><summary>Recent credits</summary>
      {reward.history.map(c=><small key={c.id}>$5 · Confirmed {dateAt(c.confirmed,"America/Los_Angeles")} · {c.settled?"Settled "+dateAt(c.settled,"America/Los_Angeles"):"Awaiting settlement"}</small>)}
    </details>}
  </div>;
}

type Review = { child: string; name: string; key: string; operation: "confirm"|"settle" };

export function FamilyChores({call, assign, version,members,openEvent,changed,children}: {
  members:{id?:string;display_name:string}[];openEvent:(id:string)=>void;changed:()=>void;children:React.ReactNode;call: Call; assign: (id?:string)=>void; version: Date|null}) {
  const feed=useFamilyDay(call,version,true);
  const [list,setList]=useState<RewardRow[]>();
  const [open,setOpen]=useState(false);
  const [error,setError]=useState("");
  const [review,setReview]=useState<Review>();
  const [busy,setBusy]=useState(false);
  const ref=useRef(call);
  const sequence=useRef(0);
  const writing=useRef(false);
  type RewardRow=Reward & {name:string};
  useEffect(()=>{ref.current=call;});
  const reload=useCallback(async (choice?: Review)=>{
    if(writing.current) return;
    writing.current=!!choice;
    const seq=++sequence.current;
    setBusy(true);
    setError("");
    setReview(undefined);
    try {
      const response=await ref.current(choice ? {action:"family_credit",child:choice.child,key:choice.key,operation:choice.operation}
        : {action:"family_rewards"}) as {rewards:RewardRow[]};
      if(!Array.isArray(response.rewards)) throw Error();
      if(seq===sequence.current) setList(response.rewards);
    } catch {
      if(seq===sequence.current) setError("Couldn’t verify rewards. Refresh before trying again.");
    } finally {
      if(choice) writing.current=false;
      if(seq===sequence.current) setBusy(false);
    }
  },[]);
  useEffect(()=>{
    const timer=setTimeout(()=>void reload(),0);
    function resume(){if(!document.hidden) void reload();}
    document.addEventListener("visibilitychange",resume);
    const every=setInterval(resume,60000);
    return ()=>{ clearInterval(every);clearTimeout(timer); document.removeEventListener("visibilitychange",resume); };
  },[open,version,reload]);
  return <section aria-label="Family chores and rewards" className={s.parent} data-color={feed.data?.prefs.color}>
    <div className={s.glance}><h2>Family at a glance</h2>
      {version && <small>Last Pepper update · {version.toLocaleTimeString([], {hour:"numeric",minute:"2-digit"})}</small>}
      {children}
      <Requests feed={feed} members={members} onOpen={openEvent} changed={changed}/>
      {!open && (error?<button type="button" onClick={()=>void reload()}>Retry chore progress</button>:
        <div className={s.progress}>{list?.map(r=><button type="button" key={r.id} onClick={()=>setOpen(true)}>
          <b>{r.name}</b> · {r.total? r.done+"/"+r.total+" chores":"No star chores"}
          {r.stars.length>=5?" · Review ★":r.unpaid.length?" · $"+r.unpaid.length*5+" credit":r.earned_today?" · ★":""}</button>)}</div>)}
    </div>
    <div className={s.bar}>
      <button type="button" className={s.link} aria-expanded={open} onClick={()=>setOpen(!open)}>
        <Star className={s.gold} size={19} />Chore rewards <ChevronDown size={16} /></button>
      <button type="button" className={s.primary} onClick={()=>assign()}><Plus size={17}/>Assign chore</button>
    </div>
    {open && <div className={s.ledger}>
      <p>One star for finishing all parent-assigned chores on their due date. Every five stars earn $5 after parent confirmation. Settle it outside Pepper.</p>
      <div className={s.bar}><small>{busy?"Checking…":"Family credits"}</small>
        <button type="button" disabled={busy} onClick={()=>void reload()}>Refresh rewards</button></div>
      {error && <p role="alert">{error}</p>}
      {!error && list?.map(r=><div className={s.record} key={r.id}>
        <div className={s.bar}>
          <h3>{r.name}</h3>
          <button type="button" onClick={()=>assign(r.id)}><Plus size={16}/>Assign to {r.name}</button>
        </div>
        <p>{r.total ? `${r.done} of ${r.total} chores done today` : "No reward chores due today"}</p>
        <Stars reward={r} />
        {!!r.stars.length && <small>{r.stars.map(day=>new Date(day+"T12:00Z").toLocaleDateString("en-US",{month:"short",day:"numeric",timeZone:"UTC"})).join(" · ")}</small>}
        {review?.child===r.id ? <div className={s.confirm}>
          <p>{review.operation==="confirm" ? `Use five stars to give ${review.name} a $5 family credit?` :
            `Have you already settled this $5 with ${review.name} outside Pepper?`}</p>
          <button type="button" className={s.primary} disabled={busy} onClick={()=>void reload(review)}>
            {review.operation==="confirm"?"Confirm $5 credit":"Yes, mark $5 settled"}</button>
          <button type="button" onClick={()=>setReview(undefined)}>Cancel</button>
        </div> : <>
          {r.stars.length>=5 && <button type="button" disabled={busy} onClick={()=>setReview({operation:"confirm",child:r.id,name:r.name,key:r.stars.slice(0,5).join(",")})}>Review five stars</button>}
          {r.unpaid.map(c=><button type="button" key={c.id} disabled={busy} onClick={()=>setReview({operation:"settle",child:r.id,name:r.name,key:c.id})}>
            Mark $5 settled · {dateAt(c.confirmed,"America/Los_Angeles")} · #{c.id}</button>)}
        </>}
      </div>)}
    </div>}
  </section>;
}

function Packing({activity,member}: {activity:Activity;member:string}) {
  const {gear,note}=packList(activity.preparation_instructions);
  const key=`pepper:packed:${member}:${activity.id}:${activity.revision}`;
  const [packed,setPacked]=useState<number[]>(()=>{
    try {
      const value=JSON.parse(localStorage.getItem(key)||"[]");
      return Array.isArray(value)?value.filter(n=>Number.isInteger(n)&&n>=0&&n<gear.length):[];
    } catch {return [];}
  });
  const [temporary,setTemporary]=useState(false);
  if(!gear.length && !note) return null;
  return <>
    {note && <p className={s.note}>{note}</p>}
    {!!gear.length && <>
      <div className={s.prep}><b>What to bring</b><small aria-live="polite">{packed.length} of {gear.length} packed</small></div>
      <div className={s.gear}>{gear.map((item,i)=><button type="button" key={i} aria-pressed={packed.includes(i)} onClick={()=>{
        const next=packed.includes(i)?packed.filter(n=>n!==i):[...packed,i];
        setPacked(next);
        try {localStorage.setItem(key,JSON.stringify(next));}catch{setTemporary(true);}
      }}><Check size={16}/>{item}</button>)}</div>
      <small>{temporary?"Checks last until you leave this screen":"Packing checks stay on this device"}</small>
    </>}
  </>;
}

function Details({activity:e,member,save,disabled,feed,past=false}: {
  feed:ReturnType<typeof useFamilyDay>;activity:Activity;member:string;save:(body:Body)=>Promise<void>;disabled:boolean;past?:boolean;
}) {
  const confirmed=e.transport_status==="confirmed" && e.driver;
  const ride=e.transport_status || e.driver || ["school_pickup","school_dropoff","transport"].includes(e.kind);
  const trip=e.kind==="school_pickup"?"pickup":e.kind==="school_dropoff"?"drop-off":"ride";
  return <>
    {ride && <div className={s.ride}>
      <Car size={23} aria-hidden="true"/>
      <div><b>{e.transport_status==="completed"?"Ride completed":confirmed?`${e.driver} confirmed your ${trip}`:
        e.driver?`${e.driver} · ${trip} not confirmed`:past?"No confirmed driver recorded":"You need a ride"}</b>
        {e.seen_at && confirmed && <small>You’ve seen this pickup plan.</small>}
        {!past && !e.driver && e.transport_status!=="completed" && <small>{e.ride_request==="requested" ? "Your parents can see the request. Waiting for a driver." :
          e.ride_request!=="ask"?"Check with a parent about your ride.":""}</small>}
      </div>
    </div>}
    {confirmed && e.alert_id && !e.seen_at &&
      <button type="button" className={s.primary} disabled={disabled} onClick={()=>void save({action:"pickup_seen",alert_id:e.alert_id})}>Got it · I’ve seen my pickup</button>}
    {!past && e.ride_request==="ask" && <button type="button" className={s.primary} disabled={disabled}
      onClick={()=>void save({action:"pickup_request",id:e.id,revision:e.revision})}>Ask a parent for a ride</button>}
    {!past && e.shared && e.revision!=null && <AskParent feed={feed} id={e.id} version={String(e.revision)} event/>}
    <Packing key={e.id+":"+e.revision} activity={e} member={member}/>
  </>;
}

export function MyDay({member,call,version,changed,showPickups,name}: {
  name:string;member:string;call:Call;version:Date|null;changed:()=>void;
  showPickups:(ids:string[])=>void;
}) {
  const feed=useFamilyDay(call,version,true);
  const [day,setDay]=useState<StudentDay>();
  const [tomorrow,setTomorrow]=useState(false);
  const [now,setNow]=useState(Date.now);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const seq=useRef(0);
  const mounted=useRef(false);
  const writing=useRef(false);
  const callbacks=useRef({call,changed});
  useEffect(()=>{callbacks.current={call,changed};});
  const reload=useCallback(async(body?:Body)=>{
    if(writing.current) return;
    const request=++seq.current;
    writing.current=!!body;
    setBusy(true);
    setError("");
    try {
      if(body) {
        const receipt=await callbacks.current.call(body) as {ok:boolean;item?:ToDoReceipt};
        if(!receipt.ok || (body.action==="item_update" && (receipt.item?.id!==body.id ||
          receipt.item?.status!==(body.operation==="complete"?"completed":"open")))) throw Error();
      }
      const result=await callbacks.current.call({action:"my_day"}) as StudentDay;
      if(!mounted.current||request!==seq.current) return;
      if(result.member_id!==member || !result.tasks || !result.events || !result.rewards) throw Error();
      setDay(result);
      setNow(Date.now());
      if(body?.action==="pickup_seen" && !result.events.some(e=>e.alert_id===body.alert_id && e.seen_at)) throw Error();
      if(body?.action==="pickup_request" && !result.events.some(e=>e.id===body.id && e.ride_request==="requested")) throw Error();
      if(body?.action==="item_update") callbacks.current.changed();
      if(body?.action==="pickup_seen") window.dispatchEvent(new Event("pepper:pickup"));
    } catch {
      if(request===seq.current) setError(body?"Couldn’t verify the change. Refresh to see what was saved.":"Couldn’t check your day. Refresh for the latest plan.");
    } finally {
      if(body) writing.current=false;
      if(request===seq.current) setBusy(false);
    }
  },[member]);
  useEffect(()=>{
    mounted.current=true;
    function resume(){ if(!document.hidden) void reload(); }
    const every=setInterval(resume,60000);
    const tick=setInterval(()=>{if(!document.hidden)setNow(Date.now());},30000);
    document.addEventListener("visibilitychange",resume);
    window.addEventListener("pageshow",resume);
    return ()=>{
      mounted.current=false;
      clearInterval(every);
      clearInterval(tick);
      document.removeEventListener("visibilitychange",resume);
      window.removeEventListener("pageshow",resume);
    };
  },[reload]);
  useEffect(()=>{
    const start=setTimeout(()=>void reload(),0);
    return ()=>clearTimeout(start);
  },[reload,version]);
  const expired=day && day.today!==dateAt(now,day.zone);
  useEffect(()=>{
    if (!day || expired || error) return;
    const {next}=dayView(day,tomorrow,now);
    if (!next?.alert_id) return;
    showPickups([next.alert_id]);
    return ()=>showPickups([]);
  },[day,tomorrow,now,showPickups,expired,error]);
  useEffect(()=>{
    if(!expired) return;
    const timer=setTimeout(()=>{ setTomorrow(false); void reload(); },0);
    return ()=>clearTimeout(timer);
  },[expired,reload]);
  const disabled=busy||!!error;
  const failure=error && <p role="alert" className={s.error}>{error} <button type="button" onClick={()=>void reload()}>Refresh My Day</button></p>;
  if(!day||expired) return <div className={s.day}>{failure||<p role="status">Checking your day…</p>}</div>;
  const {label,next,later,earlier,tasks}=dayView(day,tomorrow,now);
  const done=tasks.filter(t=>t.status==="completed").length;
  const clock=(date:string)=>new Date(date).toLocaleTimeString("en-US",{hour:"numeric",minute:"2-digit",timeZone:day.zone});
  const time=(e:Activity)=>clock(e.starts_at)+(e.ends_at?" – "+clock(e.ends_at):"");
  const details={member,save:reload,disabled,feed};
  const list=(name:string,items:Activity[],past=false)=>!!items.length && <section className={s.group}>
    <h2>{name}</h2>
    <div className={s.list}>{items.map(e=><details key={e.id+":"+e.revision}>
      <summary><time>{clock(e.starts_at)}</time><span>{e.title}
        <small>{[e.status==="tentative"?"Tentative":"",e.location,e.driver?e.driver+(e.transport_status==="confirmed"?" confirmed":" · unconfirmed"):e.ride_request?"Ride needed":""].filter(Boolean).join(" · ")}</small>
      </span><ChevronDown size={16}/></summary>
      <div className={s.details}><b>{time(e)}</b><Details {...details} activity={e} past={past}/></div>
    </details>)}</div>
  </section>;
  const ahead=dayView(day,true,now);
  const peek=!tomorrow && ahead.next;
  const evening=Number(new Intl.DateTimeFormat("en-US",{hour:"numeric",hourCycle:"h23",timeZone:day.zone}).format(now))>=17;
  const tomorrowLink=!tomorrow && (peek || ahead.tasks.length>0) ? <button type="button" className={s.peek} onClick={()=>{setTomorrow(true);window.scrollTo(0,0);}}>
    <span><small>Tomorrow · {ahead.tasks.length} {ahead.tasks.length===1?"task":"tasks"}</small>
      {peek?clock(peek.starts_at)+" · "+peek.title:"See tomorrow’s list"}</span><ChevronRight size={18}/></button>:null;
  const reward=day.rewards;
  return <section className={s.day} aria-label="My Day" aria-busy={busy} data-color={feed.data?.prefs.color}>
    <div className={s.bar}><strong>{name}’s day</strong><button className={s.refresh} type="button" disabled={busy}
      onClick={()=>{void reload();void feed.run();}}>Refresh</button></div>
    <div className={s.switcher}>{["Today","Tomorrow"].map((name,i)=>
      <button type="button" key={name} aria-pressed={tomorrow===!!i} onClick={()=>setTomorrow(!!i)}>{name}</button>)}</div>
    {failure}{feed.failure}
    {feed.data?.requests.some(r=>r.decision==="reassigned") && <small>A parent approved a chore swap in the last two days.</small>}
    <section className={s.feature} key={next?.id||label}>
      <svg className={s.scene} viewBox="0 0 155 104" aria-hidden="true"><circle cx="115" cy="33" r="18" fill="#f39b87"/><path fill="#bdc4f7" d="M5 87Q43 76 77 59T155 47V99H5Z"/><path fill="#a6d6c9" d="M0 98Q45 74 86 75T155 57V104H0Z"/><path fill="#68a899" d="M64 104Q86 80 155 78V104Z"/><path d="M81 95l9-51 8 51m19 0 7-32 7 32" fill="#518d84"/><path d="M47 31q5-3 8 2 2-5 7-4m-36 9q3-2 6 1 0-3 4-3" strokeWidth="1.6" stroke="#6371ad" fill="none" strokeLinecap="round"/></svg>
      <div className={s.eyebrow}>{label}</div>
      <h1>{next?.title || (tasks.length>done?"Time for your list":"A little breathing room")}</h1>
      {next ? <>
        <p className={s.where}>{next.status==="tentative"?"Tentative · ":!tomorrow && Date.parse(next.starts_at)<=now?"Now · ":tomorrow?"First up · ":"Up next · "}
          <b>{time(next)}</b>{next.location && " · "+next.location}</p>
        {!tomorrow && <strong className={s.countdown}>{timeUntil(next.starts_at,now)}</strong>}
        <Details {...details} activity={next}/>
      </> : <p className={s.where}>No {tomorrow?"":"more "}timed activities assigned to you in Pepper.</p>}
    </section>
    {evening && tomorrowLink}
    <div className={s.columns}>
      <div>
        <section className={s.group}>
          <div className={s.bar}><h2>My tasks</h2><small aria-live="polite">{done} of {tasks.length} done</small></div>
          <div className={s.list}>
            {tasks.map(t=>{
              const complete=t.status==="completed";
              return <div key={t.id}><button type="button" className={s.task} role="checkbox" aria-checked={complete}
                disabled={disabled || !!t.pause || (tomorrow && t.chore)} onClick={()=>void reload({action:"item_update",id:t.id,item_type:"task",
                  expected_updated_at:t.updated_at,operation:complete?"reopen":"complete"})}>
                <i><Check size={17}/></i>
                <span><b>{t.title}</b><small>{reward.today_ids.includes(t.id)?"★ Star chore":t.chore?"Chore":"Task"} · {complete?"Done · Tap to undo":
                  t.pause? t.pause+" · Ask a parent":!t.due_date?"No due date":t.due_date<day.today?"Overdue":tomorrow?(t.chore?"Check off tomorrow":"Due tomorrow"):"Due today"}</small></span>
              </button>
              {!complete && t.shared && <div className={s.taskActions}><AskParent feed={feed} id={t.id} version={t.updated_at} chore={t.chore}/></div>}
              </div>;
            })}
            {!tasks.length && <p className={s.empty}>No tasks assigned for {tomorrow?"tomorrow":"today"}.</p>}
          </div>
        </section>
        {!tomorrow && <section className={s.reward} data-earned={reward.earned_today}>
          <div className={s.bar}><h2>My stars</h2><strong>{reward.earned_today?"Star earned!":reward.total?`${reward.done}/${reward.total} chores`:"No star chores due"}</strong></div>
          <Stars reward={reward}/>
          <p>Finish all of today’s ★ chores for one star. Five stars earn a $5 family credit after a parent confirms.</p>
        </section>}
      </div>
      <div>
        {list(tomorrow?"Later tomorrow":"Later today",later)}
        {list("Earlier today",earlier,true)}
        {!evening && tomorrowLink}
      </div>
    </div>
  </section>;
}
type ToDoReceipt={id:string;status:string};
