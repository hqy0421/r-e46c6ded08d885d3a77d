import { budget } from './budgets.mjs';
import { resourceProfiles } from '../edition/catalog.mjs';

// Visibility accounting for individual plate transfers.
//
// Every plate request is one transfer (identified by the unique `case` query
// token produced by PlateJobs). Its ResourceTiming interval stays a single row
// with one total duration; the helpers below only attribute slices of that
// same interval to the document's foreground (visible) and background
// (hidden) states.

export const FOREGROUND_EPSILON_MS = 0.5;

export function round2(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

export function createVisibilityTimeline(initialState = 'visible') {
  return { initialState: initialState === 'hidden' ? 'hidden' : 'visible', transitions: [] };
}

export function recordVisibility(timeline, row) {
  if (!timeline || !row) return;
  if (row.state !== 'visible' && row.state !== 'hidden') return;
  const at = Number(row.at);
  if (!Number.isFinite(at)) return;
  timeline.transitions.push({ at, state: row.state });
}

export function stateAt(timeline, at) {
  let state = timeline?.initialState === 'hidden' ? 'hidden' : 'visible';
  if (!timeline) return state;
  for (const transition of timeline.transitions) {
    if (transition.at <= at) state = transition.state;
    else break;
  }
  return state;
}

// Split [start, end] (performance.now() clock) into visible/hidden pieces.
export function splitVisibility(start, end, timeline) {
  const empty = { foregroundMs: 0, backgroundMs: 0, parts: [] };
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return empty;
  const cuts = [start, end];
  for (const transition of timeline?.transitions ?? []) {
    if (transition.at > start && transition.at < end) cuts.push(transition.at);
  }
  cuts.sort((a, b) => a - b);
  const parts = [];
  let foregroundMs = 0;
  let backgroundMs = 0;
  for (let index = 0; index < cuts.length - 1; index += 1) {
    const from = cuts[index];
    const to = cuts[index + 1];
    const state = stateAt(timeline, (from + to) / 2);
    const ms = to - from;
    if (state === 'visible') foregroundMs += ms;
    else backgroundMs += ms;
    parts.push({ from: round2(from), to: round2(to), ms: round2(ms), state });
  }
  return { foregroundMs: round2(foregroundMs), backgroundMs: round2(backgroundMs), parts };
}

export function plateIdentity(row) {
  const path = typeof row?.path === 'string' ? row.path : '';
  const search = typeof row?.search === 'string' ? row.search : '';
  const query = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const match = /^\/plates\/([a-z0-9-]+)\.svg$/.exec(path);
  const profile = query.get('profile');
  return {
    caseId: query.get('case'),
    plate: match ? match[1] : null,
    profile: Object.hasOwn(resourceProfiles, profile ?? '') ? profile : null,
    profileLabel: Object.hasOwn(resourceProfiles, profile ?? '') ? resourceProfiles[profile] : null,
  };
}

// Enrich one plate resource row with its foreground/background attribution.
// `requests` maps case id -> plate-request event marker (state captured in the
// click handler, before the module/network race can move the visibility edge).
export function attributePlateTransfer(row, timeline, requests = new Map()) {
  const identity = plateIdentity(row);
  const split = splitVisibility(row.start, row.end, timeline);
  const request = identity.caseId && requests instanceof Map ? requests.get(identity.caseId) ?? null : null;
  const initiatedState = request?.state ?? stateAt(timeline, row.start);
  const initiatedVisible = initiatedState === 'visible';
  const foregroundTouches = Number(split.foregroundMs) > FOREGROUND_EPSILON_MS;
  const backgroundOnly = !initiatedVisible && !foregroundTouches;
  const slow = Number(row.ms) > budget.longest;
  // A rerun prompt is justified only when this round's visible proofing waited
  // on a slow plate: the request was opened from the visible reader or its
  // interval actually contains visible time. A transfer that started and
  // ended while the reader was hidden is pure background bookkeeping.
  const blocksProof = slow && (initiatedVisible || foregroundTouches);
  return {
    key: row.key,
    path: row.path,
    ...identity,
    url: row.path + row.search,
    start: row.start,
    end: row.end,
    totalMs: row.ms,
    transfer: row.transfer,
    foregroundMs: split.foregroundMs,
    backgroundMs: split.backgroundMs,
    parts: split.parts,
    initiatedAt: request?.at ?? null,
    initiatedState,
    initiatedVisible,
    foregroundTouches,
    backgroundOnly,
    slow,
    blocksProof,
  };
}

export function attributePlateTransfers(rows, timeline, requests) {
  return (Array.isArray(rows) ? rows : [])
    .filter(row => row?.asset === 'plate')
    .map(row => attributePlateTransfer(row, timeline, requests));
}

export function resolveResourceGate(cost, transfers) {
  const list = Array.isArray(transfers) ? transfers : [];
  const blocking = list.filter(transfer => transfer.blocksProof);
  const backgroundSlow = list.filter(transfer => transfer.slow && transfer.backgroundOnly);
  const bytesPass = !cost || Number(cost.bytes ?? 0) <= budget.transfer;
  if (blocking.length > 0) {
    return {
      rerun: true,
      tone: 'attention',
      label: '建议按即时图版重跑',
      reason: blocking.length + ' 笔图版在可见核样期间超过 ' + budget.longest + ' ms 预算',
      cases: blocking.map(transfer => transfer.caseId ?? transfer.key),
    };
  }
  if (backgroundSlow.length > 0) {
    return {
      rerun: false,
      tone: 'muted',
      label: '慢图版仅在后台传输，已留在资源账上，未耽误可见核样',
      reason: backgroundSlow.length + ' 笔图版传输全程位于后台',
      cases: backgroundSlow.map(transfer => transfer.caseId ?? transfer.key),
    };
  }
  const longest = cost?.longest ?? 0;
  if (!bytesPass || longest > budget.longest) {
    return {
      rerun: true,
      tone: 'attention',
      label: '建议按即时图版重跑',
      reason: '传输总量或最慢整项超出预算',
      cases: [],
    };
  }
  return {
    rerun: false,
    tone: 'success',
    label: '图版传输符合预算',
    reason: '',
    cases: [],
  };
}

// Long-lived tracker owned by the Desk. It keeps the full visibility edge
// history (the run journal is capped) and the plate-request markers so every
// transfer — including repeats on the same path — keeps its own attribution.
export class PlateAccount {
  #timeline = createVisibilityTimeline('visible');
  #requests = new Map();

  constructor(initialState = 'visible') {
    if (initialState === 'hidden') this.#timeline.initialState = 'hidden';
  }

  observe(event) {
    if (!event || typeof event.kind !== 'string') return;
    if (event.kind === 'visibilitychange') recordVisibility(this.#timeline, event);
    if (event.kind === 'plate-request' && event.detail && event.detail.id) {
      this.#requests.set(event.detail.id, {
        id: event.detail.id,
        plate: event.detail.plate ?? null,
        profile: event.detail.profile ?? null,
        at: event.at,
        state: event.state,
      });
    }
  }

  transfers(rows) {
    return attributePlateTransfers(rows, this.#timeline, this.#requests);
  }

  gate(cost, rows) {
    return resolveResourceGate(cost, this.transfers(rows ?? cost?.entries ?? []));
  }

  get transitions() {
    return this.#timeline.transitions.slice();
  }
}
