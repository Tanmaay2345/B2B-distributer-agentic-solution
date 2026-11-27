/**
 * D-153: the day a spoken document request is about ("aaj ka retailer invoice", "find the payment invoice from
 * yesterday"), resolved in the person's own timezone. Pure. The result says which documents to LOOK FOR; it is never
 * taken as a document's invoice date: that is read from the document itself after it is confirmed (D-153 §5).
 *
 *   aaj / today / आज                  → today
 *   kal / yesterday / कल              → yesterday ("kal" is also "tomorrow": a past document is meant, and the
 *                                        reply says so; with a future word it is asked about instead)
 *   parson / day before yesterday     → two days ago
 *   is hafte / this week              → Monday of this week … today
 *   pichhle hafte / last week         → last week's Monday … Sunday
 *   27 November, 27 nov, 27-11, 27/11/2026, 2026-11-27 → that day (the latest such day not after today)
 */
export interface DateRange {
  phrase: string;
  /** Inclusive, YYYY-MM-DD in `timeZone`. */
  from: string;
  to: string;
  timeZone: string;
  /** "assumed_past": "kal" taken as yesterday (it can also mean tomorrow). */
  certainty: "exact" | "assumed_past";
}
export type DateParse = { kind: "none" } | { kind: "range"; range: DateRange } | { kind: "unclear"; phrase: string; reason: "future" };

export function dayInZone(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekday = (day: string) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday 0 … Sunday 6

/** A valid IANA timezone, else the app's default. */
export function safeTimeZone(tz: string | null | undefined, fallback = "Asia/Kolkata"): string {
  if (!tz) return fallback;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return tz;
  } catch {
    return fallback;
  }
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, janvari: 1, जनवरी: 1, feb: 2, february: 2, farvari: 2, फ़रवरी: 2, फरवरी: 2, mar: 3, march: 3, मार्च: 3, apr: 4, april: 4, अप्रैल: 4,
  may: 5, mai: 5, मई: 5, jun: 6, june: 6, जून: 6, jul: 7, july: 7, जुलाई: 7, aug: 8, august: 8, अगस्त: 8, sep: 9, sept: 9, september: 9, सितंबर: 9,
  oct: 10, october: 10, अक्टूबर: 10, nov: 11, november: 11, नवंबर: 11, dec: 12, december: 12, दिसंबर: 12,
};
const FUTURE = /\b(?:tomorrow|aayega|aaega|ayega|aane wala|aane wali|hoga|hogi|bhejunga|bhejna hai|bhejenge|banega)\b|आएगा|होगा|भेजना है/u;

const ymd = (y: number, m: number, d: number) => `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const valid = (y: number, m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= 31 && new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d;
/** The latest such day that is not after today (a slip from "27 November" said on 3 December is last month's). */
function latest(m: number, d: number, today: string): string | null {
  const y = Number(today.slice(0, 4));
  for (const year of [y, y - 1]) if (valid(year, m, d) && ymd(year, m, d) <= today) return ymd(year, m, d);
  return null;
}

export function parseDocumentDate(text: string, now: Date, timeZone: string): DateParse {
  const t = text.toLowerCase().normalize("NFC").replace(/[,.!?]/g, " ").replace(/\s+/g, " ").trim();
  const tz = safeTimeZone(timeZone);
  const today = dayInZone(now, tz);
  const range = (phrase: string, from: string, to = from, certainty: DateRange["certainty"] = "exact"): DateParse => ({ kind: "range", range: { phrase, from, to, timeZone: tz, certainty } });

  let m: RegExpMatchArray | null;
  if ((m = t.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/))) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (valid(y, mo, d)) return range(m[0], ymd(y, mo, d));
  }
  if ((m = t.match(/\b(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2,4}))?\b/))) {
    const [d, mo] = [Number(m[1]), Number(m[2])];
    const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : null;
    const day = y !== null ? (valid(y, mo, d) ? ymd(y, mo, d) : null) : latest(mo, d, today);
    if (day) return range(m[0], day);
  }
  if ((m = t.match(/(?:^|\s)(\d{1,2})(?:st|nd|rd|th)?\s+([a-zऀ-ॿ]+)(?:\s+(\d{4}))?/u)) && MONTHS[m[2]]) {
    const [d, mo] = [Number(m[1]), MONTHS[m[2]]];
    const day = m[3] ? (valid(Number(m[3]), mo, d) ? ymd(Number(m[3]), mo, d) : null) : latest(mo, d, today);
    if (day) return range(m[0].trim(), day);
  }
  if (/\b(?:parson|parso|day before yesterday)\b|परसों/u.test(t)) return range("parson", addDays(today, -2));
  if (/\b(?:aaj|aj|today|todays|today's)\b|आज/u.test(t)) return range("aaj", today);
  if (/\byesterday\b|\byesterday's\b/.test(t)) return range("yesterday", addDays(today, -1));
  if (/\bkal\b|कल/u.test(t)) {
    if (FUTURE.test(t)) return { kind: "unclear", phrase: "kal", reason: "future" };
    return range("kal", addDays(today, -1), addDays(today, -1), "assumed_past");
  }
  if (/\btomorrow\b/.test(t)) return { kind: "unclear", phrase: "tomorrow", reason: "future" };
  if (/\b(?:is hafte|iss hafte|this week)\b|इस हफ़्ते|इस हफ्ते/u.test(t)) return range("is hafte", addDays(today, -weekday(today)), today);
  if (/\b(?:pichhle hafte|pichle hafte|last week)\b|पिछले हफ़्ते|पिछले हफ्ते/u.test(t)) {
    const monday = addDays(today, -weekday(today) - 7);
    return range("pichhle hafte", monday, addDays(monday, 6));
  }
  return { kind: "none" };
}

/** Whether a day (YYYY-MM-DD) is in the range, or within `slack` days of it. */
export function dayDistance(day: string, r: Pick<DateRange, "from" | "to">): number {
  if (day >= r.from && day <= r.to) return 0;
  const ms = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
  return day < r.from ? ms(day, r.from) : ms(day, r.to);
}
