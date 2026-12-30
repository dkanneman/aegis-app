"use client";

import { useEffect, useState, useRef } from "react";
import { Bell, CalendarClock, Check, ExternalLink, RefreshCw, X } from "lucide-react";
import styles from "./school-pickups.module.css";
import type { PrivateSource } from "./private-sources";

type Person = { id: string; display_name: string };
type Notice = {
  id: string; subject: string; sender: string; source_url: string; received_at: string;
  hint: { student_id: string | null; date: string | null; time: string | null };
};
type Preview = {
  student: string; school: string; previous: string; previous_driver?: string;
  pickup: string; driver: string; location: string; zone: string; busy: boolean;
};
type Ride = {
  id: string; alert_id: string; revision: number; student: string; driver_id: string | null;
  driver: string | null; transport_status: string; seen_at: string | null; starts_at: string;
  location: string | null; status: string; zone?: string | null;
  recipients?: Array<{name: string; acknowledged: boolean; driver_confirmed: boolean}> | null;
};
type Feed = { notices: Notice[]; rides: Ride[]; drivers: Person[]; students: Person[] };
type Request = Record<string, unknown>;
type Result = {ok: boolean; version?: string; preview?: Preview; checked?: boolean};
type Call = (request: Request) => Promise<Result>;
type Run = (request: Request) => Promise<Result | undefined>;

type PickupWindow = Window & { webkit?: { messageHandlers?: {
  pepperPickups?: { postMessage: (action: string) => void };
}}};

function bridge() {
  return (window as PickupWindow).webkit?.messageHandlers?.pepperPickups;
}

export function PickupSettings({ native, canScan, call, source, reload }: {
  native: boolean; canScan: boolean; call: Call; source?: PrivateSource; reload: () => Promise<unknown>;
}) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const result = (e: Event) => setMessage((e as CustomEvent<string>).detail);
    window.addEventListener("pepper:pickup-registration",result);
    return () => window.removeEventListener("pepper:pickup-registration",result);
  }, []);
  if (!native && !canScan) return null;
  const reconnect = source?.status === "reconnect_required";
  const unverified = Boolean(source?.school_attempted_at && (!source.school_checked_at ||
    Date.parse(source.school_attempted_at) > Date.parse(source.school_checked_at)));
  return <section className={styles.panel}>
    <h2>School pickups</h2>
    {canScan && <p>Only you see school emails. Review changes in Today before sharing a pickup.
      <br />Last successful school check · {source?.school_checked_at ? when(source.school_checked_at) : "Not yet verified"}
    </p>}
    {canScan && reconnect && <p role="alert">School checks paused. <a href="#source-gmail">Reconnect under Your email</a> to resume.</p>}
    {canScan && !busy && !reconnect && unverified && <p role="alert">The latest school check hasn’t finished successfully. Check Gmail directly or retry.</p>}
    <div>
      {native && <button type="button" onClick={() => {
        if (bridge()) bridge()?.postMessage("enable");
        else setMessage("This version supports in-app pickup updates only.");
      }}><Bell size={16} /> Enable iPhone alerts</button>}
      {canScan && !reconnect && <button type="button" disabled={busy} onClick={async () => {
        setBusy(true);
        try {
          const result = await call({ action:"school_scan" });
          setMessage(result.checked ? "School search finished. Review pending notices in Today." : "Check Gmail access and the student's school profile.");
          window.dispatchEvent(new Event("pepper:pickup"));
          await reload();
        } catch (cause) {
          setMessage(cause instanceof Error ? cause.message : "Search failed. Check school email directly.");
          await reload();
        } finally { setBusy(false); }
      }}><RefreshCw size={16} /> {busy ? "Checking…" : "Check school email"}</button>}
      {canScan && (source?.school_checks_available || source?.school_auto_check) && <button type="button" disabled={busy} aria-pressed={Boolean(source?.school_auto_check)} onClick={async () => {
        setBusy(true);
        try {
          await call({action:"school_auto_check", enabled:!source?.school_auto_check});
          setMessage(source?.school_auto_check ? "Automatic checks turned off." : "Automatic checks requested. Check the last school check time for coverage.");
          await reload();
        } catch (cause) {
          setMessage(cause instanceof Error ? cause.message : "Couldn’t change school checks.");
        } finally { setBusy(false); }
      }}>{source?.school_auto_check ? "Stop automatic school checks" : "Allow automatic school checks"}</button>}
    </div>
    {canScan && !source?.school_checks_available && <p>Automatic checks are off. Tap Check school email to look for changes.</p>}
    {message && <p role="status">{message}</p>}
  </section>;
}

function when(value: string, zone = "America/Los_Angeles") {
  return new Intl.DateTimeFormat("en-US", {
    month: "short", day: "numeric", weekday: "short", timeZone: zone,
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(new Date(value));
}

function People({ label, people, value, select }: {
  label: string; people: Person[]; value: string; select: (s: string) => void;
}) {
  return <label>{label}
    <select value={value} onChange={e => select(e.target.value)}>
      <option value="">Choose {label.toLowerCase()}</option>
      {people.map(person => <option key={person.id} value={person.id}>{person.display_name}</option>)}
    </select>
  </label>;
}

function Review({ notice, feed, run }: { notice: Notice; feed: Feed; run: Run }) {
  const [student, setStudent] = useState(notice.hint.student_id || "");
  const [date, setDate] = useState(notice.hint.date || "");
  const [time, setTime] = useState(notice.hint.time || "");
  const [driver, setDriver] = useState("");
  const [review, setReview] = useState<{ preview: Preview; version: string }>();
  const values = { notice_id: notice.id, student_id: student, date, time, driver_id: driver };
  const preview = review?.preview;
  return <article>
    <strong><CalendarClock size={18} /> School change · Private review</strong>
    <h3>{notice.subject || "Possible dismissal change"}</h3>
    <p>{notice.sender} · {when(notice.received_at)}</p>
    <a href={notice.source_url} target="_blank" rel="noopener noreferrer">Read original email <ExternalLink size={14} /></a>
    {preview ? <>
      <h3>{preview.student} · {preview.school}</h3>
      <p>Previous pickup · {when(preview.previous, preview.zone)}{preview.previous_driver && " · "+preview.previous_driver}</p>
      <p><b>New pickup · {when(preview.pickup, preview.zone)}</b><br />{preview.location}</p>
      {preview.busy && <p role="alert">{preview.driver} has another shared commitment at pickup.</p>}
      <p>Share the change with the family and ask {preview.driver} to confirm. The email stays private.</p>
      <div>
        <button type="button" className={styles.primary} onClick={() => void run({ action: "school_apply", ...values, version: review.version })}>
          Update pickup and ask {preview.driver}
        </button>
        <button type="button" onClick={() => setReview(undefined)}>Go back</button>
      </div>
    </> : <>
      <div className={styles.fields}>
        <People label="Student" people={feed.students} value={student} select={setStudent} />
        <People label="Driver" people={feed.drivers} value={driver} select={setDriver} />
        <label>School date<input type="date" value={date} onChange={e => setDate(e.target.value)} /></label>
        <label>Dismissal time<input type="time" value={time} onChange={e => setTime(e.target.value)} /></label>
      </div>
      <div>
        <button type="button" className={styles.primary} disabled={!student || !driver || !date || !time}
          onClick={async () => {
            const result = await run({ action: "school_preview", ...values });
            if (result?.preview && result.version) setReview({ preview: result.preview, version: result.version });
          }}>Review change</button>
        <button type="button" onClick={() => void run({ action: "school_ignore", notice_id: notice.id })}>No change needed</button>
      </div>
    </>}
  </article>;
}

function RideNotice({ ride, feed, me, run }: {ride: Ride; feed: Feed; me: string; run: Run}) {
  const [driver, setDriver] = useState("");
  const [requestId] = useState(() => crypto.randomUUID());
  const closed = ["canceled", "completed"].includes(ride.status);
  const confirmed = ride.transport_status === "confirmed" && ride.driver;
  const mine = !closed && ride.driver_id === me && ride.transport_status === "assigned";
  const change = (operation: string, owner?: string | null) => run({
    action: "item_update", id: ride.id, item_type: "event", operation,
    mutation_id: requestId, expected_revision: ride.revision, owner_member_id: owner,
  });
  return <article data-covered={Boolean(confirmed && !closed)}>
    <strong>{confirmed && !closed ? <Check size={18} /> : <Bell size={18} />} {ride.student} · School pickup</strong>
    <h3>{when(ride.starts_at, ride.zone || undefined)}</h3>
    <p>{ride.location}</p>
    <p>{closed ? (ride.status === "completed" ? "Pickup completed" : "Pickup canceled") :
      confirmed ? ride.driver+" confirmed pickup." : mine ? "Can you make this pickup?" :
      ride.driver ? "Waiting for "+ride.driver+" to confirm." : "A driver is needed."}</p>
    {mine && <div>
      <button type="button" className={styles.primary} onClick={() => void change("accept")}><Check size={16} /> I can drive</button>
      <button type="button" onClick={() => void change("assign", null)}><X size={16} /> I can’t drive</button>
    </div>}
    {!closed && !confirmed && feed.drivers.length > 0 && !mine && <div>
      <People label="Driver" people={feed.drivers.filter(d => d.id !== ride.driver_id)} value={driver} select={setDriver} />
      <button type="button" disabled={!driver} onClick={() => void change("assign",driver)}>Request pickup</button>
    </div>}
    {ride.recipients?.length && (confirmed || closed) ? <details>
      <summary>Family updates</summary>
      {ride.recipients.map((r,i) => <p key={i}>{r.name} · {r.driver_confirmed ? "Confirmed as driver" :
        r.acknowledged ? "Acknowledged" : "In Pepper · Awaiting acknowledgement"}</p>)}
    </details> : null}
    {(confirmed || closed) && <button type="button" onClick={() => void run({action:"pickup_seen",alert_id:ride.alert_id})}>Got it</button>}
  </article>;
}

export function SchoolPickups({ me, call, onChanged, visible, shownInDay }: {
  shownInDay?: string[];
  me: string; call: Call; onChanged: () => Promise<void>; visible: boolean;
}) {
  const [feed, setFeed] = useState<Feed>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const serial = useRef(0);
  const current = useRef({call,onChanged});
  const revision = useRef<string | undefined>(undefined);
  const active = useRef(false);
  useEffect(() => { current.current = {call,onChanged}; });
  async function reload() {
    const seq = ++serial.current;
    try {
      const next = await current.current.call({action:"pickup_feed"}) as Result & Feed;
      if (!active.current || seq !== serial.current) return;
      setError(previous => previous.startsWith("Couldn’t check school pickups.") ? "" : previous);
      const key = next.rides.map(r => r.id+"-"+r.revision).join();
      const changed = revision.current !== undefined && key !== revision.current;
      revision.current = key;
      setFeed(next);
      if (changed) await current.current.onChanged();
    } catch {
      if (active.current && seq === serial.current) setError("Couldn’t check school pickups. Refresh to try again.");
    }
  }
  useEffect(() => {
    active.current = true;
    bridge()?.postMessage("restore");
    let checking = false;
    async function check() {
      if (checking || running.current || document.hidden) return;
      checking = true;
      try { await reload(); } finally { checking = false; }
    }
    void check();
    const interval = setInterval(check, 30000);
    document.addEventListener("visibilitychange",check);
    window.addEventListener("pepper:pickup",check);
    return () => {
      active.current = false;
      clearInterval(interval);
      document.removeEventListener("visibilitychange",check);
      window.removeEventListener("pepper:pickup",check);
    };
  }, []);
  const run: Run = async body => {
    if (running.current) return;
    running.current = true;
    serial.current++;
    setBusy(true);
    setError("");
    try {
      const result = await call(body);
      if (body.action !== "school_preview") await reload();
      return result;
    } catch(cause) {
      setError(cause instanceof Error ? cause.message : "Couldn’t verify the change. Check the pickup.");
      await reload();
    } finally { running.current = false; setBusy(false); }
  };
  const rides = feed?.rides.filter(ride => !ride.seen_at && !shownInDay?.includes(ride.alert_id)) || [];
  if (!visible || (!error && !feed?.notices.length && !rides.length)) return null;
  return <fieldset disabled={busy} className={styles.panel} aria-label="School pickups" aria-busy={busy}>
    {error && <p role="alert">{error} <button type="button" onClick={() => {setError("");void reload();}}><RefreshCw size={16} /> Refresh</button></p>}
    {feed?.notices.map(n => <Review key={n.id} notice={n} feed={feed} run={run} />)}
    {feed && rides.map(r => <RideNotice key={r.alert_id} ride={r} feed={feed} me={me} run={run} />)}
  </fieldset>;
}
