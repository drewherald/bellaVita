const calendar = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });

export function isPastEvent(date: string | null | undefined, now = new Date()): boolean {
  if (!date) return false;
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return false;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : calendar.format(parsed);
  return day < calendar.format(now);
}
