import { describeEvent } from '../experiments/runs.mjs';
import { comparisonRows } from '../evidence/compare.mjs';
import { assessRecord } from '../evidence/bundle.mjs';
import { checkDelivery } from '../experiments/budgets.mjs';
import { installOptions } from './shell.mjs';

function item(name, text, className) {
  const element = document.createElement(name);
  if (text !== undefined && text !== null) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function formatDate(ms) {
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(ms);
}

function table(host, labels, records) {
  if (!records.length) {
    host.replaceChildren(item('p', '暂无记录', 'empty'));
    return;
  }
  const t = item('table', null, 'records-table');
  const head = item('thead');
  const titles = item('tr');
  for (const label of labels) {
    const th = item('th', label);
    th.scope = 'col';
    titles.append(th);
  }
  head.append(titles);
  const body = item('tbody');
  for (const { cells, detail, dataset, className } of records) {
    const tr = item('tr', null, className || null);
    if (dataset) {
      for (const [key, value] of Object.entries(dataset)) tr.dataset[key] = value ?? '';
    }
    for (const [index, value] of cells.entries()) {
      tr.append(item('td', value, index === 0 ? 'table-key' : null));
    }
    if (detail) {
      const td = item('td');
      td.append(detail);
      tr.append(td);
    }
    body.append(tr);
  }
  t.append(head, body);
  host.replaceChildren(t);
}

function detailDisclosure(raw) {
  const d = item('details');
  d.append(item('summary', '原始项'));
  const pre = item('pre', JSON.stringify(raw, null, 2));
  d.append(pre);
  return d;
}

export function showTimeline(host, status, journal) {
  status.textContent = '最近 ' + journal.length + ' 条';
  table(host, ['事件', '文档时刻', '状态', '观察', '细节'], journal.slice().reverse().map(row => ({
    cells: [row.label, Math.round(row.at) + ' ms', row.state, describeEvent(row)],
    detail: detailDisclosure(row),
  })));
}

function msText(value) {
  return Number.isFinite(value) ? Math.round(value) + ' ms' : '—';
}

export function showPlateTransfers(host, transfers) {
  if (!host) return;
  host.replaceChildren();
  if (!transfers.length) {
    host.append(item('p', '打开图版后，每一笔图版请求单独列为一笔整段耗时，并拆分前台与后台时间；同一路径再次请求会各记一笔。', 'empty'));
    return;
  }
  const tableEl = item('table', null, 'records-table plate-transfer-table');
  const head = item('thead');
  const headRow = item('tr');
  for (const label of ['图版请求', '响应条件', '整段（一笔）', '前台耗时', '后台耗时', '分段核对']) {
    headRow.append(item('th', label));
  }
  head.append(headRow);
  const body = item('tbody');
  for (const transfer of transfers) {
    const tr = item('tr', null, 'plate-transfer'
      + (transfer.backgroundOnly ? ' is-background-only' : '')
      + (transfer.blocksProof ? ' is-blocking' : ''));
    tr.dataset.case = transfer.caseId ?? '';
    tr.dataset.key = transfer.key ?? '';
    tr.dataset.path = transfer.path ?? '';
    tr.dataset.totalMs = String(Math.round(transfer.totalMs ?? 0));
    tr.dataset.foregroundMs = String(Math.round(transfer.foregroundMs ?? 0));
    tr.dataset.backgroundMs = String(Math.round(transfer.backgroundMs ?? 0));
    tr.dataset.backgroundOnly = String(Boolean(transfer.backgroundOnly));
    tr.dataset.blocksProof = String(Boolean(transfer.blocksProof));

    const requestTd = item('td', null, 'table-key');
    requestTd.append(item('strong', transfer.path));
    requestTd.append(item('small', '请求编号 ' + (transfer.caseId || '—') + (transfer.plate ? ' · ' + transfer.plate : ''), 'plate-case'));
    tr.append(requestTd);
    tr.append(item('td', transfer.profileLabel ?? transfer.profile ?? '—'));

    const totalTd = item('td');
    totalTd.append(item('span', msText(transfer.totalMs), 'plate-total-ms'));
    totalTd.append(item('small', '整段只列一笔', 'plate-once'));
    tr.append(totalTd);

    const foregroundTd = item('td', null, 'plate-fg');
    foregroundTd.dataset.ms = String(Math.round(transfer.foregroundMs ?? 0));
    foregroundTd.append(item('span', '前台 ' + msText(transfer.foregroundMs)));
    tr.append(foregroundTd);

    const backgroundTd = item('td', null, 'plate-bg');
    backgroundTd.dataset.ms = String(Math.round(transfer.backgroundMs ?? 0));
    backgroundTd.append(item('span', '后台 ' + msText(transfer.backgroundMs)));
    tr.append(backgroundTd);

    const verdictTd = item('td');
    const splitBar = item('span', null, 'plate-split-bar');
    const total = Math.max(1, (transfer.foregroundMs ?? 0) + (transfer.backgroundMs ?? 0));
    const foregroundBar = item('span', null, 'bar-fg');
    foregroundBar.style.width = (100 * (transfer.foregroundMs ?? 0) / total) + '%';
    const backgroundBar = item('span', null, 'bar-bg');
    backgroundBar.style.width = (100 * (transfer.backgroundMs ?? 0) / total) + '%';
    splitBar.append(foregroundBar, backgroundBar);
    verdictTd.append(splitBar);
    let verdict;
    let tone;
    if (transfer.blocksProof) {
      verdict = '可见核样等待超时 · 建议即时图版';
      tone = 'plate-verdict attention';
    } else if (transfer.backgroundOnly) {
      verdict = '纯后台传输 · 已留在资源账';
      tone = 'plate-verdict muted';
    } else {
      verdict = '前台等待在预算内';
      tone = 'plate-verdict success';
    }
    verdictTd.append(item('span', verdict, tone));
    tr.append(verdictTd);
    body.append(tr);
  }
  tableEl.append(head, body);
  host.append(tableEl);
}

export function showResources(refs, costs, modules, account = null) {
  const result = checkDelivery(costs);
  const gate = account?.gate ?? null;
  refs.gate.textContent = gate ? gate.label : result.label;
  refs.gate.className = gate ? gate.tone : result.pass ? 'success' : 'attention';
  refs.gate.dataset.verdict = gate ? (gate.rerun ? 'rerun-instant' : gate.tone) : result.pass ? 'success' : 'attention';
  if (refs.rerun) refs.rerun.hidden = !gate?.rerun;

  const transfers = account?.transfers ?? [];
  const transferByKey = new Map(transfers.map(transfer => [transfer.key, transfer]));
  const list = item('dl', null, 'transfers');
  const groups = [
    ['图版传输', costs.plateBytes + ' B'],
    ['模块传输', costs.moduleBytes + ' B'],
    ['最慢整项', costs.longest + ' ms'],
  ];
  if (transfers.length) {
    const foregroundTotal = Math.round(transfers.reduce((sum, transfer) => sum + (transfer.foregroundMs ?? 0), 0));
    const backgroundTotal = Math.round(transfers.reduce((sum, transfer) => sum + (transfer.backgroundMs ?? 0), 0));
    groups.push(['图版前台合计', foregroundTotal + ' ms']);
    groups.push(['图版后台合计', backgroundTotal + ' ms']);
  }
  for (const [name, amount] of groups) {
    const pair = item('div');
    pair.append(item('dt', name), item('dd', amount));
    list.append(pair);
  }
  refs.total.replaceChildren(list);
  const entries = costs.entries.slice().reverse().map(row => {
    const transfer = transferByKey.get(row.key) ?? null;
    return {
      cells: [
        row.path,
        Math.round(row.start) + ' ms',
        Math.round(row.end) + ' ms',
        row.transfer + ' B',
        Math.round(row.ms) + ' ms',
        transfer ? msText(transfer.foregroundMs) : '—',
        transfer ? msText(transfer.backgroundMs) : '—',
      ],
      detail: detailDisclosure(row),
      dataset: {
        resourceKey: row.key,
        asset: row.asset ?? '',
        case: transfer?.caseId ?? '',
      },
      className: transfer?.backgroundOnly ? 'row-background-only' : transfer?.blocksProof ? 'row-blocking' : '',
    };
  });
  table(refs.list, ['本地资源', '起点', '完成', '传输', '跨度', '前台', '后台', '细节'], entries);
  showPlateTransfers(refs.plates, transfers);
  refs.chunks.replaceChildren();
  for (const module of modules) {
    const li = item('li');
    li.append(item('strong', module.path));
    li.append(item('span', '原始 ' + module.sourceBytes + ' B / gzip ' + module.gzip + ' B'));
    li.append(item('span', module.requested ? '本页已见请求' : '尚无浏览器请求'));
    refs.chunks.append(li);
  }
}

export function showNotes(list, notes) {
  list.replaceChildren();
  for (const note of notes.slice().reverse()) {
    const row = item('li', null, note.resolved ? 'note resolved' : 'note');
    const body = item('p', note.text);
    const meta = item('small', note.quoted);
    const label = item('label', null, 'note-resolve');
    const input = item('input');
    input.type = 'checkbox';
    input.checked = note.resolved;
    input.dataset.resolve = note.id;
    label.append(input, item('span', '已处理'));
    row.append(body, meta, label);
    list.append(row);
  }
}

export function showCoverage(list, sections) {
  list.replaceChildren();
  for (const section of sections) {
    const row = item('li');
    const meter = item('meter');
    meter.min = 0;
    meter.max = 1;
    meter.value = section.visible;
    meter.setAttribute('aria-label', section.title + '入窗比例');
    const percent = Math.round(100 * section.visible) + '%';
    row.dataset.section = section.section;
    row.append(item('span', section.title), meter, item('strong', percent));
    list.append(row);
  }
}

export function showArchive(host, records, actions) {
  host.replaceChildren();
  if (!records.length) {
    host.append(item('li', '封存后可在此打开交接材料。', 'empty'));
    return;
  }
  for (const record of records.slice().reverse()) {
    const row = item('li', null, 'archive-row');
    row.dataset.record = record.id;
    const head = item('div');
    const state = assessRecord(record);
    head.append(item('strong', record.title));
    head.append(item('small', formatDate(record.time[0]) + ' · ' + record.imprint + ' · ' + state.title));
    const buttons = item('div', null, 'archive-actions');
    const review = item('a', '检视', 'button');
    review.setAttribute('href', '/review?record=' + encodeURIComponent(record.id));
    review.target = '_blank';
    review.rel = 'noopener';
    const json = item('button', '交接 JSON');
    const print = item('button', '纸面 HTML');
    json.addEventListener('click', () => actions.json(record));
    print.addEventListener('click', () => actions.print(record));
    print.disabled = !record.proof;
    buttons.append(review, json, print);
    row.append(head, buttons);
    host.append(row);
  }
}

export function chooseRecords(leftSelect, rightSelect, records) {
  const leftValue = leftSelect.value;
  const rightValue = rightSelect.value;
  const options = records.map(record => [record.id, record.title]);
  installOptions(leftSelect, options);
  installOptions(rightSelect, options);
  leftSelect.value = records.some(row => row.id === leftValue) ? leftValue : records.at(-2)?.id ?? '';
  rightSelect.value = records.some(row => row.id === rightValue) ? rightValue : records.at(-1)?.id ?? '';
}

export function showComparison(host, status, compare, left, right) {
  if (!compare || left.id === right.id) {
    status.textContent = '请选择两次独立的封存实验。';
    host.replaceChildren();
    return;
  }
  if (compare.different.length) {
    status.textContent = '条件不同 · ' + compare.different.join('、');
  } else {
    status.textContent = '设定一致 · 右列 - 左列 ' + compare.delta + ' ms';
  }
  const facts = comparisonRows(left, right, compare);
  if (compare.drift) {
    facts.push(['取样顶线偏移', '参考', compare.drift.offset + ' CSS px']);
  }
  table(host, ['项目', '左列', '右列'], facts.map(cells => ({ cells })));
}

