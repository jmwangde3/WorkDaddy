'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { readWorkspaceDisplayNames } = require('../scripts/lib.js');

test('read official workspace names by full path with WorkBuddy Windows drive normalization', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workdaddy-workspace-names-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'workspace-display-names.json');
  const renamed = 'c:/users/example/workbuddy/2026-11-30/';
  const mac = '/Users/example/Projects/Workspace';
  const paths = [renamed, 'c:/elsewhere/2026-11-30', mac, mac.toLowerCase(), '/missing', '', null];
  await fs.writeFile(file, JSON.stringify({ version: 1, workspaces: {
    current: { id: 'current', path: 'C:\\Users\\Example\\WorkBuddy\\2026-11-30', displayName: ' 工程 ', updatedAt: 20 },
    legacy: { id: 'legacy', path: renamed, displayName: '旧名称', updatedAt: 10 },
    mac: { id: 'mac', path: mac, displayName: '资料' },
    invalid: { id: 'invalid', path: '/missing', displayName: '  ' },
  } }));
  assert.deepEqual(await readWorkspaceDisplayNames(root, paths), new Map([[renamed, '工程'], [mac, '资料']]));

  await fs.writeFile(file, JSON.stringify({ version: 1, workspaces: {
    current: { id: 'current', path: renamed, displayName: '新名称' },
  } }));
  assert.deepEqual(await readWorkspaceDisplayNames(root, paths), new Map([[renamed, '新名称']]));
});

test('missing or invalid official workspace name stores allow the directory fallback', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workdaddy-workspace-names-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.deepEqual(await readWorkspaceDisplayNames(root, ['/workspace']), new Map());
  await fs.writeFile(path.join(root, 'workspace-display-names.json'), '{');
  assert.deepEqual(await readWorkspaceDisplayNames(root, ['/workspace']), new Map());
});
