// RangeCalendar — the deadline picker, with a start.
//
// Click a day and it becomes the DEADLINE: a pill lands on it — the day's accent disc, with a tab
// running out to its left that carries a small arrow. The tab is the START handle:
//   - drag it left (and up, row by row) to the day the work starts. Pulled above the grid, the
//     calendar scrolls back a week at a time, so a start months earlier is one long pull;
//   - or click / tap it, then click the day the work starts: the pill pulls itself out to it.
// The band between the two is the range. Tapping the start drops it (back to a single date);
// tapping the deadline does the same, and on a single date clears it. Clicking any other day
// moves the deadline, and the start stays wherever it still can.
//
// The grid is a window of six weeks that moves a WEEK at a time (the month buttons jump a month).
// Mouse and finger alike: pointer events on a <button> with touch-action:none — a button, so the
// sheets' pull-to-close leaves it alone, and touch-action so the sheet body doesn't scroll under it.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactElement } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { addDaysToDate, dateToISO, isoToDate } from './data';

const DOW = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const ROWS = 6;            // weeks on show
const DISC = 32;           // a day's disc
const R = DISC / 2;
const TAB = 16;            // the start handle: the pill's tab, out to the left of the start disc
const HIT = 12;            // extra grab room left of the tab (a fingertip is wider than the tab)
const PAD = 14;            // side gutter: room for a Sunday start's tab and the band's run-off at row ends
const SLOP = 4;            // px a press on the handle travels before it is a drag
const STEP_MS = 260;       // held above / below the grid: one week per STEP_MS
const SLIDE_MS = 200;
const EASE = 'cubic-bezier(0.2, 0, 0, 1)';
const BAND = 'rgb(from var(--app-accent) r g b / 0.3)';
const KEYFRAMES = '@keyframes rc-pop { from { opacity: 0; transform: scale(0.6); } to { opacity: 1; transform: none; } } @keyframes rc-grow { from { opacity: 0; transform: scaleX(0.35); } to { opacity: 1; transform: none; } } @keyframes rc-nudge { 0%, 100% { transform: translateX(0); } 50% { transform: translateX(-3px); } }';

const sundayOf = (d: Date) => addDaysToDate(d, -d.getDay());
const monthTop = (d: Date) => sundayOf(new Date(d.getFullYear(), d.getMonth(), 1));
// Whole days from `top` to `iso`. Rounded, so a DST night (23 or 25 hours) still counts as one.
const dayIdx = (top: Date, iso: string) => Math.round((isoToDate(iso).getTime() - top.getTime()) / 86400000);
const at = (col: number) => `${(col * 100) / 7}%`;

function initialTop(start: string | undefined, end: string | undefined, todayIso: string): Date {
  const top = monthTop(isoToDate(end || todayIso));
  // A range that begins before the deadline's month: show its start as well, when both fit.
  if (start && end && dayIdx(top, start) < 0) {
    const alt = sundayOf(isoToDate(start));
    if (dayIdx(alt, end) < ROWS * 7) return alt;
  }
  return top;
}

type Preview = { start: string | undefined; end: string };
type Drag = { id: number; x0: number; y0: number; ox: number; oy: number; x: number; y: number; moved: boolean };

export function RangeCalendar({ start, end, onChange, todayIso, touch = false, className = '', style }: {
  /** The range's first day. Ignored unless it falls before `end`. */
  start?: string;
  /** The deadline. Empty = nothing picked yet. */
  end?: string;
  /** Always (start, deadline): a start only ever comes with a deadline. */
  onChange: (start: string | undefined, end: string | undefined) => void;
  todayIso: string;
  /** Phone: taller rows, "tap" wording. */
  touch?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  const rowH = touch ? 42 : 36;
  const realStart = start && end && start < end ? start : undefined;

  // ── The six-week window ──────────────────────────────────────────────────────────────────
  const [top, setTop] = useState<Date>(() => initialTop(realStart, end, todayIso));
  const topRef = useRef(top);
  const slideRef = useRef(0);             // weeks the window just moved (+ = later), for the slide
  const moveTo = (next: Date) => {
    const weeks = Math.round((next.getTime() - topRef.current.getTime()) / (7 * 86400000));
    if (!weeks) return;
    slideRef.current += weeks;
    topRef.current = next;
    setTop(next);
  };
  // One week: the rows slide by one row, the new week coming in at the edge. Further (a month):
  // a short fade-and-nudge, since sliding five rows would only blur past.
  const layerRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const k = slideRef.current;
    slideRef.current = 0;
    const el = layerRef.current;
    if (!k || !el || typeof el.animate !== 'function') return;
    el.getAnimations().forEach((a) => a.cancel());
    if (Math.abs(k) === 1) el.animate([{ transform: `translateY(${k * rowH}px)` }, { transform: 'translateY(0)' }], { duration: SLIDE_MS, easing: EASE });
    else el.animate([{ opacity: 0.2, transform: `translateY(${Math.sign(k) * 14}px)` }, { opacity: 1, transform: 'translateY(0)' }], { duration: 220, easing: EASE });
  }, [top, rowH]);
  // Follow the deadline when it is set from outside (a capsule) to a day out of view.
  useEffect(() => {
    if (!end) return;
    const i = dayIdx(topRef.current, end);
    if (i < 0 || i >= ROWS * 7) moveTo(monthTop(isoToDate(end)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [end]);

  // ── What is drawn: the committed range, or a drag's preview, or a pull still playing out ──
  const [preview, setPreviewState] = useState<Preview | null>(null);
  const previewRef = useRef<Preview | null>(null);
  const setPreview = (p: Preview | null) => { previewRef.current = p; setPreviewState(p); };
  const [armed, setArmed] = useState(false);
  const [zip, setZip] = useState<string | null>(null);

  // THE PULL. When the start changes by a click (the armed handle, or tapping the start away), the
  // pill doesn't jump: its left end runs there a day at a time, easing out. A drag has already
  // drawn every step, so its commit marks itself done first (lastRef) and nothing replays.
  const lastRef = useRef<{ s?: string; e?: string }>({ s: realStart, e: end });
  useEffect(() => {
    const prev = lastRef.current;
    lastRef.current = { s: realStart, e: end };
    if (!end || prev.e !== end) return;          // a new deadline lands with its own pop
    const base = topRef.current;
    const a = dayIdx(base, prev.s ?? end);
    const b = dayIdx(base, realStart ?? end);
    const n = Math.abs(b - a);
    if (n < 2 || n > 120) return;                // a day: nothing to watch; very far: just land
    const dur = Math.min(460, 120 + n * 24);
    const t0 = performance.now();
    let raf = 0;
    const frame = () => {
      const p = Math.min(1, (performance.now() - t0) / dur);
      if (p >= 1) { setZip(null); return; }
      setZip(dateToISO(addDaysToDate(base, Math.round(a + (b - a) * (1 - Math.pow(1 - p, 3))))));
      raf = requestAnimationFrame(frame);
    };
    setZip(dateToISO(addDaysToDate(base, a)));
    raf = requestAnimationFrame(frame);
    // rAF never runs in a hidden tab: never leave the band parked half-way.
    const done = window.setTimeout(() => setZip(null), dur + 150);
    return () => { cancelAnimationFrame(raf); window.clearTimeout(done); setZip(null); };
  }, [realStart, end]);

  const shownEnd = preview ? preview.end : end;
  const rawStart = preview ? preview.start : zip ?? realStart;
  const shownStart = rawStart && shownEnd && rawStart < shownEnd ? rawStart : undefined;
  const first = shownStart ?? shownEnd;          // the pill's left end: where the handle sits

  // ── Dragging the handle ──────────────────────────────────────────────────────────────────
  const rootRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [autoDir, setAutoDir] = useState<-1 | 0 | 1>(0);
  // The day under the drag. The finger holds the TAB, a little left of the start day, so the
  // offset from the finger to that day's centre (taken at the press) is added back: the start
  // moves a day for every cell the finger travels, and a press alone moves nothing.
  const track = () => {
    const d = dragRef.current;
    const g = gridRef.current;
    if (!d || !g || !end) return;
    const r = g.getBoundingClientRect();
    setAutoDir(d.y < r.top - 6 ? -1 : d.y > r.bottom + 6 ? 1 : 0);
    const col = Math.max(0, Math.min(6, Math.floor((d.x + d.ox - r.left) / (r.width / 7))));
    const row = Math.max(0, Math.min(ROWS - 1, Math.floor((d.y + d.oy - r.top) / rowH)));
    const iso = dateToISO(addDaysToDate(topRef.current, row * 7 + col));
    setPreview({ start: iso < end ? iso : undefined, end });
  };
  const trackRef = useRef(track);
  trackRef.current = track;
  // Held above the grid: the calendar runs back a week at a time; below it, forward.
  useEffect(() => {
    if (!autoDir) return;
    const h = window.setInterval(() => {
      moveTo(addDaysToDate(topRef.current, autoDir * 7));
      trackRef.current();
    }, STEP_MS);
    return () => window.clearInterval(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoDir]);

  const centreOf = (iso: string) => {
    const g = gridRef.current!.getBoundingClientRect();
    const i = dayIdx(topRef.current, iso);
    const row = Math.floor(i / 7);
    return { x: g.left + ((i - row * 7 + 0.5) * g.width) / 7, y: g.top + (row + 0.5) * rowH };
  };
  // The press lands on the handle, but the rest of the gesture is followed on the WINDOW: the
  // handle is re-placed as the start moves, and a drag must never depend on one element staying
  // put under the finger.
  const detachRef = useRef<(() => void) | null>(null);
  const dragMove = (e: PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    d.x = e.clientX;
    d.y = e.clientY;
    if (!d.moved) {
      if (Math.hypot(d.x - d.x0, d.y - d.y0) < SLOP) return;
      d.moved = true;
      setArmed(false);
    }
    trackRef.current();
  };
  const dragEnd = (e: PointerEvent, commit: boolean) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    dragRef.current = null;
    detachRef.current?.();
    setAutoDir(0);
    const p = previewRef.current;
    setPreview(null);
    if (!d.moved) { if (commit) setArmed((v) => !v); return; }   // a click: arm (or disarm)
    if (!commit || !p || !end) return;
    lastRef.current = { s: p.start, e: end };    // already drawn — nothing to pull
    if (p.start !== realStart) onChange(p.start, end);
  };
  const dragFns = useRef({ move: dragMove, end: dragEnd });
  dragFns.current = { move: dragMove, end: dragEnd };
  useEffect(() => () => detachRef.current?.(), []);
  const onHandleDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!end || !first || !gridRef.current || dragRef.current || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    e.stopPropagation();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* capture is a nicety */ }
    const c = centreOf(first);
    dragRef.current = { id: e.pointerId, x0: e.clientX, y0: e.clientY, ox: c.x - e.clientX, oy: c.y - e.clientY, x: e.clientX, y: e.clientY, moved: false };
    const move = (ev: PointerEvent) => dragFns.current.move(ev);
    const up = (ev: PointerEvent) => dragFns.current.end(ev, true);
    const cancel = (ev: PointerEvent) => dragFns.current.end(ev, false);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    detachRef.current = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      detachRef.current = null;
    };
  };

  // ── Armed: the next day clicked is the start ────────────────────────────────────────────
  useEffect(() => {
    if (!armed) return;
    // Capture phase, so Escape stops here instead of closing the sheet around the calendar.
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setArmed(false); } };
    const down = (e: PointerEvent) => { if (!rootRef.current?.contains(e.target as Node)) setArmed(false); };
    document.addEventListener('keydown', key, true);
    document.addEventListener('pointerdown', down, true);
    return () => { document.removeEventListener('keydown', key, true); document.removeEventListener('pointerdown', down, true); };
  }, [armed]);
  useEffect(() => { setArmed(false); }, [end]);

  const pick = (iso: string) => {
    if (armed) {
      setArmed(false);
      if (end && iso < end) { onChange(iso, end); return; }
      if (end && iso === end) { if (realStart) onChange(undefined, end); return; }
      // Past the deadline: not a start — an ordinary click, below.
    }
    if (!end) { onChange(undefined, iso); return; }
    if (iso === end) { onChange(undefined, realStart ? end : undefined); return; }
    if (realStart && iso === realStart) { onChange(undefined, end); return; }
    onChange(realStart && realStart < iso ? realStart : undefined, iso);
  };

  // ── Drawing ─────────────────────────────────────────────────────────────────────────────
  const mid = addDaysToDate(top, 17);           // the window's middle row names the month
  const labelMonth = mid.getMonth();
  const label = mid.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const stepMonth = (n: number) => moveTo(monthTop(new Date(mid.getFullYear(), mid.getMonth() + n, 1)));
  const iFirst = first ? dayIdx(top, first) : null;
  const iEnd = shownEnd ? dayIdx(top, shownEnd) : null;
  const iStart = shownStart ? dayIdx(top, shownStart) : null;
  const discTop = (rowH - DISC) / 2;
  const handleRow = iFirst != null && iFirst >= -7 && iFirst < (ROWS + 1) * 7 ? Math.floor(iFirst / 7) : null;
  const handleCol = handleRow != null && iFirst != null ? iFirst - handleRow * 7 : 0;

  const rows: ReactElement[] = [];
  // One hidden week above and below the six on show, so a one-week slide always has a row to
  // bring in. Rows are keyed by their week, so a slide moves them rather than rebuilding them.
  for (let r = -1; r <= ROWS; r++) {
    const lo = r * 7;
    const hi = lo + 6;
    const sunday = addDaysToDate(top, lo);
    const parts: ReactElement[] = [];
    if (iFirst != null && iEnd != null && iFirst <= hi && iEnd >= lo) {
      const cL = Math.max(iFirst, lo) - lo;
      const cR = Math.min(iEnd, hi) - lo;
      const capL = iFirst >= lo;
      const capR = iEnd <= hi;
      parts.push(
        <span
          // The deadline's row keys on the deadline: a new one grows out leftward from its disc.
          key={capR ? `band-${shownEnd}` : 'band'}
          aria-hidden
          className="absolute pointer-events-none"
          style={{
            top: discTop,
            height: DISC,
            left: capL ? `calc(${at(cL + 0.5)} - ${R + TAB}px)` : -PAD,
            right: capR ? `calc(${at(6.5 - cR)} - ${R}px)` : -PAD,
            borderRadius: `${capL ? R : 0}px ${capR ? R : 0}px ${capR ? R : 0}px ${capL ? R : 0}px`,
            background: BAND,
            transformOrigin: `calc(100% - ${R}px) 50%`,
            animation: capR ? `rc-grow 300ms ${EASE}` : undefined,
          }}
        />,
      );
      if (capL && armed) {
        parts.push(
          <span key="tab-on" aria-hidden className="absolute pointer-events-none" style={{ top: discTop, height: DISC, left: `calc(${at(cL + 0.5)} - ${R + TAB}px)`, width: TAB + R, borderRadius: `${R}px 0 0 ${R}px`, background: 'var(--app-accent)' }} />,
        );
      }
    }
    if (iEnd != null && iEnd >= lo && iEnd <= hi) {
      parts.push(<span key={`end-${shownEnd}`} aria-hidden className="absolute rounded-full pointer-events-none" style={{ top: discTop, width: DISC, height: DISC, left: `calc(${at(iEnd - lo + 0.5)} - ${R}px)`, background: 'var(--app-accent)', animation: `rc-pop 260ms ${EASE}` }} />);
    }
    if (iStart != null && iStart >= lo && iStart <= hi) {
      parts.push(<span key="start" aria-hidden className="absolute rounded-full pointer-events-none" style={{ top: discTop, width: DISC, height: DISC, left: `calc(${at(iStart - lo + 0.5)} - ${R}px)`, background: 'var(--app-accent)' }} />);
    }
    const days: ReactElement[] = [];
    for (let c = 0; c < 7; c++) {
      const i = lo + c;
      const d = addDaysToDate(sunday, c);
      const iso = dateToISO(d);
      const inPill = iFirst != null && iEnd != null && i >= iFirst && i <= iEnd;
      const tone = inPill ? 'text-white'
        : iso === todayIso ? 'text-[var(--app-accent)]'
        : d.getMonth() === labelMonth ? 'text-white hover:bg-white/10'
        : 'text-[#4a4a4a] hover:bg-white/[0.04]';
      const target = armed && !!end && iso < end ? 'hover:shadow-[inset_0_0_0_1.5px_var(--app-accent)]' : '';
      days.push(
        <button
          key={iso}
          type="button"
          data-iso={iso}
          aria-label={d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
          aria-pressed={i === iEnd || i === iStart}
          onClick={() => pick(iso)}
          className="flex items-center justify-center outline-none"
          style={{ height: rowH, WebkitTapHighlightColor: 'transparent' }}
        >
          <span className={`h-[32px] w-[32px] rounded-full flex items-center justify-center text-[13px] transition-[background-color,color,box-shadow,transform] duration-200 active:scale-90 ${tone} ${target}`}>{d.getDate()}</span>
        </button>,
      );
    }
    rows.push(
      <div key={dateToISO(sunday)} className="absolute left-0 right-0" style={{ top: (r + 1) * rowH, height: rowH }}>
        {parts}
        <div className="absolute inset-0 grid grid-cols-7">{days}</div>
      </div>,
    );
  }

  return (
    <div ref={rootRef} className={`select-none ${className}`} style={{ paddingLeft: PAD, paddingRight: PAD, ...style }}>
      <style>{KEYFRAMES}</style>
      <div className="flex flex-row items-center justify-between px-[6px] pb-[8px]">
        <button type="button" aria-label="Previous month" onClick={() => stepMonth(-1)} className="text-[#656464] hover:text-white transition-colors p-1 -m-1"><ChevronLeft size={14} /></button>
        <span className="text-[13px] transition-colors" style={{ color: armed ? 'var(--app-accent)' : '#a8a8a8' }}>{armed ? `${touch ? 'Tap' : 'Click'} the day it starts` : label}</span>
        <button type="button" aria-label="Next month" onClick={() => stepMonth(1)} className="text-[#656464] hover:text-white transition-colors p-1 -m-1"><ChevronRight size={14} /></button>
      </div>
      <div className="grid grid-cols-7 text-center">
        {DOW.map((d, i) => <div key={`dow-${i}`} className="h-[22px] flex items-center justify-center text-[11px] text-[#5e5e5e]">{d}</div>)}
      </div>
      {/* clip-path, not overflow: clips the hidden weeks above and below, but lets a Sunday
          start's tab and the band's run-off reach into the side gutters. */}
      <div ref={gridRef} className="relative" style={{ height: ROWS * rowH, clipPath: `inset(0 -${PAD}px)` }}>
        <div ref={layerRef} className="absolute left-0 right-0" style={{ top: -rowH, height: (ROWS + 2) * rowH }}>
          {rows}
          {handleRow != null && (
            // ONE handle for the whole grid, placed on the start's row: an element per row would be
            // swapped out from under the finger every time the start crossed into another week.
            <button
              type="button"
              data-range-handle=""
              aria-label="Start date: drag it to where the work starts, or click it and then that day"
              aria-pressed={armed}
              onPointerDown={onHandleDown}
              // Keyboard (Enter / Space): no pointer ever went down, so the click arms it.
              onClick={(e) => { if (e.detail === 0) setArmed((v) => !v); }}
              className="absolute z-[2] flex items-center outline-none"
              style={{
                top: (handleRow + 1) * rowH,
                height: rowH,
                left: `calc(${at(handleCol + 0.5)} - ${R + TAB + HIT}px)`,
                width: TAB + HIT + 6,
                paddingLeft: HIT + TAB / 2 - 7,
                touchAction: 'none',
                cursor: armed ? 'pointer' : 'grab',
                WebkitTapHighlightColor: 'transparent',
              }}
            >
              <ChevronLeft size={14} strokeWidth={2.5} color="#fff" style={{ opacity: armed ? 1 : 0.85, animation: armed ? 'rc-nudge 900ms ease-in-out infinite' : undefined }} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
