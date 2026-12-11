import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startServer } from '../server/http.mjs';
import { launch } from './cdp.mjs';

async function openReader(server, browser) {
  const session = await browser.context();
  const page = await session.page();
  await page.go(server.origin);
  await page.ready();
  await page.activate();
  await page.wait('document.visibilityState === "visible"');
  return { session, page };
}

async function plateModel(page) {
  return page.js(`(() => {
    const tr = document.querySelector('.plate-transfer-table tbody tr.plate-transfer');
    if (!tr) return null;
    return {
      caseId: tr.dataset.case,
      path: tr.dataset.path,
      totalMs: Number(tr.dataset.totalMs),
      foregroundMs: Number(tr.dataset.foregroundMs),
      backgroundMs: Number(tr.dataset.backgroundMs),
      backgroundOnly: tr.dataset.backgroundOnly === 'true',
      blocksProof: tr.dataset.blocksProof === 'true',
      text: tr.textContent,
    };
  })()`);
}

test('segmented plate across a reference-tab switch is one transfer with foreground/background split and rerun hint', { timeout: 45000 }, async () => {
  const server = await startServer({ port: 0 });
  let browser;
  try {
    browser = await launch();
    const { session, page } = await openReader(server, browser);
    await page.value('#profile-option', 'staged');
    assert.equal(await page.js('document.querySelector("#profile-option").value'), 'staged');
    await page.click('#begin-run');
    await page.click('#load-plate');

    // Switch to the independent reference tab while the segmented response is in flight.
    const reference = await session.page();
    await reference.go(server.origin + '/reference');
    await reference.activate();
    await page.wait('document.visibilityState === "hidden"', 'reader hidden while plate loading');
    await page.wait('document.querySelector("#plate-holder img")?.naturalWidth === 920', 'segmented plate decoded in background');

    // Return to the reader and open the resource panel.
    await page.activate();
    await page.wait('document.visibilityState === "visible"', 'reader back to foreground');
    await page.click('button[data-tab="resources"]');
    await page.wait('document.querySelectorAll(".plate-transfer-table tbody tr.plate-transfer").length === 1', 'one plate transfer row');

    const model = await plateModel(page);
    assert.ok(model, 'plate transfer row rendered');
    assert.match(model.caseId, /^[0-9a-f]{8}$/);
    assert.equal(model.path, '/plates/fog.svg');
    assert.ok(model.totalMs >= 1600, 'whole segment is one ~1700ms duration, got ' + model.totalMs);
    assert.ok(model.foregroundMs >= 0);
    assert.ok(model.backgroundMs >= 1000, 'most wait elapsed in background, got ' + model.backgroundMs);
    assert.ok(model.foregroundMs <= 1000);
    assert.ok(Math.abs(model.foregroundMs + model.backgroundMs - model.totalMs) <= 3,
      'split sums to the single total: ' + JSON.stringify(model));
    assert.equal(model.backgroundOnly, false, 'request was opened from the visible reader');
    assert.equal(model.blocksProof, true);
    assert.match(model.text, /前台\s*\d+\s*ms/);
    assert.match(model.text, /后台\s*\d+\s*ms/);
    assert.match(model.text, /分段图版/);

    assert.match(await page.text('#resource-gate'), /建议按即时图版重跑/);
    assert.equal(await page.js('document.querySelector("#rerun-instant").hidden'), false);

    // The generic resource table lists exactly one plate row for this transfer,
    // carrying the same case identity and the two split columns.
    const mainPlateCases = await page.js(`Array.from(document.querySelectorAll('#resource-list table tbody tr[data-asset="plate"]')).map(tr => ({
      cs: tr.dataset.case, fg: tr.children[5]?.textContent, bg: tr.children[6]?.textContent,
    }))`);
    assert.deepEqual(mainPlateCases, [{ cs: model.caseId, fg: model.foregroundMs + ' ms', bg: model.backgroundMs + ' ms' }]);

    // The browser performance timeline has exactly one request for the path,
    // and the loopback server recorded the same unique transfer.
    const perfCases = await page.js(`performance.getEntriesByType('resource')
      .filter(e => e.name.includes('/plates/fog.svg')).map(e => new URL(e.name).searchParams.get('case'))`);
    assert.deepEqual(perfCases, [model.caseId]);
    const requests = (await (await fetch(server.origin + '/local/requests')).json()).requests;
    assert.ok(requests.some(row => row.url.includes('case=' + model.caseId) && row.status === 'sent'
      && row.elapsedMs >= 1600), 'server ledger holds this exact transfer');

    // Sealing the round preserves the per-transfer accounting in the handover record.
    await page.click('#finish-run');
    const record = await page.js('JSON.parse(localStorage.getItem("tlp:records")).at(-1)');
    assert.equal(record.costs.plateTransfers.length, 1);
    assert.equal(record.costs.plateTransfers[0].caseId, model.caseId);
    assert.equal(record.costs.plateTransfers[0].blocksProof, true);
    assert.equal(record.costs.plateGate.rerun, true);
    await session.close();
  } finally {
    await browser?.close();
    await server.close();
  }
});

test('a purely background plate transfer stays in the resource ledger without the rerun hint', { timeout: 45000 }, async () => {
  const server = await startServer({ port: 0 });
  let browser;
  try {
    browser = await launch();
    const { session, page } = await openReader(server, browser);
    await page.value('#profile-option', 'staged');
    await page.click('#begin-run');

    // Put the reader in the background first, then open the plate from it.
    const reference = await session.page();
    await reference.go(server.origin + '/reference');
    await reference.activate();
    await page.wait('document.visibilityState === "hidden"', 'reader hidden before plate request');
    await page.click('#load-plate');
    await page.wait('document.querySelector("#plate-holder img")?.naturalWidth === 920', 'background plate decoded');

    // Inspect the resource panel while the reader is still in the background.
    await page.click('button[data-tab="resources"]');
    await page.wait('document.querySelectorAll(".plate-transfer-table tbody tr.plate-transfer").length === 1', 'background transfer row');
    const model = await plateModel(page);
    assert.ok(model);
    assert.equal(model.foregroundMs, 0, 'no foreground slice for a pure background transfer');
    assert.ok(model.backgroundMs >= 1600, 'full segmented wait attributed to background, got ' + model.backgroundMs);
    assert.equal(model.backgroundOnly, true);
    assert.equal(model.blocksProof, false);
    assert.match(model.text, /后台\s*1?\d+\s*ms/);

    const gate = await page.text('#resource-gate');
    assert.doesNotMatch(gate, /重跑/);
    assert.match(gate, /后台/);
    assert.equal(await page.js('document.querySelector("#rerun-instant").hidden'), true);

    const plateRows = await page.js(`Array.from(document.querySelectorAll('#resource-list table tbody tr[data-asset="plate"]')).length`);
    assert.equal(plateRows, 1, 'background transfer still listed in the resource ledger');

    await page.click('#finish-run');
    const record = await page.js('JSON.parse(localStorage.getItem("tlp:records")).at(-1)');
    assert.equal(record.costs.plateTransfers[0].backgroundOnly, true);
    assert.equal(record.costs.plateGate.rerun, false);
    await session.close();
  } finally {
    await browser?.close();
    await server.close();
  }
});

test('requesting the same plate path again records two independently checkable transfers', { timeout: 45000 }, async () => {
  const server = await startServer({ port: 0 });
  let browser;
  try {
    browser = await launch();
    const { session, page } = await openReader(server, browser);
    await page.value('#profile-option', 'quick');
    await page.click('#begin-run');
    await page.click('#load-plate');
    await page.wait('document.querySelector("#plate-holder img")?.naturalWidth === 920', 'first quick plate');
    await page.click('#load-plate');
    await page.wait(`performance.getEntriesByType('resource').filter(e=>e.name.includes('/plates/fog.svg')).length === 2`, 'two same-path requests');
    await page.wait('document.querySelector("#plate-holder img")?.naturalWidth === 920', 'second quick plate decoded');

    await page.click('button[data-tab="resources"]');
    await page.wait('document.querySelectorAll(".plate-transfer-table tbody tr.plate-transfer").length === 2', 'two transfer rows');
    const models = await page.js(`Array.from(document.querySelectorAll('.plate-transfer-table tbody tr.plate-transfer')).map(tr => ({
      caseId: tr.dataset.case, path: tr.dataset.path, totalMs: Number(tr.dataset.totalMs),
      fg: Number(tr.dataset.foregroundMs), bg: Number(tr.dataset.backgroundMs),
    }))`);
    assert.equal(models.length, 2);
    assert.equal(models[0].path, '/plates/fog.svg');
    assert.equal(models[1].path, '/plates/fog.svg');
    assert.notEqual(models[0].caseId, models[1].caseId);
    assert.ok(models.every(model => model.fg + model.bg > 0));

    const requests = (await (await fetch(server.origin + '/local/requests')).json()).requests
      .filter(row => row.url.includes('/plates/fog.svg'));
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map(row => row.url.split('case=')[1]).sort(),
      models.map(model => model.caseId).sort());
    await session.close();
  } finally {
    await browser?.close();
    await server.close();
  }
});
