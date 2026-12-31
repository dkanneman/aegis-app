"use client";

import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import styles from "./pepper.module.css";

type Entry = { id: string; title: string | null; starts_at: string; all_day?: boolean; calendar?:string | null; future?: boolean };
type Preview = Entry & { revision: string; can_hide_future: boolean };
type Result = { ok: boolean; upcoming?: Entry[]; hidden?: Entry[]; event?: Preview };
type Action = Record<string, string>;

function when(item: Entry) {
  const date = new Date(item.starts_at).toLocaleString("en-US", {
    timeZone: "America/Los_Angeles", month: "short", day: "numeric", year: "numeric",
    ...(!item.all_day ? { hour: "numeric", minute: "2-digit" } : {}),
  });
  return [date, item.all_day && "All day", item.calendar].filter(Boolean).join(" · ");
}

export function CalendarVisibility({ initial, call, onClose, onChanged }: {
  initial: string | null;
  call: (body: Action, signal: AbortSignal) => Promise<Result>;
  onClose: () => void;
  onChanged: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [event, setEvent] = useState<Preview>();
  const [list, setList] = useState<Result>();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const pending = useRef(false);
  const request = useRef(call);
  useEffect(() => { request.current = call; });
  useEffect(() => {
    const sheet = dialog.current!;
    sheet.showModal();
    let active = true;
    const body: Action = initial ? {operation:"preview", event_id:initial} : {operation:"list"};
    request.current(body, AbortSignal.timeout(12000)).then(result => {
      if (!active) return;
      if (initial && result.event?.id === initial) setEvent(result.event);
      else if (!initial && result.upcoming && result.hidden) setList(result);
      else throw new Error("Refresh your calendar and try again.");
    }).catch(cause => { if (active) setError(cause.message); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; sheet.close(); };
  }, [initial]);

  async function run(body: Action) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await call(body, AbortSignal.timeout(12000));
      if (!result.ok) throw new Error("Check hidden events and try again.");
      if (body.operation === "preview") {
        if (!result.event || result.event.id !== body.event_id) throw new Error("Reopen the event to check its date.");
        setEvent(result.event);
        dialog.current?.scrollTo(0, 0);
      } else {
        onChanged(body.operation === "restore"
          ? "Hide setting removed. Events still on selected calendars can appear again."
          : "Hidden from your plan. Restore in Connections → Manage events.");
      }
    } catch (cause) {
      setError(cause instanceof Error && cause.name !== "TimeoutError" ? cause.message
        : "Couldn’t confirm the change. Check hidden events in Connections.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const matching = (list?.upcoming || []).filter(item =>
    item.title?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  function hide(scope: string) {
    if (event) void run({operation:"hide", event_id:event.id, revision:event.revision, scope});
  }
  return <dialog ref={dialog} className={`${styles.actionSheet} ${styles.calendarVisibility}`}
    aria-labelledby="visibility-title" onCancel={e => { e.preventDefault(); if (!pending.current) onClose(); }}>
    <button type="button" className={styles.sheetClose} disabled={busy && Boolean(event || list)}
      onClick={onClose} aria-label="Close"><X size={19}/></button>
    <div className={styles.eyebrow}>Your Google calendars</div>
    <h2 id="visibility-title">{event ? "Hide from my plan?" : "Manage events"}</h2>
    {error && <p role="alert" className={styles.actionError}>{error}</p>}
    {busy && <p role="status">Checking your plan…</p>}
    {event ? <>
      <strong>{event.title}</strong>
      <p>{when(event)}</p>
      <p>Pepper will ignore this calendar entry when planning your time. Google Calendar and other people’s plans stay unchanged.</p>
      <div className={styles.sheetActions}>
        <button type="button" disabled={busy} onClick={() => hide("one")}>Hide just this event</button>
        {event.can_hide_future && <button type="button" disabled={busy} onClick={() => hide("future")}>
          Hide this and future events in this series
        </button>}
        <button type="button" disabled={busy} onClick={() => { setError(""); if (list) setEvent(undefined); else onClose(); }}>Keep it</button>
      </div>
    </> : list ? <>
      <p>Only your Pepper plan changes. Sync your calendars to check for new events and recurring series.</p>
      <h3>Hidden events</h3>
      {!list.hidden?.length && <p>No hidden events.</p>}
      {list.hidden?.map(item => <div key={item.id} className={styles.visibilityRow}>
        <span>{item.title || "Calendar event"}<small>{when(item)}{item.future && " · This and future events"}</small></span>
        <button type="button" disabled={busy} onClick={() => void run({operation:"restore", rule_id:item.id})}>Restore</button>
      </div>)}
      <h3>Upcoming events</h3>
      <input type="search" aria-label="Search upcoming events" placeholder="Search upcoming events" value={query}
        onChange={e => {setQuery(e.target.value); setLimit(50);}} />
      {matching.slice(0, limit).map(item => <div key={item.id} className={styles.visibilityRow}>
        <span>{item.title}<small>{when(item)}</small></span>
        <button type="button" disabled={busy} onClick={() => void run({operation:"preview", event_id:item.id})}>Hide</button>
      </div>)}
      {matching.length > limit && <button type="button" className={styles.sourceUndo}
        onClick={() => setLimit(n => n + 50)}>Show more events</button>}
      {!matching.length && <p>No matching events in your last sync.</p>}
    </> : null}
  </dialog>;
}
