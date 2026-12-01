'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../scripts/daemon.js'), 'utf8');
async function query(range, sizes, workspace = {}) {
  const rows = [{ id: 'old', user_id: 'owner', cwd: '/other/project', created_at: 10 }, { id: 'new', user_id: 'owner', cwd: '/fixture/project', created_at: 200 }];
  const ctx = vm.createContext({
    req: { method: 'GET' }, p: '/api/sessions', url: new URL('http://localhost/api/sessions?range=' + range), res: {}, DATA_DIR: '', PROFILE: { dataRoot: '' },
    normalizeAutoCopyLineages() {}, currentAccount: () => ({ uid: 'owner' }), sessionRangeMs: r => r === 'all' ? 0 : 100,
    sqliteQuery: async (sql, params) => { assert.ok(params.includes('owner')); return sql.includes('>= ?') ? rows.slice(1) : rows; },
    getAutoCopyRules: () => ({ sessionIds: [], workspaces: [], allLineages: {} }), canonicalWorkspace: String,
    dedupeAutoCopySessionRows: rows => rows,
    sessionSync: { readSessionSizes: async () => new Map(sizes) }, json: (_, status, body) => { assert.equal(status, 200); return body; },
    // fork 的 /api/sessions 还带接管模式状态（getRehomeRunner），切片里直接调用，
    // mock 必须提供，否则 4 条用例全部掉进 500 分支。
    getRehomeRunner: () => ({ readConfig: () => ({ enabled: false }) }),
    ...workspace,
  });
  const start = source.indexOf("  if (req.method === 'GET' && p === '/api/sessions')");
  return vm.runInContext('(async () => {' + source.slice(start, source.indexOf('  // 会话空间列表', start)) + '})()', ctx);
}
test('account total includes all sessions even when the time filter hides old sessions', async () => {
  const result = await query('today', [['old', 1000], ['new', 2000]]);
  assert.deepEqual(Array.from(result.sessions, s => s.id), ['new']);
  assert.equal(result.totalBytes, 3000);
  assert.equal((await query('all', [['old', 1000], ['new', 2000]])).totalBytes, 3000);
});
test('an unreadable session cannot silently understate the account total', async () => {
  assert.equal((await query('today', [['old', null], ['new', 2000]])).totalBytes, null);
});

test('session API adds names from the active WorkBuddy data root to matching rows', async () => {
  const result = await query('all', [['old', 1000], ['new', 2000]], {
    PROFILE: { kind: 'workbuddy', dataRoot: '/fixture/.workbuddy' },
    async readWorkspaceDisplayNames(root, paths) {
      assert.equal(root, '/fixture/.workbuddy');
      assert.deepEqual(Array.from(paths), ['/other/project', '/fixture/project']);
      return new Map([['/fixture/project', '工程']]);
    },
  });
  assert.deepEqual(Array.from(result.sessions, row => [row.cwd, row.workspaceDisplayName]), [
    ['/other/project', undefined], ['/fixture/project', '工程'],
  ]);
});

test('session listing excludes WorkBuddy background automation records', async () => {
  const rows = [
    { id: 'ordinary', user_id: 'owner', created_at: 200, is_background_automation: 0 },
    { id: 'scheduled', user_id: 'owner', created_at: 100, is_background_automation: 1 },
  ];
  const ctx = vm.createContext({
    req: { method: 'GET' }, p: '/api/sessions', url: new URL('http://localhost/api/sessions?range=all'), res: {}, DATA_DIR: '', PROFILE: { dataRoot: '' },
    normalizeAutoCopyLineages() {}, currentAccount: () => ({ uid: 'owner' }), sessionRangeMs: () => 0,
    sqliteQuery: async (sql, params) => {
      assert.ok(params.includes('owner'));
      assert.match(sql, /COALESCE\(is_background_automation, 0\) = 0/);
      return rows.filter(row => Number(row.is_background_automation || 0) === 0);
    },
    getAutoCopyRules: () => ({ sessionIds: [], workspaces: [], allLineages: {} }), canonicalWorkspace: String,
    dedupeAutoCopySessionRows: rows => rows,
    sessionSync: { readSessionSizes: async () => new Map([['ordinary', 1]]) },
    json: (_, status, body) => { assert.equal(status, 200, body && body.error); return body; },
  });
  const start = source.indexOf("  if (req.method === 'GET' && p === '/api/sessions')");
  const result = await vm.runInContext('(async () => {' + source.slice(start, source.indexOf('  // 会话空间列表', start)) + '})()', ctx);
  assert.deepEqual(result.sessions.map(session => session.id), ['ordinary']);
  const plannerStart = source.indexOf('async function buildAutoCopyPlan(');
  const plannerEnd = source.indexOf('let autoCopyTargetRevisionMigrationStarted', plannerStart);
  assert.match(source.slice(plannerStart, plannerEnd), /COALESCE\(is_background_automation, 0\) = 0/);
});
