import { z } from 'zod';

// The gatekeeper's fixed rules (.specs/ai-account.md "Gatekeeper"), the first
// layer and for calendar-free the only one: a bounded window in, and only
// busy and free blocks out. calfree already prints nothing but times; these
// rules keep it that way whatever it prints.

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** The widest window one call may ask about, and how far back or ahead. */
export const MAX_WINDOW_DAYS = 31;
const MAX_PAST_DAYS = 1;
const MAX_AHEAD_DAYS = 366;

export const calendarFreeSchema = z
  .object({
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    minMinutes: z.number().int().min(5).max(24 * 60).default(30)
  })
  .strict();

export type CalendarWindow = { from: number; to: number; minMinutes: number };
export type Block = { start: string; end: string };
export type CalendarFree = { from: string; to: string; busy: Block[]; free: Block[] };

/** The window a call may ask for, or the reason it may not. Default: now to
 *  a week ahead. */
export function calendarWindow(params: unknown, now = Date.now()): CalendarWindow {
  const p = calendarFreeSchema.parse(params ?? {});
  const from = p.from ? Date.parse(p.from) : now;
  const to = p.to ? Date.parse(p.to) : from + 7 * DAY;
  if (to <= from) throw new Error('to must be after from.');
  if (to - from > MAX_WINDOW_DAYS * DAY) throw new Error(`Ask about ${MAX_WINDOW_DAYS} days at most.`);
  if (from < now - MAX_PAST_DAYS * DAY || to > now + MAX_AHEAD_DAYS * DAY) {
    throw new Error(`The window must sit between yesterday and ${MAX_AHEAD_DAYS} days ahead.`);
  }
  return { from, to, minMinutes: p.minMinutes };
}

/** calfree's output, as pairs of epoch seconds; anything else is refused. */
const busySchema = z.array(z.tuple([z.number(), z.number()])).max(10_000);

/** Busy blocks merged and clipped to the window, and the free gaps of at
 *  least `minMinutes` between them. Only times leave. */
export function freeSlots(raw: unknown, w: CalendarWindow): CalendarFree {
  const spans = busySchema
    .parse(raw)
    .map(([s, e]) => [Math.max(s * 1000, w.from), Math.min(e * 1000, w.to)] as const)
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  const busy: [number, number][] = [];
  for (const [s, e] of spans) {
    const last = busy[busy.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else busy.push([s, e]);
  }
  const free: [number, number][] = [];
  let at = w.from;
  for (const [s, e] of [...busy, [w.to, w.to] as [number, number]]) {
    if (s - at >= w.minMinutes * MINUTE) free.push([at, s]);
    at = Math.max(at, e);
  }
  const iso = ([s, e]: [number, number]): Block => ({ start: new Date(s).toISOString(), end: new Date(e).toISOString() });
  return { from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString(), busy: busy.map(iso), free: free.map(iso) };
}
