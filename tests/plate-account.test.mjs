import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PlateAccount,
  attributePlateTransfer,
  attributePlateTransfers,
  createVisibilityTimeline,
  recordVisibility,
  resolveResourceGate,
  splitVisibility,
} from '../experiments/plate-ledger.mjs';

function timeline(transitions, initialState = 'visible') {
  const tl = createVisibilityTimeline(initialState);
  for (const row of transitions) recordVisibility(tl, row);
  return tl;
}

function plateRow(overrides = {}) {
  return {
    key: '/plates/fog.svg?profile=staged&case=abc12345 @1000',
    path: '/plates/fog.svg',
    search: '?profile=staged&case=abc12345',
    start: 1000,
    end: 2704,
    ms: 1704,
    transfer: 2930,
    asset: 'plate',
    ...overrides,
  };
}

test('splits one transfer interval into foreground and background slices', () => {
  // visible [0,100), hidden [100,300), visible [300,400]
  const tl = timeline([
    { at: 100, state: 'hidden' },
    { at: 300, state: 'visible' },
  ]);
  const split = splitVisibility(0, 400, tl);
  assert.equal(split.foregroundMs, 200);
  assert.equal(split.backgroundMs, 200);
  assert.deepEqual(split.parts.map(part => [part.state, part.ms]), [
    ['visible', 100],
    ['hidden', 200],
    ['visible', 100],
  ]);
});

test('attributes a mid-flight tab switch: request started visible, most wait background', () => {
  // Mirrors the narrated flow: plate starts at 1137, reader hides at 1159,
  // response ends at 2842 while hidden.
  const tl = timeline([{ at: 1159, state: 'hidden' }]);
  const requests = new Map([
    ['c0ca01f1', { id: 'c0ca01f1', state: 'visible', at: 1115 }],
  ]);
  const row = plateRow({
    key: '/plates/fog.svg?profile=staged&case=c0ca01f1 @1137.4',
    search: '?profile=staged&case=c0ca01f1',
    start: 1137.4,
    end: 2842.2,
    ms: 1704.8,
  });
  const transfer = attributePlateTransfer(row, tl, requests);
  assert.equal(transfer.caseId, 'c0ca01f1');
  assert.equal(transfer.profile, 'staged');
  assert.equal(transfer.profileLabel, '分段图版');
  assert.equal(transfer.initiatedVisible, true);
  assert.equal(transfer.backgroundOnly, false);
  assert.equal(transfer.blocksProof, true);
  assert.ok(transfer.foregroundMs > 15 && transfer.foregroundMs < 60);
  assert.ok(transfer.backgroundMs > 1600);
  assert.ok(Math.abs(transfer.foregroundMs + transfer.backgroundMs - transfer.totalMs) <= 1);
  const gate = resolveResourceGate({ bytes: 1200, longest: 1704.8 }, [transfer]);
  assert.equal(gate.rerun, true);
  assert.equal(gate.label, '建议按即时图版重跑');
});

test('a purely background transfer stays accounted but never triggers the rerun hint', () => {
  // Reader already hidden at 778; plate interval [973.5, 2677.5] is all hidden.
  const tl = timeline([
    { at: 505, state: 'hidden' },
    { at: 723, state: 'visible' },
    { at: 778, state: 'hidden' },
  ]);
  const requests = new Map([
    ['773130ff', { id: '773130ff', state: 'hidden', at: 949 }],
  ]);
  const row = plateRow({
    key: '/plates/fog.svg?profile=staged&case=773130ff @973.5',
    search: '?profile=staged&case=773130ff',
    start: 973.5,
    end: 2677.5,
    ms: 1704,
  });
  const transfer = attributePlateTransfer(row, tl, requests);
  assert.equal(transfer.foregroundMs, 0);
  assert.equal(transfer.backgroundMs, 1704);
  assert.equal(transfer.initiatedVisible, false);
  assert.equal(transfer.backgroundOnly, true);
  assert.equal(transfer.slow, true);
  assert.equal(transfer.blocksProof, false);
  const gate = resolveResourceGate({ bytes: 2930, longest: 1704 }, [transfer]);
  assert.equal(gate.rerun, false);
  assert.match(gate.label, /后台/);
  assert.doesNotMatch(gate.label, /重跑/);
});

test('re-requesting the same path yields separate transfers with independent splits', () => {
  const tl = timeline([]); // stays visible
  const rows = [
    plateRow({ key: 'a @1', search: '?profile=quick&case=aaaa1111', start: 10, end: 30, ms: 20 }),
    plateRow({ key: 'b @2', search: '?profile=quick&case=bbbb2222', start: 100, end: 125, ms: 25 }),
  ];
  const transfers = attributePlateTransfers(rows, tl);
  assert.equal(transfers.length, 2);
  assert.deepEqual(transfers.map(t => t.caseId), ['aaaa1111', 'bbbb2222']);
  assert.equal(transfers[0].foregroundMs, 20);
  assert.equal(transfers[1].foregroundMs, 25);
  const gate = resolveResourceGate({ bytes: 5860, longest: 25 }, transfers);
  assert.equal(gate.rerun, false);
  assert.equal(gate.label, '图版传输符合预算');
});

test('a slow transfer that returns to foreground while loading counts as visible waiting', () => {
  const hiddenTl = createVisibilityTimeline('hidden');
  recordVisibility(hiddenTl, { at: 1500, state: 'visible' });
  const row = plateRow({ start: 100, end: 2000, ms: 1900 });
  const transfer = attributePlateTransfer(row, hiddenTl);
  assert.equal(transfer.foregroundMs, 500);
  assert.equal(transfer.backgroundMs, 1400);
  assert.equal(transfer.backgroundOnly, false);
  assert.equal(transfer.blocksProof, true);
  const gate = resolveResourceGate({ longest: 1900 }, [transfer]);
  assert.equal(gate.rerun, true);
});

test('PlateAccount observes lifecycle events and keeps per-request markers', () => {
  const account = new PlateAccount('visible');
  account.observe({ kind: 'visibilitychange', at: 100, state: 'hidden' });
  account.observe({ kind: 'plate-request', at: 110, state: 'hidden', detail: { id: 'case-x', plate: 'fog', profile: 'staged' } });
  account.observe({ kind: 'resource', at: 200, state: 'hidden', detail: {} }); // ignored for timeline/markers
  const row = plateRow({
    key: '/plates/fog.svg?profile=staged&case=case-x @120',
    search: '?profile=staged&case=case-x',
    start: 120, end: 1820, ms: 1700,
  });
  const [transfer] = account.transfers([row, { asset: 'module', path: '/chunks/plate.mjs' }]);
  assert.equal(transfer.caseId, 'case-x');
  assert.equal(transfer.initiatedState, 'hidden');
  assert.equal(transfer.backgroundOnly, true);
  assert.equal(transfer.blocksProof, false);
  const gate = account.gate({ entries: [row], longest: 1700, bytes: 2930 }, [row]);
  assert.equal(gate.rerun, false);
  assert.match(gate.label, /后台/);
});

test('empty accounts report the standard budget label without throwing', () => {
  const gate = resolveResourceGate({ bytes: 0, longest: 0 }, []);
  assert.equal(gate.rerun, false);
  assert.equal(gate.label, '图版传输符合预算');
});
