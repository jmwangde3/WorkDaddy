'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../scripts/inject.js'), 'utf8');

function harness() {
  const requests = [], reports = [], toasts = [];
  const nodes = Object.fromEntries(['title', 'body', 'ok', 'cancel'].map(id => {
    const classes = new Set(), attrs = new Map();
    return ['#wbs-sess-modal-' + id, {
      textContent: '', disabled: false, focus() {},
      classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
      setAttribute: (name, value) => attrs.set(name, value),
      getAttribute: name => attrs.get(name),
      removeAttribute: name => attrs.delete(name),
    }];
  }));
  const body = nodes['#wbs-sess-modal-body'];
  const ok = nodes['#wbs-sess-modal-ok'];
  const select = { value: '', disabled: false, addEventListener(name, fn) { this[name] = fn; } };
  body.querySelector = () => body.innerHTML?.includes('wbs-sess-target') ? select : null;
  const ctx = vm.createContext({
    alive: true, document: { title: '' }, root: { querySelector: id => nodes[id] },
    sessionsState: { list: [{ id: 'first', user_id: 'source', title: 'First session' }] },
    esc: String, escAttr: String, wbsTranslateString: String, WBS_LANGUAGE: 'zh',
    toast(message, error) { toasts.push({ message, error }); }, loadSessions() {},
    showSessModal(show) { ctx.open = show; if (!show) ok.onclick = null; },
    showSessionCopyDetails(report, tab) { reports.push({ report, tab }); },
    api(route, options) { return new Promise((resolve, reject) => requests.push({ route, options, resolve, reject })); },
  });
  const start = source.indexOf('    function openCopyModal(');
  vm.runInContext(source.slice(start, source.indexOf('    // 删除弹窗：确认框', start)), ctx);
  vm.runInContext(source.slice(source.indexOf('    function sessionCopyFailedItems('), source.indexOf('    function sessionCopyItemFailed(')), ctx);
  return { ctx, requests, reports, toasts, body, ok, select, cancel: nodes['#wbs-sess-modal-cancel'] };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
async function selectTarget(h) {
  h.requests[0].resolve({ accounts: [{ uid: 'source' }, { uid: 'target' }] });
  await flush();
  assert.equal(h.ok.disabled, true);
  assert.doesNotMatch(h.body.innerHTML, /value="source"/);
  h.select.value = 'target';
  h.select.change();
}

test('manual sync opens before accounts load and sends one request while busy', async () => {
  const h = harness(), selected = ['first'];
  h.ctx.openCopyModal(selected);
  selected.push('later-selection');
  assert.equal(h.ctx.open, true);
  assert.equal(h.ok.disabled, true);
  assert.match(h.body.innerHTML, /加载目标账号/);
  assert.equal(h.requests[0].route, '/api/accounts');
  await selectTarget(h);
  h.ok.onclick(); h.ok.onclick();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].route, '/api/sessions/copy');
  assert.deepEqual(JSON.parse(h.requests[1].options.body), { ids: ['first'], targetUid: 'target' });
  assert.equal(h.ok.disabled, true);
  assert.equal(h.ok.classList.contains('is-loading'), true);
  assert.equal(h.ok.getAttribute('aria-busy'), 'true');
  assert.equal(h.select.disabled, true);
  assert.equal(h.cancel.textContent, '后台运行');
  h.requests[1].resolve({ copied: 1, skipped: 1 });
  await flush();
  assert.equal(h.ctx.open, false);
  assert.match(h.toasts[0].message, /跳过 1/);
});

test('manual sync renders the failed tab for both mixed and all-failed results', async () => {
  for (const copied of [1, 0]) {
    const h = harness();
    h.ctx.openCopyModal(['first']);
    await selectTarget(h);
    h.ok.onclick();
    const report = { copied, failed: 1, details: [{ id: 'first', status: 'failed', error: '源会话不存在' }] };
    if (copied) h.requests[1].resolve(report);
    else h.requests[1].reject(Object.assign(new Error('sync failed'), { payload: report }));
    await flush();
    assert.equal(h.ctx.open, false);
    assert.equal(h.reports[0].tab, 'failed');
    assert.equal(h.reports[0].report.details[0].label, 'First session');
    assert.equal(h.reports[0].report.details[0].error, '源会话不存在');
  }
});

test('a transport failure allows retry and a background request still prevents duplicate submission', async () => {
  const h = harness();
  h.ctx.openCopyModal(['first']);
  await selectTarget(h);
  h.ok.onclick();
  h.requests[1].reject(new Error('offline'));
  await flush();
  assert.equal(h.ctx.open, true);
  assert.equal(h.ok.disabled, false);
  assert.equal(h.select.disabled, false);
  assert.equal(h.ok.classList.contains('is-loading'), false);
  h.ok.onclick();
  h.ctx.showSessModal(false);
  h.ctx.openCopyModal(['first']);
  assert.equal(h.requests.length, 3);
  h.requests[2].resolve({ copied: 1 });
  await flush();
  assert.equal(h.ctx.open, false);
  h.ctx.openCopyModal(['first']);
  assert.equal(h.requests.length, 4);
});

test('a dismissed account-loading dialog stays closed when accounts arrive', async () => {
  const h = harness();
  h.ctx.openCopyModal(['first']);
  h.ctx.showSessModal(false);
  h.requests[0].resolve({ accounts: [{ uid: 'target' }] });
  await flush();
  assert.equal(h.ctx.open, false);
  assert.equal(h.ok.onclick, null);
  assert.equal(h.select.change, undefined);
});
