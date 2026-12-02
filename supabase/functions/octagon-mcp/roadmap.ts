// The recruiter's roadmap for today, built on the server so every surface shows the same plan:
// the /roadmap widget in Chat, and (later) the Code-tab panel and Slack.
//
// Ported from the octagon mod (dev-mods/.../octagon/hooks/day.ts and plan.ts), which built the
// same plan inside the Code tab. Differences: "done today" comes from the database (roadmap_today,
// migration 0168) instead of a reading the panel took at the start of the day, and "already ran
// /eod today" comes from the connector's own call log. Pure: no database, so it can be tested.

export type UkNow = { date: string; dow: number; minutes: number; hhmm: string };

export function ukNow(ms: number): UkNow {
  const parts: Record<string, string> = {};
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" });
  for (const p of f.formatToParts(new Date(ms))) parts[p.type] = p.value;
  const dow = ({ Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 } as Record<string, number>)[parts.weekday ?? "Mon"] ?? 1;
  const h = Number(parts.hour) % 24, m = Number(parts.minute);
  return { date: `${parts.year}-${parts.month}-${parts.day}`, dow, minutes: h * 60 + m, hhmm: `${String(h).padStart(2, "0")}:${parts.minute}` };
}

// ---------- Octagon's Day Plan ----------

export type Slot = { start: number; end: number; title: string };
export const SLOTS: Slot[] = [
  { start: 8 * 60, end: 9 * 60, title: "Call shortlists, start searching" },
  { start: 9 * 60, end: 10 * 60, title: "Review the day, call new candidates" },
  { start: 10 * 60, end: 11 * 60, title: "Candidate time" },
  { start: 11 * 60, end: 12 * 60, title: "Business development" },
  { start: 12 * 60, end: 13 * 60, title: "Lunch" },
  { start: 13 * 60, end: 14 * 60, title: "Candidate time" },
  { start: 14 * 60, end: 16 * 60, title: "Focus job search" },
  { start: 16 * 60, end: 16 * 60 + 30, title: "Admin" },
  { start: 16 * 60 + 30, end: 18 * 60, title: "Chase your shortlists" },
];
const S = { START: 0, REVIEW: 1, CANDIDATE_AM: 2, BD: 3, LUNCH: 4, CANDIDATE_PM: 5, FOCUS: 6, ADMIN: 7, CHASE: 8 };

export function slotAt(minutes: number): number {
  if (minutes < SLOTS[0].start) return 0;
  const i = SLOTS.findIndex((s) => minutes >= s.start && minutes < s.end);
  return i >= 0 ? i : SLOTS.length - 1;
}
export const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

// ---------- small helpers ----------

const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : undefined);
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
/** "GLORY SIMONI" -> "Glory Simoni"; mixed-case names are left as typed. */
export function nice(name: unknown): string | undefined {
  if (typeof name !== "string" || !name.trim()) return undefined;
  const n = name.trim().replace(/\s+/g, " ");
  return n === n.toUpperCase() ? n.toLowerCase().replace(/(^|[\s'\-’])(\p{L})/gu, (_: string, a: string, c: string) => a + c.toUpperCase()) : n;
}
/** How names are compared when ticking off work: lower case, single spaces. */
const key = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const gbp = (n: number | null) => (n === null ? "" : `£${Math.round(n).toLocaleString("en-GB")}`);
const dmy = (iso: string | null) => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");

// ---------- inputs ----------

type QueueItem = { key: string; kind: string; who?: string; job?: string; client?: string; action: string };
type Meeting = { id: string; date: string; minutes: number | null; who?: string; job?: string; client?: string; type: string; status?: string; title?: string };
type Hygiene = { check: string; label: string; count: number; fix: string; first?: string };
type Lapsed = { client: string; placements: number | null; wonValue: number | null; lastJob: string | null; lastTouch: string | null; untouched: boolean };

export function parseQueue(json: any): { queue: QueueItem[]; byKind: Record<string, number> } {
  if (!json || !Array.isArray(json.items)) return { queue: [], byKind: {} };
  return {
    queue: json.items.map((x: any) => ({ key: String(x.item_key ?? `${x.kind}:${x.who}:${x.job}`), kind: String(x.kind ?? "other"), who: nice(x.who), job: str(x.job), client: str(x.client), action: String(x.action ?? "") })),
    byKind: json.by_kind && typeof json.by_kind === "object" ? json.by_kind : {},
  };
}
function parseWhen(when: unknown): { date: string; minutes: number | null } | null {
  if (typeof when !== "string") return null;
  const m = /(\d{2})\/(\d{2})\/(\d{4})(?:,\s*(\d{1,2}):(\d{2}))?/.exec(when);
  return m ? { date: `${m[3]}-${m[2]}-${m[1]}`, minutes: m[4] ? Number(m[4]) * 60 + Number(m[5]) : null } : null;
}
function meeting(x: any): Meeting | null {
  const w = parseWhen(x?.when);
  return w ? { id: String(x.meeting_id ?? `${x.when}:${x.title}`), date: w.date, minutes: w.minutes, who: nice(x.candidate), job: str(x.job), client: str(x.client), type: String(x.type ?? "Meeting"), status: str(x.status), title: str(x.title) } : null;
}
export function parseSchedule(json: any) {
  const list = (k: string) => (json && Array.isArray(json[k]) ? (json[k].map(meeting).filter(Boolean) as Meeting[]) : []);
  return { today: list("interviews_today"), prepTomorrow: list("prep_due_tomorrow"), feedbackDue: list("feedback_due"), clientMeetings: list("client_meetings_upcoming") };
}
export function parseHygiene(json: any): Hygiene[] {
  if (!json || !Array.isArray(json.checks)) return [];
  return json.checks.filter((c: any) => typeof c?.count === "number" && c.count > 0).map((c: any) => {
    const first = c.items?.[0];
    return { check: String(c.check), label: String(c.label ?? c.check), count: c.count, fix: String(c.fix ?? ""), first: str(first?.deal) ?? str(first?.job_title) ?? str(first?.job) };
  });
}
export function parseLapsed(json: any): Lapsed[] {
  if (!json || !Array.isArray(json.clients)) return [];
  return json.clients.filter((c: any) => typeof c?.client === "string").map((c: any) => ({
    client: c.client, placements: num(c.placements), wonValue: num(c.won_value),
    lastJob: typeof c.last_job === "string" ? c.last_job.slice(0, 10) : null,
    lastTouch: typeof c.last_touch === "string" ? c.last_touch.slice(0, 10) : null,
    untouched: c.touched_since_last_job === false,
  }));
}

// ---------- today's targets ----------

const METRICS = [
  { key: "cv_sent", label: "CV sends", lower: "CV sends" },
  { key: "interview_request", label: "Interview requests", lower: "interview requests" },
  { key: "first_interview", label: "Interviews", lower: "interviews" },
  { key: "bd_calls", label: "BD calls", lower: "BD calls" },
  { key: "client_calls", label: "Client calls", lower: "client calls" },
] as const;

export type TargetRow = { key: string; label: string; target: number | null; week: number; today_share: number; done_today: number; behind: boolean; likely_untagged: number };

/** The week's gap spread over the working days left, today included; "done today" from the database. */
export function targetRows(row: any, today: Record<string, number>, now: UkNow): TargetRow[] {
  if (!row) return [];
  const left = now.dow >= 6 ? 0 : 6 - now.dow;
  return METRICS.map(({ key, label }) => {
    const m = row[key] ?? {};
    const week = num(m.actual) ?? 0;
    const target = num(m.target);
    const doneToday = Math.max(0, num(today[key]) ?? 0);
    const atStart = Math.max(0, week - doneToday);
    const share = target === null || left === 0 ? 0 : Math.ceil(Math.max(0, target - atStart) / left);
    const elapsed = Math.min(5, Math.max(1, now.dow));
    return { key, label, target, week, today_share: share, done_today: doneToday,
      // Early-week gaps are expected: nobody is "behind" before Wednesday (same rule as the hint and the bar colour).
      behind: target !== null && now.dow >= 3 && week < Math.floor((target * (elapsed - 1)) / 5), likely_untagged: num(m.likely_untagged) ?? 0 };
  });
}

export function hint(rows: TargetRow[], now: UkNow): string {
  if (now.dow >= 6) return "Weekend. Targets pick up again on Monday.";
  if (now.minutes >= 15 * 60 && now.minutes < 15 * 60 + 30) return "The EOD email goes to Dale automatically at 15:30. Tag calls first so they count.";
  const untagged = rows.reduce((s, r) => s + r.likely_untagged, 0);
  if (untagged > 0) return `${untagged} untagged call${untagged === 1 ? "" : "s"} probably belong to your targets. /tagcalls makes them count.`;
  if (!rows.length) return "No KPI row for this desk yet.";
  if (rows.every((r) => r.target === null)) return "No weekly targets are set for this desk, so this shows activity only.";
  const open = rows.filter((r) => r.target !== null && r.week < (r.target ?? 0));
  if (!open.length) return "Every weekly target is met. Anything more is pipeline for next week.";
  const b = open.sort((a, c) => ((c.target ?? 0) - c.week) / (c.target ?? 1) - ((a.target ?? 0) - a.week) / (a.target ?? 1))[0];
  const togo = (b.target ?? 0) - b.week, left = Math.max(1, 6 - now.dow);
  const lower = METRICS.find((m) => m.key === b.key)?.lower ?? b.label;
  if (now.dow <= 2) return `Early in the week: ${togo} ${lower} to go, about ${Math.ceil(togo / left)} a day keeps you on pace.`;
  if (b.behind) return `Behind pace on ${lower}: ${togo} to go with ${left} day${left === 1 ? "" : "s"} left.`;
  return `${togo} ${lower} to go with ${left} day${left === 1 ? "" : "s"} left.`;
}

// ---------- the day ----------

/** until: minutes past midnight after which a fixed-time step is no use (a pre-interview call is useful until the interview starts).
 *  who / client: the candidate or company the step is about, so a call, note or move on them today ticks it off. */
export type DayItem = { id: string; slot: number; at?: number; until?: number; who?: string; client?: string; what: string; detail?: string; cmd: string; counts?: string; rank: number; isMore?: boolean; why: string };

const KIND_RANK: Record<string, number> = { offer: 0, prep: 1, unbooked: 2, feedback: 3, cv_chase: 4, bd: 5, cold_job: 6 };

function queueItem(q: QueueItem): DayItem {
  const who = q.who ?? "the candidate", job = q.job ?? "the job", at = q.client ? ` at ${q.client}` : "";
  const base = { id: q.key, detail: q.action, rank: KIND_RANK[q.kind] ?? 7, who: q.who, client: q.client };
  switch (q.kind) {
    case "offer": return { ...base, slot: S.CANDIDATE_AM, what: `Call ${who} about the ${job} offer`, cmd: `/chase ${who}, ${job} offer`, why: "An offer that sits goes cold; a yes or a no frees the pipeline." };
    case "prep": return { ...base, slot: S.CANDIDATE_AM, what: `Prep ${who} for ${job}${at}`, cmd: `/interviewprep ${who}, ${job}`, why: "Prepared candidates convert to offers more often." };
    case "unbooked": return { ...base, slot: S.CANDIDATE_AM, what: `Book ${who}'s interview for ${job}`, cmd: `/unbooked ${who}, ${job}`, counts: "Interviews", why: "A request only counts as an interview once it has a date." };
    case "feedback": return { ...base, slot: S.CANDIDATE_PM, what: `Get feedback on ${who}'s interview for ${job}`, cmd: `/feedback ${who}, ${job}`, why: "Feedback either moves them on or frees the slot." };
    case "cv_chase": return { ...base, slot: S.BD, what: `Chase feedback on ${who}'s CV for ${job}`, cmd: `/chase ${who}, ${job}`, counts: "Interview requests", why: "CVs with clients turn into interview requests when chased." };
    case "cold_job": return { ...base, slot: S.FOCUS, what: `Shortlist for ${job}${at}`, cmd: `/match ${job}`, counts: "CV sends", why: "A cold role needs a shortlist to get moving." };
    case "bd": return { ...base, slot: S.BD, what: q.action || "Make your BD calls", detail: undefined, cmd: "/bd", counts: "BD calls", why: "BD calls keep next quarter's jobs coming." };
    default: return { ...base, slot: S.CANDIDATE_AM, what: q.action || "Follow up", detail: [q.who, q.job].filter(Boolean).join(", ") || undefined, cmd: "/myday", why: "On your queue today." };
  }
}

const MORE: Record<string, { what: (n: number) => string; cmd: string; slot: number }> = {
  cv_chase: { what: (n) => `${n} more CV${n === 1 ? "" : "s"} waiting on client feedback`, cmd: "/chase", slot: S.BD },
  offer: { what: (n) => `${n} more offer${n === 1 ? "" : "s"} waiting on a decision`, cmd: "/chase", slot: S.CANDIDATE_AM },
  unbooked: { what: (n) => `${n} more interview request${n === 1 ? "" : "s"} to book`, cmd: "/unbooked", slot: S.CANDIDATE_AM },
  cold_job: { what: (n) => `${n} more cold role${n === 1 ? "" : "s"}`, cmd: "/coldjobs", slot: S.FOCUS },
  prep: { what: (n) => `${n} more interview${n === 1 ? "" : "s"} to prep`, cmd: "/interviewprep", slot: S.CANDIDATE_AM },
};
function hygieneCmd(fix: string) { for (const c of ["/won", "/newdeal", "/tagcalls", "/handover"]) if (fix.includes(c)) return c; return "/hygiene"; }

/** Follow-ups from today's stage moves, as the panel made them after a confirmed write. Due now only. */
function followupsFromMoves(done: any[]): DayItem[] {
  const out: DayItem[] = [];
  // newest first in `done`; the latest move per record wins, and a later move closes the earlier one's follow-ups
  const seen = new Set<string>();
  for (const d of done) {
    if (d?.kind !== "stage_move" || !d.record) continue;
    const key = `${d.record}|${d.context ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const who = nice(d.record) ?? "the candidate";
    const job = String(d.context ?? "the job").split(" · ")[0];
    const s = String(d.summary ?? "").replace(/^Moved to /, "").toLowerCase();
    const id = `fu:${key}`;
    if (s.includes("interview request")) out.push({ id: `${id}:book`, slot: -1, what: `Book ${who}'s interview for ${job}`, cmd: `/unbooked ${who}, ${job}`, rank: -0.5, why: "A request only counts as an interview once it has a date." });
    else if (/(1st|2nd|3rd) interview/.test(s)) out.push({ id: `${id}:fb`, slot: -1, what: `Log feedback from ${who}'s ${s} for ${job}`, cmd: `/feedback ${who}, ${job}`, rank: -0.5, why: "Same-day feedback keeps both sides warm." });
    else if (s.includes("offer")) out.push({ id: `${id}:deal`, slot: -1, what: `Create the deal for ${who}'s offer on ${job}`, cmd: `/newdeal ${who}, ${job}`, rank: -0.5, why: "The pipeline only counts an offer once it has a deal." });
    else if (s.includes("placed")) out.push({ id: `${id}:won`, slot: -1, what: `Mark ${who}'s deal Won on ${job}`, cmd: `/won ${who}, ${job}`, rank: -0.5, why: "Billing is recorded from the Won deal: salary, fee % and start date." });
  }
  return out.slice(0, 4);
}

export type RoadmapInput = {
  now: UkNow;
  queue: { queue: QueueItem[]; byKind: Record<string, number> };
  schedule: ReturnType<typeof parseSchedule>;
  hygiene: Hygiene[];
  lapsed: Lapsed[];
  inboxHandle: number | null;
  ran: string[];
  done: any[];
  /** Lower-cased names of candidates, contacts and companies this person called, noted, moved or edited today. */
  touched?: string[];
  bdGap: number;
};

/** Commands count as done today once their connector tool has been used today. */
const RAN_BY: Record<string, string[]> = { myday: ["my_day", "roadmap"], tagcalls: ["call_tagging"], eod: ["call_activity"], pushtell: ["push_tell"], week: ["weekly_kpis"] };

export function buildDay(input: RoadmapInput) {
  const { now, queue, schedule, hygiene, lapsed, inboxHandle, ran, done, bdGap } = input;
  const touched = new Set((input.touched ?? []).map(key));
  const items: DayItem[] = [];
  const current = slotAt(now.minutes);
  const weekday = now.dow <= 5;
  const didRun = (cmd: string) => (RAN_BY[cmd] ?? [cmd]).some((t) => ran.includes(t));

  if (weekday && !didRun("tagcalls")) {
    const untagged = hygiene.find((h) => h.check === "untagged_calls_7d")?.count;
    items.push({ id: "phase:tagcalls", slot: S.FOCUS, at: 15 * 60, until: 15 * 60 + 30, what: "Tag today's calls", detail: untagged ? `${untagged} untagged in the last 7 days` : "Before the EOD email at 15:30", cmd: "/tagcalls", counts: "BD calls", rank: -1, why: "Only tagged Devyce calls count toward BD and client call targets." });
  }
  if (weekday && !didRun("eod")) items.push({ id: "phase:eod", slot: S.FOCUS, at: 15 * 60 + 10, until: 15 * 60 + 30, what: "Check today's numbers", detail: "The EOD email goes to Dale automatically at 15:30", cmd: "/eod", rank: -1, why: "Your look at the day before Dale sees it." });
  if (now.dow === 5) {
    if (!didRun("pushtell")) items.push({ id: "phase:pushtell", slot: S.BD, what: "Draft Push & Tell client updates", detail: "Clients with A and B grade jobs. Drafts only", cmd: "/pushtell", rank: 1, why: "The Friday update keeps clients close." });
    if (!didRun("week")) items.push({ id: "phase:week", slot: S.ADMIN, what: "Review your week", detail: "Before the EOW email at 15:30", cmd: "/week", rank: 0, why: "The week against targets." });
  }

  const shown: Record<string, number> = {};
  for (const q of queue.queue) { items.push(queueItem(q)); shown[q.kind] = (shown[q.kind] ?? 0) + 1; }
  for (const [kind, n] of Object.entries(queue.byKind)) {
    const hidden = (Number(n) || 0) - (shown[kind] ?? 0), more = MORE[kind];
    if (hidden > 0 && more) items.push({ id: `more:${kind}`, slot: more.slot, what: more.what(hidden), cmd: more.cmd, rank: 20, isMore: true, why: "The rest of this list, beyond the top few." });
  }

  for (const m of schedule.today) {
    if (m.date !== now.date || m.minutes === null) continue;
    const who = m.who ?? "the candidate", job = m.job ?? "the job", where = [job, m.client].filter(Boolean).join(", ");
    const held = m.status === "held" || m.minutes + 60 <= now.minutes;
    items.push({ id: `mtg:${m.id}`, slot: slotAt(m.minutes), at: m.minutes, until: m.minutes + 60, what: `Interview: ${who}`, detail: `${where} · ${m.type.replace(/^Candidate - /, "")}`, cmd: `/interviewprep ${who}, ${job}`, rank: 0, why: "In the diary." });
    if (!held) {
      const before = Math.max(SLOTS[0].start, m.minutes - 30);
      items.push({ id: `pre:${m.id}`, slot: slotAt(before), at: before, until: m.minutes, who: m.who, what: `Call ${who} before the interview`, detail: `${hhmm(m.minutes)} · ${where}`, cmd: `/interviewprep ${who}, ${job}`, rank: 0, why: "A five-minute call settles nerves and confirms the details." });
    } else {
      items.push({ id: `fb:${m.id}`, slot: Math.max(S.CANDIDATE_PM, slotAt(m.minutes + 60)), who: m.who, what: `Get feedback on ${who}'s interview`, detail: `Interviewed ${hhmm(m.minutes)} · ${where}`, cmd: `/feedback ${who}, ${job}`, rank: 3, why: "Same-day feedback keeps both sides warm." });
    }
  }
  for (const m of schedule.feedbackDue) {
    const who = m.who ?? "the candidate", job = m.job ?? "the job";
    items.push({ id: `fb:${m.id}`, slot: S.CANDIDATE_PM, who: m.who, what: `Get feedback on ${who}'s interview for ${job}`, detail: `Interviewed ${dmy(m.date)}${m.minutes !== null ? ` ${hhmm(m.minutes)}` : ""}, nothing logged since`, cmd: `/feedback ${who}, ${job}`, rank: 3, why: "Silence in the system: either log the feedback or chase it." });
  }
  for (const m of schedule.prepTomorrow) {
    const who = m.who ?? "the candidate";
    items.push({ id: `prep:${m.id}`, slot: S.CANDIDATE_AM, who: m.who, what: `Prep ${who} for tomorrow's interview`, detail: [m.job, m.client, m.minutes !== null ? hhmm(m.minutes) : ""].filter(Boolean).join(" · "), cmd: `/interviewprep ${who}, ${m.job ?? ""}`.trim(), rank: 1, why: "Prep the day before, not the hour before." });
  }
  for (const m of schedule.clientMeetings) {
    if (m.date !== now.date || m.minutes === null) continue;
    items.push({ id: `cm:${m.id}`, slot: slotAt(m.minutes), at: m.minutes, until: m.minutes + 60, what: m.title ?? `Client meeting${m.client ? `: ${m.client}` : ""}`, detail: m.type, cmd: `/account ${m.client ?? ""}`.trim(), rank: 0, why: "In the diary." });
  }
  for (const h of hygiene) {
    if (h.check === "untagged_calls_7d") continue;
    items.push({ id: `hyg:${h.check}`, slot: S.ADMIN, what: `${h.label} (${h.count})`, detail: h.first ? `${h.first}${h.count > 1 ? ` and ${h.count - 1} more` : ""}` : undefined, cmd: hygieneCmd(h.fix), rank: 8, why: "Gaps here make fee and billing figures wrong." });
  }
  if (inboxHandle) items.push({ id: "inbox", slot: S.REVIEW, what: `${inboxHandle} email${inboxHandle === 1 ? "" : "s"} to handle yourself`, detail: "Offers, pay, fees or complaints", cmd: "/inbox", rank: 0, why: "These need you, not a draft." });

  const bdLeft = Math.max(bdGap, lapsed.length ? 1 : 0);
  for (const l of [...lapsed].sort((a, b) => Number(b.untouched) - Number(a.untouched) || (b.wonValue ?? 0) - (a.wonValue ?? 0)).slice(0, Math.min(3, Math.max(2, bdLeft)))) {
    const facts = [l.placements !== null ? `${l.placements} placement${l.placements === 1 ? "" : "s"}` : "", l.wonValue ? `${gbp(l.wonValue)} won` : "", l.lastJob ? `last job ${dmy(l.lastJob)}` : ""].filter(Boolean).join(", ");
    items.push({ id: `bd:${l.client}`, slot: S.BD, client: l.client, what: `Call ${l.client}`, detail: `${facts}${l.untouched ? ". No contact since their last job" : l.lastTouch ? `. Last touch ${dmy(l.lastTouch)}` : ""}`, cmd: `/account ${l.client}`, counts: "BD calls", rank: 5, why: "Lapsed clients know us and have paid us." });
  }

  for (const f of followupsFromMoves(done)) items.push({ ...f, slot: current });
  for (const i of items) if (i.slot === S.LUNCH && i.at === undefined) i.slot = S.CANDIDATE_PM;

  const seen = new Set<string>();
  const unique = items.filter((i) => !seen.has(i.id) && seen.add(i.id));
  // Work already done today comes off the plan: a call, note, stage move or edit today on the
  // candidate or company a step is about. Follow-ups from today's moves stay (the move is what made them).
  const isDone = (i: DayItem) => !i.id.startsWith("fu:") && !i.id.startsWith("mtg:") && !i.id.startsWith("cm:") && !i.isMore
    && ((!!i.who && touched.has(key(i.who))) || (!!i.client && touched.has(key(i.client))));
  const cleared = unique.filter(isDone);
  const live = unique.filter((i) => !isDone(i));
  const order = (a: DayItem, b: DayItem) => a.slot - b.slot || (a.at ?? 9999) - (b.at ?? 9999) || a.rank - b.rank;
  live.sort(order);
  const deadline = (i: DayItem) => i.until ?? (i.at ?? 0) + 30;
  const actionable = live.filter((i) => i.at === undefined || deadline(i) > now.minutes || i.id.startsWith("phase:"));
  const carried = actionable.filter((i) => i.slot < current).sort((a, b) => a.rank - b.rank || order(a, b));
  const nowItems = actionable.filter((i) => i.slot === current);
  const laterAll = actionable.filter((i) => i.slot > current);
  // Anything at a set time in the next 45 minutes, or overdue but still useful (a pre-interview call
  // until the interview starts), always comes first. Before 3.109.0 an overdue call fell out of this
  // once its time was 5 minutes past, and a 14-day-old offer chase took the slot instead.
  const soon = actionable.filter((i) => i.at !== undefined && !i.id.startsWith("mtg:") && !i.id.startsWith("cm:")
    && i.at <= now.minutes + 45 && deadline(i) > now.minutes).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const next = soon[0] ?? carried.filter((i) => i.rank <= 1 && !i.isMore)[0] ?? nowItems.find((i) => !i.isMore && !i.id.startsWith("mtg:")) ?? carried.find((i) => !i.isMore) ?? laterAll.find((i) => !i.isMore && !i.id.startsWith("mtg:")) ?? null;
  return { items: actionable, current, next, carried, now: nowItems, later: laterAll, cleared };
}

/** The tool's answer: plain JSON the widget and Claude both read. Times as HH:MM, London. */
export type Freshness = { as_of: string; behind: { feed: string; minutes: number }[] };

/** Feeds the plan reads, by the name people know them by. Only those 10+ minutes behind are named. */
export function freshness(now: UkNow, entities: any[]): Freshness {
  const label: Record<string, string> = { calls: "calls", notes: "notes", history_recent: "stage moves", meetings: "diary", candidates: "candidates", inbox: "inbox" };
  const behind = (Array.isArray(entities) ? entities : [])
    .filter((e: any) => label[e?.entity] && typeof e.minutes_stale === "number" && e.minutes_stale >= 10)
    .map((e: any) => ({ feed: label[e.entity], minutes: e.minutes_stale }))
    .sort((a, b) => b.minutes - a.minutes);
  return { as_of: now.hhmm, behind };
}

export function roadmapPayload(consultant: string, now: UkNow, rows: TargetRow[], day: ReturnType<typeof buildDay>, done: any[], extra: { fresh?: Freshness; inboxConnected?: boolean | null } = {}) {
  const view = (i: DayItem) => ({ id: i.id, what: i.what, detail: i.detail ?? null, cmd: i.cmd, why: i.why, at: i.at !== undefined ? hhmm(i.at) : null, counts: i.counts ?? null, more: !!i.isMore, fixed: i.id.startsWith("mtg:") || i.id.startsWith("cm:") });
  const groups: { slot: string; title: string; items: any[] }[] = [];
  for (const i of day.later) {
    const s = SLOTS[i.slot];
    const label = `${hhmm(s.start)}–${hhmm(s.end)}`;
    const g = groups.find((x) => x.slot === label);
    g ? g.items.push(view(i)) : groups.push({ slot: label, title: s.title, items: [view(i)] });
  }
  const slot = SLOTS[day.current];
  return {
    consultant,
    now: { date: now.date, time: now.hhmm, weekday: now.dow <= 5, dow: now.dow },
    slot: now.dow <= 5 ? { time: `${hhmm(slot.start)}–${hhmm(slot.end)}`, title: slot.title } : null,
    hint: hint(rows, now),
    targets: rows,
    next: day.next ? view(day.next) : null,
    carried: day.carried.filter((i) => i.id !== day.next?.id).map(view),
    now_items: day.now.filter((i) => i.id !== day.next?.id).map(view),
    later: groups,
    total_steps: day.items.filter((i) => !i.id.startsWith("mtg:") && !i.isMore).length,
    progress: { done: day.cleared.length, total: day.cleared.length + day.items.filter((i) => !i.id.startsWith("mtg:") && !i.id.startsWith("cm:") && !i.isMore).length },
    cleared: day.cleared.map((i) => i.what),
    freshness: extra.fresh ?? null,
    inbox_connected: extra.inboxConnected ?? null,
    done_today: done.slice(0, 15).map((d: any) => ({ time: d.time_uk ?? null, summary: d.summary, record: d.record ?? null, context: d.context ?? null, via: d.via })),
  };
}
