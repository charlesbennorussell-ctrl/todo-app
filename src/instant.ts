// INSTANT LAUNCH — the phone opens on its last-synced copy of the room and hands over to live
// data the moment the room answers. main.tsx decides WHEN this path is taken; this module is the
// data layer that makes it safe.
//
// Why: a cold launch used to wait on five network steps IN SEQUENCE before drawing anything —
// the app download, the Supabase session, the members query, a Liveblocks token from an edge
// function that cold-starts, then the room's whole Storage. On a phone that was ~12 s of black
// screen every time iOS had evicted the app.
//
// READING — useStorage(selector) is a drop-in for Liveblocks' hook:
//   • live            → Liveblocks' own (non-suspense) useStorage: exactly the old behaviour;
//   • before that     → the selector applied to the saved snapshot;
//   • no snapshot yet → suspends until the snapshot arrives OR the room is live, whichever is
//                       first (a first launch on a device, and always on the desktop, which never
//                       primes one, simply waits for live — what the suspense hook did).
// "Live" flips only once Storage has loaded AND every edit made in the meantime has been
// replayed into it, so the screen never shows live data minus your own edits.
//
// WRITING — useMutation(cb, deps) is a drop-in too. Live: the real mutation. Before: the callback
// runs against the snapshot, so the screen updates at once, and is QUEUED; when Storage loads the
// queue replays against the live root, in order, in one batch.
//
// THE RULE THAT MAKES REPLAY SAFE: every mutation in this app reads the CURRENT value inside the
// callback (storage.get → modify → storage.set). A queued "complete task X" therefore re-applies
// to whatever the room holds by then; it never writes the snapshot's copy of the array back. The
// room is whole-array last-writer-wins, so a callback that set a value computed OUTSIDE itself
// (from rendered state) would silently overwrite newer data on replay. Never add one.
//
// Replays run with Date.now() pinned to the moment of the original call, so an id minted inside
// a callback (useAddClient's `client-${Date.now()}`) comes out identical to the one the caller
// already received and used.
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { useRoom, useStorage as useLbStorage, useMutation as useLbMutation } from '@liveblocks/react';
import { bootMark } from './bootlog';

type Root = Record<string, unknown>;
type MutationCtx = {
  storage: { get: (key: string) => unknown; set: (key: string, value: unknown) => void };
  self: unknown;
  others: unknown;
  setMyPresence: (patch: unknown) => void;
};
type Pending = { cb: (ctx: MutationCtx, ...args: unknown[]) => unknown; args: unknown[]; at: number };

// ── Module state (one room per page) ────────────────────────────────────────────────────────
let snapRoot: Root | null = null;
let pending: Pending[] = [];
let live = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
let resolveLive: () => void = () => {};
const livePromise = new Promise<void>((resolve) => { resolveLive = resolve; });
// Something to draw: the snapshot OR live data. What a reader with nothing to show waits on.
let resolveReady: () => void = () => {};
const readyPromise = new Promise<void>((resolve) => { resolveReady = resolve; });

/** Seed the snapshot the UI renders from until the room is live. Ignored once live. */
export function primeSnapshot(root: Root): void {
  if (live) return;
  snapRoot = root;
  emit();
  resolveReady();
}
export function hasSnapshot(): boolean { return snapRoot !== null; }
export function isLive(): boolean { return live; }
export function pendingCount(): number { return pending.length; }
/** Resolves once live (Storage loaded, queued edits replayed). */
export function whenLive(): Promise<void> { return livePromise; }

const getLive = () => live;
export function useIsLive(): boolean { return useSyncExternalStore(subscribe, getLive, getLive); }

function withPinnedNow<T>(at: number, fn: () => T): T {
  const realNow = Date.now;
  Date.now = () => at;
  try { return fn(); } finally { Date.now = realNow; }
}

// ── Hooks ───────────────────────────────────────────────────────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useStorage<T>(selector: (root: any) => T): T {
  const liveValue = useLbStorage(selector as never) as T | null;
  const isLiveNow = useSyncExternalStore(subscribe, getLive, getLive);
  // useSyncExternalStore needs a stable result while the snapshot is unchanged.
  const cache = useRef<{ root: Root | null; value: T } | null>(null);
  const getSnap = () => {
    if (cache.current && cache.current.root === snapRoot) return cache.current.value;
    const value = snapRoot ? selector(snapRoot) : (undefined as T);
    cache.current = { root: snapRoot, value };
    return value;
  };
  const snapValue = useSyncExternalStore(subscribe, getSnap, getSnap);
  if (isLiveNow) return liveValue as T;
  if (snapRoot) return snapValue;
  // Nothing to show yet: suspend until the snapshot lands or the room goes live.
  throw readyPromise;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useMutation<A extends unknown[], R>(cb: (ctx: any, ...args: A) => R, deps: unknown[]): (...args: A) => R {
  const real = useLbMutation(cb as never, deps) as unknown as (...args: A) => R;
  const cbRef = useRef(cb);
  cbRef.current = cb;
  return useCallback((...args: A): R => {
    if (live) return real(...args);
    const at = Date.now();
    const fn = cbRef.current as unknown as Pending['cb'];
    pending.push({ cb: fn, args, at });
    let result = undefined as R;
    if (snapRoot) {
      let draft = snapRoot;
      const ctx: MutationCtx = {
        storage: { get: (k) => draft[k], set: (k, v) => { draft = { ...draft, [k]: v }; } },
        self: null, others: [], setMyPresence: () => {},
      };
      try { result = withPinnedNow(at, () => fn(ctx, ...args)) as R; } catch (e) { console.error('[instant] optimistic apply failed', e); }
      snapRoot = draft;
    }
    emit();
    return result;
  }, [real]);
}

// ── Going live ──────────────────────────────────────────────────────────────────────────────
// useRoom's last overload (allowOutsideRoom) admits null; inside RoomProvider it never is.
type RoomLike = NonNullable<ReturnType<typeof useRoom>>;

function goLive(room: RoomLike): void {
  if (live) return;
  const root = room.getStorageSnapshot();
  if (!root) return;
  const queue = pending;
  pending = [];
  if (queue.length) {
    room.batch(() => {
      for (const p of queue) {
        const ctx: MutationCtx = {
          storage: root as unknown as MutationCtx['storage'],
          self: room.getSelf(),
          others: room.getOthers(),
          setMyPresence: (patch) => room.updatePresence(patch as never),
        };
        try { withPinnedNow(p.at, () => p.cb(ctx, ...p.args)); } catch (e) { console.error('[instant] replay failed', e); }
      }
    });
  }
  live = true;
  bootMark('live', queue.length ? `${queue.length} replayed` : undefined);
  emit();
  resolveLive();
  resolveReady();
}

/**
 * Mount once inside RoomProvider, OUTSIDE any Suspense boundary. Flips the app live when Storage
 * loads (replaying queued edits first) and — given a persistKey — keeps this device's launch
 * snapshot fresh: once on load, then debounced on every change, and immediately when the app is
 * hidden (iOS may kill a backgrounded app without another chance).
 */
export function LiveBridge({ persistKey }: { persistKey: { roomId: string; userId: string } | null }) {
  const room = useRoom();
  const roomId = persistKey?.roomId;
  const userId = persistKey?.userId;
  useEffect(() => {
    let cancelled = false;
    let unsub: (() => void) | null = null;
    let timer = 0;
    // A fresh mount is a fresh sign-in: a sign-out's write block no longer applies.
    if (roomId && userId) writesBlocked = false;
    const save = () => {
      timer = 0;
      const r = room.getStorageSnapshot();
      if (!r || !roomId || !userId) return;
      // (Cast: this room's Storage type doesn't satisfy Liveblocks' LSON constraint, which
      // strips LiveObject's methods from the inferred type. The runtime object has them.)
      const root = (r as unknown as { toImmutable: () => Root }).toImmutable();
      void writeLaunchSnapshot(roomId, userId, root).catch(() => {});
    };
    const schedule = () => { if (!timer) timer = window.setTimeout(save, 1200); };
    const onHide = () => {
      if (document.visibilityState !== 'hidden' || !live) return;
      if (timer) window.clearTimeout(timer);
      save();
    };
    void room.getStorage().then(({ root }) => {
      if (cancelled) return;
      goLive(room);
      if (!roomId || !userId) return;
      save();
      unsub = room.subscribe(root as never, schedule, { isDeep: true });
    });
    if (roomId && userId) {
      document.addEventListener('visibilitychange', onHide);
      window.addEventListener('pagehide', onHide);
    }
    return () => {
      cancelled = true;
      unsub?.();
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onHide);
    };
  }, [room, roomId, userId]);
  return null;
}

/** Ask the room to reconnect now (the phone's "Offline" label). */
export function useReconnect(): () => void {
  const room = useRoom();
  return useCallback(() => room.reconnect(), [room]);
}

// ── The launch snapshot ─────────────────────────────────────────────────────────────────────
// A CACHE, not a backup — the room is the source of truth. (The backup store is
// `ctrl-project-backups`, which nothing here touches.)
//
// WHAT: the room minus the desktop's Focus-mode data (every `focus*` key: briefs, subtasks,
// image metadata, references, folders). The phone never reads those, and they are most of the
// bytes. Everything else is kept, so a setting the phone starts reading later is already in it.
//
// WHERE, by size — one JSON string either way:
//   • localStorage, when it fits LS_BUDGET. Read SYNCHRONOUSLY before the first render, so the
//     first frame React draws already holds the tasks. The normal case.
//   • IndexedDB, when it doesn't (and the v1 copies earlier builds kept there). Read in the
//     background; the screen waits for it OR the live room, whichever answers first.
//
// NO TIMEOUTS. v0.7.22 raced the IndexedDB read against 500 ms and, when the read lost — as it
// can on an iPhone's first IndexedDB access after a cold start — THREW THE SNAPSHOT AWAY and took
// the whole sequential network path instead: session refresh → members query → token mint →
// Storage download. That was the 10–15 s "instant" launch.
type SnapshotV1 = { v: 1; roomId: string; userId: string; savedAt: number; root: Root };
type SnapshotV2 = { v: 2; roomId: string; userId: string; savedAt: number; json: string };
type LsEnvelope = { v: 2; roomId: string; userId: string; savedAt: number; root: Root };

const LS_KEY = 'ctrl-launch-snapshot';
// Chars. WebKit allows ~5 MB of localStorage per origin and counts a string with any non-Latin-1
// character at 2 bytes/char, so 1.5 M chars stays at or under 3 MB worst case — leaving room for
// the Supabase session, whose refreshed copy must ALWAYS be writable (a failed write there would
// sign the phone out at its next launch).
const LS_BUDGET = 1_500_000;
const DB_NAME = 'ctrl-room-cache';
const STORE = 'snapshots';
let dbPromise: Promise<IDBDatabase> | null = null;
// Set by clearSnapshots(): a debounced save still in flight must not write the room back to a
// device that has just signed out. Lifted when a LiveBridge mounts for the next sign-in.
let writesBlocked = false;
let idbSwept = false;

const phoneSlice = (root: Root): Root => {
  const out: Root = {};
  for (const k of Object.keys(root)) if (!k.startsWith('focus')) out[k] = root[k];
  return out;
};

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab deleting the db (clearLocalCache) must not leave us holding a dead handle.
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
    req.onblocked = () => { dbPromise = null; reject(new Error('indexedDB blocked')); };
  });
  return dbPromise;
}

async function idbGet(roomId: string): Promise<SnapshotV1 | SnapshotV2 | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(roomId);
    req.onsuccess = () => resolve((req.result as SnapshotV1 | SnapshotV2 | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function idbWrite(fn: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Save the launch snapshot: localStorage when it fits, IndexedDB when it doesn't. */
export async function writeLaunchSnapshot(roomId: string, userId: string, fullRoot: Root): Promise<void> {
  if (writesBlocked) return;
  const json = JSON.stringify(phoneSlice(fullRoot));
  const savedAt = Date.now();
  if (json.length <= LS_BUDGET) {
    try {
      window.localStorage.setItem(LS_KEY, `{"v":2,"roomId":${JSON.stringify(roomId)},"userId":${JSON.stringify(userId)},"savedAt":${savedAt},"root":${json}}`);
      // Retire the IndexedDB copy (once a session) so a stale one can't outlive this.
      if (!idbSwept) { idbSwept = true; void idbWrite((s) => s.delete(roomId)).catch(() => {}); }
      return;
    } catch { /* quota — fall through to IndexedDB */ }
  }
  try { window.localStorage.removeItem(LS_KEY); } catch { /* ignore */ }
  const record: SnapshotV2 = { v: 2, roomId, userId, savedAt, json };
  await idbWrite((s) => s.put(record, roomId));
}

/** Forget every saved snapshot — on sign-out or lost access, so the next person sees nothing. */
export async function clearSnapshots(): Promise<void> {
  writesBlocked = true;
  try { window.localStorage.removeItem(LS_KEY); } catch { /* ignore */ }
  try { await idbWrite((s) => s.clear()); } catch { /* nothing saved, or IndexedDB unavailable */ }
}

export type SnapshotReport = { lane: 'ls' | 'idb' | 'none'; ms: number; chars?: number; ageMs?: number; note?: string };

function readLsSnapshot(roomId: string, userId: string): { root: Root; chars: number; savedAt: number } | null {
  let raw: string | null = null;
  try { raw = window.localStorage.getItem(LS_KEY); } catch { return null; }
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as LsEnvelope;
    if (s?.v !== 2 || s.roomId !== roomId || s.userId !== userId || !s.root || typeof s.root !== 'object') return null;
    return { root: s.root, chars: raw.length, savedAt: s.savedAt };
  } catch { return null; }
}

/**
 * Load this user's launch snapshot of `roomId` and prime the store with it. The localStorage lane
 * completes before this returns, so a render right after it draws the tasks; the IndexedDB lane
 * primes the store whenever its read lands (unless the room went live first). Never blocks and
 * never gives up on a slow read. `report` hears how it went, for the launch timeline.
 */
export function loadLaunchSnapshot(roomId: string, userId: string, report?: (r: SnapshotReport) => void): void {
  const t0 = performance.now();
  const ls = readLsSnapshot(roomId, userId);
  if (ls) {
    primeSnapshot(ls.root);
    report?.({ lane: 'ls', ms: performance.now() - t0, chars: ls.chars, ageMs: Date.now() - ls.savedAt });
    return;
  }
  if (typeof indexedDB === 'undefined') { report?.({ lane: 'none', ms: 0, note: 'no indexedDB' }); return; }
  void idbGet(roomId).then((s) => {
    const ms = performance.now() - t0;
    if (!s || s.roomId !== roomId || s.userId !== userId) { report?.({ lane: 'none', ms, note: s ? 'other user' : undefined }); return; }
    let root: Root | null = null;
    let chars: number | undefined;
    if (s.v === 2 && typeof s.json === 'string') { root = JSON.parse(s.json) as Root; chars = s.json.length; }
    else if (s.v === 1 && s.root) root = s.root;
    if (!root) { report?.({ lane: 'none', ms, note: 'unreadable' }); return; }
    const late = live;
    primeSnapshot(root);
    report?.({ lane: 'idb', ms, chars, ageMs: Date.now() - s.savedAt, note: late ? 'after live' : undefined });
  }).catch(() => report?.({ lane: 'none', ms: performance.now() - t0, note: 'error' }));
}
