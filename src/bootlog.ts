// LAUNCH TIMELINE (phone). Records when each step of a launch landed, in ms since the page began
// loading (performance.now()), and keeps the last few launches in localStorage. The phone's
// diagnostics panel (long-press the header) lists them, so a slow launch on the device can be
// READ instead of guessed at:
//   html    the page arrived — `sw` = served by the service worker, `net` = from the network
//   js      the bundle has run (every module evaluated, main.tsx starting)
//   snap    the saved copy: `ls` (localStorage, synchronous) / `idb` (IndexedDB) / `none`, its
//           size and age; the ms is when it was ready to draw
//   app     the phone shell committed its first screen (`snapshot` or `live` data)
//   session / member   the background auth re-check (getSession, the members row)
//   token   the Liveblocks token: `cached` (no network) or `minted` (the edge function ran)
//   live    the room's Storage loaded and queued edits were replayed into it
//
// Off until main.tsx calls enableBootLog() (the phone only); marks made before that are kept and
// written once it is on. Every call is cheap and none of them can throw.

export type BootMark = [label: string, ms: number, note?: string];
export type BootRecord = { at: number; v: string; marks: BootMark[] };

const KEY = 'ctrl-boot-log';
const KEEP = 8;
const record: BootRecord = { at: Date.now(), v: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '?', marks: [] };
const seen = new Set<string>();
let enabled = false;
let flushTimer = 0;

function flush(): void {
  flushTimer = 0;
  if (!enabled) return;
  try {
    const rest = readBootLog().filter((r) => r.at !== record.at);
    window.localStorage.setItem(KEY, JSON.stringify([record, ...rest].slice(0, KEEP)));
  } catch { /* storage unavailable — the log is optional */ }
}

function scheduleFlush(): void {
  if (enabled && !flushTimer && typeof window !== 'undefined') flushTimer = window.setTimeout(flush, 300);
}

/** Note that a launch step landed. Each label is recorded once per page load (the first time). */
export function bootMark(label: string, note?: string, at?: number): void {
  try {
    if (seen.has(label)) return;
    seen.add(label);
    record.marks.push(note ? [label, Math.round(at ?? performance.now()), note] : [label, Math.round(at ?? performance.now())]);
    scheduleFlush();
  } catch { /* never let diagnostics break a launch */ }
}

/** Start persisting this page's launch timeline. */
export function enableBootLog(): void {
  enabled = true;
  scheduleFlush();
}

/** The saved launches, newest first. */
export function readBootLog(): BootRecord[] {
  try {
    const v = JSON.parse(window.localStorage.getItem(KEY) || '[]') as unknown;
    return Array.isArray(v) ? (v as BootRecord[]) : [];
  } catch { return []; }
}
