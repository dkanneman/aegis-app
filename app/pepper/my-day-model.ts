export type Reward = {
  id: string; stars: string[]; today_ids: string[]; earned_today: boolean; done: number; total: number;
  history?: {id:string;confirmed:string;settled:string|null}[];
  unpaid: {id: string; confirmed: string}[]; settled: number;
};
export type Activity = {
  shared?:boolean;
  id: string; title: string; starts_at: string; ends_at?: string | null; location?: string | null;
  status: "tentative" | "confirmed" | "routine"; kind: string; revision?: number;
  preparation_instructions?: string | null; transport_status?: string | null; driver?: string | null;
  alert_id?: string | null; seen_at?: string | null; ride_request?: "ask" | "requested" | null;
};
export type ToDo = {
  shared?:boolean;
  id: string; title: string; due_date: string | null; status: string; updated_at: string; chore: boolean; pause?: string | null;
};
export type StudentDay = {
  member_id: string; today: string; zone: string; tasks: ToDo[]; events: Activity[]; rewards: Reward;
};

export function dateAt(time: number | string, zone: string) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(time));
}

export function dayView(day: StudentDay, tomorrow: boolean, now: number) {
  const date = new Date(day.today + "T12:00:00Z");
  if (tomorrow) date.setUTCDate(date.getUTCDate() + 1);
  const key = date.toISOString().slice(0, 10);
  const items = day.events.filter(e => dateAt(e.starts_at, day.zone) === key)
    .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
  const future = items.filter(e => tomorrow || Date.parse(e.ends_at || e.starts_at) > now);
  const earlier = items.filter(e => !future.includes(e));
  const tasks = day.tasks.filter(t => t.status === "completed" ? !tomorrow :
    tomorrow ? t.due_date === key : !t.due_date || t.due_date <= key);
  const label = date.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric" });
  return { key, label, next: future[0], later: future.slice(1), earlier, tasks };
}

// Only explicit lists are checkable. Preserve the original free-form instructions.
export function packList(instructions?: string | null) {
  const lines = (instructions || "").split(/\r?\n/);
  const prefix = /^\s*(?:bring|pack|what to bring)\s*:\s*/i;
  const gear = lines.filter(l => prefix.test(l)).flatMap(l => l.replace(prefix, "").split(/[,;]/))
    .map(s => s.trim()).filter(Boolean);
  return { gear: Array.from(new Set(gear)), note: lines.filter(l => !prefix.test(l)).join("\n").trim() };
}
