'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const { parameterCount } = require('../scripts/session-db.js');
const source = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');

function harness(t, { modern = true, folders = true, platform = 'win32' } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const start = source.indexOf('const SESSION_COPY_COLUMNS');
  const end = source.indexOf('async function createForkSession', start);
  const paramsStart = source.indexOf('function sessionDatabaseParams(');
  const paramsEnd = source.indexOf('function sqliteRun(', paramsStart);
  const h = { db };
  const ctx = vm.createContext({
    PROFILE: { kind: 'workbuddy' }, process: { platform }, codeBuddyFiles: null, parameterCount,
    assertSessionAccountIdentity: uid => uid === 'target-alias' ? 'target' : uid,
    sqliteQuery: async (sql, params = []) => db.prepare(sql).all(...params),
    sqliteRun: async (sql, params) => {
      h.beforeInsert?.();
      db.prepare(sql).run(...ctx.sessionDatabaseParams(sql, params));
    },
  });
  vm.runInContext(source.slice(start, end) + source.slice(paramsStart, paramsEnd), ctx);
  const columns = vm.runInContext('SESSION_COPY_COLUMNS.join(", ")', ctx);
  db.exec('CREATE TABLE sessions (' + columns + (modern ? ', space_id' : '') + ')');
  if (modern) db.exec('CREATE TABLE spaces (id TEXT PRIMARY KEY, user_id, primary_folder_path, create_folder_path, status, deleted_at, transport)');
  if (modern && folders) db.exec('CREATE TABLE space_folders (space_id, path)');
  h.add = (id, owner, cwd, status = 'active', deletedAt = -1, transport = 'local') => {
    db.prepare('INSERT INTO spaces VALUES (?, ?, ?, NULL, ?, ?, ?)').run(id, owner, cwd, status, deletedAt, transport);
  };
  h.copy = (id, cwd, fields = {}, bindSpace) => ctx.insertCopiedSession({ id: 'source', cwd, ...fields }, 'target-alias', id, bindSpace);
  h.row = id => ({ ...db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) });
  return h;
}

test('new copies bind only a unique active local space owned by the target account', async t => {
  const h = harness(t);
  const cwd = 'C:\\Work\\Project';
  h.add('source-space', 'source', cwd);
  h.add('target-space', 'target', 'c:/work/project/');
  h.add('archived', 'target', cwd, 'archived');
  h.add('deleted', 'target', cwd, 'active', 10);
  h.add('cloud', 'target', cwd, 'active', -1, 'cloud');
  h.db.prepare('INSERT INTO space_folders VALUES (?, ?)').run('target-space', cwd);
  await h.copy('bound', cwd);
  assert.equal(h.row('bound').user_id, 'target');
  assert.equal(h.row('bound').space_id, 'target-space');

  h.add('ambiguous', 'target', 'D:\\other');
  h.db.prepare('INSERT INTO space_folders VALUES (?, ?)').run('ambiguous', cwd);
  await h.copy('ambiguous-copy', cwd);
  assert.equal(h.row('ambiguous-copy').space_id, null);
});

test('space ownership is checked at insert time and older databases, tasks, and imports remain compatible', async t => {
  const h = harness(t, { folders: false, platform: 'darwin' });
  h.add('target-space', 'target', '/Work/Project');
  await h.copy('case-mismatch', '/work/project');
  await h.copy('task', '/Work/Project', { is_playground: 1 });
  await h.copy('import', '/Work/Project', {}, false);
  h.beforeInsert = () => h.db.exec("UPDATE spaces SET user_id = 'source' WHERE id = 'target-space'");
  await h.copy('concurrent-owner-change', '/Work/Project');
  for (const id of ['case-mismatch', 'task', 'import', 'concurrent-owner-change']) assert.equal(h.row(id).space_id, null);

  const legacy = harness(t, { modern: false });
  await legacy.copy('legacy', '/Work/Project');
  assert.equal(legacy.row('legacy').user_id, 'target');
});
