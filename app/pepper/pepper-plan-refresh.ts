export function scheduledPlanRefreshKey(now: Date, timeZone: string): string | null {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value || "";
  const hour = Number(value("hour"));
  if (hour < 6) return null;
  const slot = hour >= 16 ? 2 : hour >= 12 ? 1 : 0;
  return `${value("year")}-${value("month")}-${value("day")}:${slot}`;
}

// Keep private mail retrieval independent of a saved-plan recalculation.
export function gmailRefreshKey(now: Date, zone: string, source?: {
  status?: string; email?: string; last_attempt_at?: string | null;
}) {
  if (!source?.email || !source.status || !["pending", "stale", "connected", "error", "syncing"].includes(source.status)) return null;
  if (source.status === "pending") return "first-sync";
  const slot = scheduledPlanRefreshKey(now, zone);
  if (!slot) return null;
  const attempt = Date.parse(source.last_attempt_at || "");
  if (Number.isFinite(attempt) && (now.getTime() - attempt < 90000 || scheduledPlanRefreshKey(new Date(attempt), zone) === slot)) return null;
  return slot;
}
