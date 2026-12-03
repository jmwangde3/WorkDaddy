'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const JS_SAFE_INTEGER_MIN = BigInt(Number.MIN_SAFE_INTEGER);
const JS_SAFE_INTEGER_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_SESSION_ID_BATCH = 100;
const MAX_SESSION_ID_LENGTH = 200;

function loadNodeSqlite() {
  try {
    return require('node:sqlite');
  } catch (_) {
    return null;
  }
}

function parameterCount(sql) {
  const text = String(sql || '');
  let count = 0;
  let state = 'plain';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (state === 'single') {
      if (ch === "'" && next === "'") i++;
      else if (ch === "'") state = 'plain';
      continue;
    }
    if (state === 'double') {
      if (ch === '"' && next === '"') i++;
      else if (ch === '"') state = 'plain';
      continue;
    }
    if (state === 'backtick') {
      if (ch === '`' && next === '`') i++;
      else if (ch === '`') state = 'plain';
      continue;
    }
    if (state === 'bracket') {
      if (ch === ']') state = 'plain';
      continue;
    }
    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') state = 'plain';
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') { state = 'plain'; i++; }
      continue;
    }
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'backtick';
    else if (ch === '[') state = 'bracket';
    else if (ch === '-' && next === '-') { state = 'line-comment'; i++; }
    else if (ch === '/' && next === '*') { state = 'block-comment'; i++; }
    else if (ch === '?') count++;
  }
  return count;
}

function assertParameterCount(sql, params) {
  if (!Array.isArray(params)) throw new TypeError('sqlite 参数必须是数组');
  const expected = parameterCount(sql);
  if (expected !== params.length) {
    throw new Error(`sqlite 参数数量不匹配: SQL 需要 ${expected} 个，实际收到 ${params.length} 个`);
  }
}

function assertNoSqliteMetaCommands(sql) {
  const text = String(sql || '');
  let state = 'plain';
  let lineOnlyWhitespace = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '\r' || ch === '\n') {
      if (state === 'line-comment') state = 'plain';
      lineOnlyWhitespace = true;
      continue;
    }
    if (state === 'single') {
      if (ch === "'" && next === "'") { lineOnlyWhitespace = false; i++; }
      else if (ch === "'") state = 'plain';
      if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (state === 'double') {
      if (ch === '"' && next === '"') { lineOnlyWhitespace = false; i++; }
      else if (ch === '"') state = 'plain';
      if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (state === 'backtick') {
      if (ch === '`' && next === '`') { lineOnlyWhitespace = false; i++; }
      else if (ch === '`') state = 'plain';
      if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (state === 'bracket') {
      if (ch === ']') state = 'plain';
      if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (state === 'line-comment') {
      if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') { lineOnlyWhitespace = false; state = 'plain'; i++; }
      else if (ch !== ' ' && ch !== '\t') lineOnlyWhitespace = false;
      continue;
    }
    if (lineOnlyWhitespace && ch === '.') {
      throw new Error('sqlite SQL 不允许 CLI 点命令 (dot command)');
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\ufeff') lineOnlyWhitespace = false;
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'backtick';
    else if (ch === '[') state = 'bracket';
    else if (ch === '-' && next === '-') { state = 'line-comment'; i++; }
    else if (ch === '/' && next === '*') { state = 'block-comment'; i++; }
  }
}

function leadingSqlKeyword(sql) {
  const text = String(sql || '');
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index++;
    if (text[index] === '-' && text[index + 1] === '-') {
      index += 2;
      while (index < text.length && text[index] !== '\r' && text[index] !== '\n') index++;
      continue;
    }
    if (text[index] === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      if (end < 0) return '';
      index = end + 2;
      continue;
    }
    break;
  }
  const match = /^[A-Za-z]+/.exec(text.slice(index));
  return match ? match[0].toUpperCase() : '';
}

function assertNoTransactionControl(sql) {
  const keyword = leadingSqlKeyword(sql);
  if (new Set(['BEGIN', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT', 'RELEASE']).has(keyword)) {
    throw new Error(`sqlite 事务 item 不允许事务控制语句: ${keyword}`);
  }
}

function assertSingleStatement(sql) {
  if (typeof sql !== 'string') throw new TypeError('sqlite 事务 SQL 必须是字符串');
  let state = 'plain';
  let hasContent = false;
  let hasTrailingSemicolon = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (state === 'single') {
      if (ch === "'" && next === "'") i++;
      else if (ch === "'") state = 'plain';
      continue;
    }
    if (state === 'double') {
      if (ch === '"' && next === '"') i++;
      else if (ch === '"') state = 'plain';
      continue;
    }
    if (state === 'backtick') {
      if (ch === '`' && next === '`') i++;
      else if (ch === '`') state = 'plain';
      continue;
    }
    if (state === 'bracket') {
      if (ch === ']') state = 'plain';
      continue;
    }
    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') state = 'plain';
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') { state = 'plain'; i++; }
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (ch === '-' && next === '-') { state = 'line-comment'; i++; continue; }
    if (ch === '/' && next === '*') { state = 'block-comment'; i++; continue; }
    if (ch === ';') {
      if (hasTrailingSemicolon) throw new Error('sqlite 事务的每个 item 只能包含单条 SQL 语句');
      hasTrailingSemicolon = true;
      continue;
    }
    if (hasTrailingSemicolon) throw new Error('sqlite 事务的每个 item 只能包含单条 SQL 语句');
    hasContent = true;
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'backtick';
    else if (ch === '[') state = 'bracket';
  }
  if (state === 'single' || state === 'double' || state === 'backtick' || state === 'bracket' || state === 'block-comment') {
    throw new Error('sqlite 事务 SQL 包含未闭合的引号、标识符或注释');
  }
  if (!hasContent) throw new Error('sqlite 事务的每个 item 必须包含单条 SQL 语句');
  return { hasTrailingSemicolon };
}

function normalizeParameters(sql, params) {
  assertNoSqliteMetaCommands(sql);
  assertParameterCount(sql, params);
  return params.map((value) => {
    if (value === null) return value;
    if (typeof value === 'string') {
      if (value.includes('\0')) throw new TypeError('sqlite 文本参数不能包含 NUL 字符');
      return value;
    }
    if (typeof value === 'bigint') {
      if (value < JS_SAFE_INTEGER_MIN || value > JS_SAFE_INTEGER_MAX) {
        throw new RangeError('sqlite bigint 参数必须在 JavaScript 安全整数范围内');
      }
      return value;
    }
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw new RangeError('sqlite number 整数参数必须在 JavaScript 安全整数范围内');
      }
      return value;
    }
    throw new TypeError(`sqlite 不支持参数类型: ${value === undefined ? 'undefined' : typeof value}`);
  });
}

function normalizeTransactionStatements(statements) {
  if (!Array.isArray(statements) || !statements.length) throw new Error('sqlite 事务至少需要一条语句');
  return statements.map((statement) => {
    if (!statement || typeof statement.sql !== 'string') throw new TypeError('sqlite 事务语句无效');
    const statementInfo = assertSingleStatement(statement.sql);
    assertNoTransactionControl(statement.sql);
    return {
      sql: statement.sql,
      params: normalizeParameters(statement.sql, statement.params || []),
      hasTrailingSemicolon: statementInfo.hasTrailingSemicolon,
    };
  });
}

function normalizeSessionIdBatch(value, options = {}) {
  if (!Array.isArray(value)) throw new TypeError('会话 ID 批次必须是数组');
  // Most batch endpoints keep the defensive cap. Destructive deletion passes
  // maxBatch:null after validating every ID and matching it back to the DB,
  // so large user selections are processed as one logical request.
  const maxBatch = options && options.maxBatch === null ? null : MAX_SESSION_ID_BATCH;
  if (maxBatch !== null && value.length > maxBatch) {
    throw new RangeError(`单次最多接收 ${MAX_SESSION_ID_BATCH} 个会话 ID`);
  }
  const ids = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !item) throw new TypeError('会话 ID 必须是非空字符串');
    if (item.length > MAX_SESSION_ID_LENGTH) {
      throw new RangeError(`会话 ID 长度不能超过 ${MAX_SESSION_ID_LENGTH} 个字符`);
    }
    if (seen.has(item)) continue;
    seen.add(item);
    ids.push(item);
  }
  return ids;
}

function cliLiteral(value) {
  if (value === null) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('sqlite 数值参数必须是有限数值');
    return String(value);
  }
  if (typeof value === 'bigint') return String(value);
  if (typeof value !== 'string') throw new TypeError(`sqlite CLI 不支持参数类型: ${typeof value}`);
  return `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`;
}

function bindCliSql(sql, params = []) {
  const values = normalizeParameters(sql, params);
  const text = String(sql || '');
  let output = '';
  let index = 0;
  let state = 'plain';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    output += ch;
    if (state === 'single') {
      if (ch === "'" && next === "'") { output += next; i++; }
      else if (ch === "'") state = 'plain';
      continue;
    }
    if (state === 'double') {
      if (ch === '"' && next === '"') { output += next; i++; }
      else if (ch === '"') state = 'plain';
      continue;
    }
    if (state === 'backtick') {
      if (ch === '`' && next === '`') { output += next; i++; }
      else if (ch === '`') state = 'plain';
      continue;
    }
    if (state === 'bracket') {
      if (ch === ']') state = 'plain';
      continue;
    }
    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') state = 'plain';
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') { output += next; i++; state = 'plain'; }
      continue;
    }
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'backtick';
    else if (ch === '[') state = 'bracket';
    else if (ch === '-' && next === '-') { output += next; i++; state = 'line-comment'; }
    else if (ch === '/' && next === '*') { output += next; i++; state = 'block-comment'; }
    else if (ch === '?') {
      output = output.slice(0, -1) + cliLiteral(values[index++]);
    }
  }
  return output;
}

function runCli(command, args, input, { cwd, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd });
    } catch (error) {
      reject(new Error(`sqlite3 CLI 不可用: ${error.message}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let stdinError = null;
    let settled = false;
    let timedOut = false;
    const timer = timeoutMs && setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.once('error', (error) => {
      settle(new Error(`sqlite3 CLI 不可用: ${error.message}`));
    });
    child.stdin.once('error', (error) => {
      stdinError = error;
    });
    child.once('close', (code) => {
      if (settled) return;
      if (timedOut) return settle(new Error('会话数据库备份超时'));
      if (code !== 0) {
        const detail = String(stderr || stdout).trim().slice(0, 500);
        if (/(?:unknown|unrecognized|bad) option.*json|unknown command.*json/i.test(detail)) {
          settle(new Error('sqlite3 CLI 不支持 -json，无法安全解析结构化结果'));
          return;
        }
        settle(new Error(`sqlite3 CLI 执行失败(${code}): ${detail || (stdinError && stdinError.message) || '未知错误'}`));
        return;
      }
      if (stdinError) {
        settle(new Error(`sqlite3 CLI stdin 写入失败: ${stdinError.message}`));
        return;
      }
      settle(null, stdout);
    });
    try {
      child.stdin.end(String(input || ''), 'utf8');
    } catch (error) {
      try { child.kill(); } catch (_) {}
      settle(new Error(`sqlite3 CLI stdin 写入失败: ${error.message}`));
    }
  });
}

const SESSION_DELETE_BACKUP_FILE = /^workbuddy-\d{8}T\d{9}Z-\d+-sessions-[a-f0-9-]{36}\.db$/;
const SESSION_DELETE_BACKUP_TIMEOUT_MS = 30_000;

async function takeNativeSessionSnapshot(source, destination) {
  const { DatabaseSync, backup } = require('node:sqlite');
  const reader = new DatabaseSync(source, { readOnly: true });
  try {
    if (typeof backup === 'function') {
      // Pin the read transaction so client writes cannot restart the backup.
      reader.exec('BEGIN');
      reader.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
      await backup(reader, destination);
    } else {
      // Node 22.14 has DatabaseSync but does not export sqlite.backup.
      reader.prepare('VACUUM INTO ?').run(destination);
    }
  } finally { reader.close(); }
  const snapshot = new DatabaseSync(destination);
  try {
    if (snapshot.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') {
      throw new Error('Could not finalize the standalone database snapshot');
    }
  } finally { snapshot.close(); }
}

async function saveSessionDeleteBackup(dataDir, profileId, count, takeSnapshot) {
  if (!['workbuddy-cn', 'workbuddy-ai'].includes(profileId) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error('无效的会话删除备份范围');
  }
  // The configured data root can itself be a junction. Its managed children
  // must be real directories before writing or pruning database snapshots.
  let destination = await fs.realpath(dataDir);
  for (const segment of ['session-delete-backups', profileId]) {
    destination = path.join(destination, segment);
    try { await fs.mkdir(destination, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!(await fs.lstat(destination)).isDirectory()) throw new Error('会话数据库备份目录无效');
  }
  const staging = await fs.mkdtemp(path.join(destination, '.pending-'));
  const stagedFile = path.join(staging, 'snapshot.db');
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const filename = 'workbuddy-' + stamp + '-' + count + '-sessions-' + randomUUID() + '.db';
  try {
    await takeSnapshot(stagedFile, staging);
    await fs.chmod(stagedFile, 0o600);
    await fs.rename(stagedFile, path.join(destination, filename));
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
  // Rotate only published snapshots after a replacement has been saved.
  // A cleanup failure does not make the newly published snapshot unusable.
  try {
    const older = (await fs.readdir(destination, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name !== filename && SESSION_DELETE_BACKUP_FILE.test(entry.name))
      .map(entry => entry.name).sort().reverse();
    for (const name of older.slice(2)) await fs.unlink(path.join(destination, name));
    return { rotationFailed: false };
  } catch (_) { return { rotationFailed: true }; }
}

function createSessionDb(options = {}) {
  const dbPath = String(options.dbPath || '');
  if (!dbPath) throw new Error('缺少 sqlite 数据库路径');
  const sqliteModule = options.disableNodeSqlite
    ? null
    : (Object.prototype.hasOwnProperty.call(options, 'nodeSqlite') ? options.nodeSqlite : loadNodeSqlite());
  const sqliteCommand = options.sqliteCommand || process.env.WORKDADDY_SQLITE3 || 'sqlite3';

  async function checkedDbPath() {
    if (!options.managedRoot) return dbPath;
    const root = path.resolve(options.managedRoot);
    const relative = path.relative(root, dbPath);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error('会话数据库路径超出 WorkBuddy 数据目录');
    }
    let current = root;
    for (const segment of ['', ...relative.split(path.sep)]) {
      current = path.join(current, segment);
      try {
        if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('会话数据库路径包含符号链接');
      } catch (error) {
        if (error.code === 'ENOENT') break;
        throw error;
      }
    }
    return dbPath;
  }

  async function backupBeforeDelete(dataDir, profileId, count) {
    const source = await checkedDbPath();
    return saveSessionDeleteBackup(dataDir, profileId, count, async (stagedFile, staging) => {
      const timeoutMs = SESSION_DELETE_BACKUP_TIMEOUT_MS;
      if (sqliteModule && typeof sqliteModule.DatabaseSync === 'function') {
        // A hung SQLite backup can be stopped without blocking the daemon or
        // leaving a native worker writing to the staged file after cleanup.
        const script = '(' + takeNativeSessionSnapshot.toString() + ')(...process.argv.slice(1))' +
          '.catch(() => { process.exitCode = 1; })';
        await runCli(process.execPath, ['-e', script, '--', path.resolve(source), stagedFile], '', { timeoutMs });
        return;
      }
      // Pass a fixed dot-command basename in the private staging directory.
      // Configured paths and filenames never become sqlite shell syntax.
      const command = /[\\/]/.test(sqliteCommand) ? path.resolve(sqliteCommand) : sqliteCommand;
      await runCli(command, ['-bail', '-readonly', path.resolve(source)],
        'BEGIN;\nSELECT 1 FROM sqlite_schema LIMIT 1;\n.backup snapshot.db\n', { cwd: staging, timeoutMs });
      const journalMode = await runCli(sqliteCommand, ['-bail', stagedFile], 'PRAGMA journal_mode=DELETE;\n', { timeoutMs });
      if (journalMode.trim() !== 'delete') throw new Error('无法生成独立的会话数据库快照');
    });
  }

  if (sqliteModule && typeof sqliteModule.DatabaseSync === 'function') {
    return {
      backend: 'node:sqlite',
      backupBeforeDelete,
      async all(sql, params = []) {
        const values = normalizeParameters(sql, params);
        let db;
        try {
          db = new sqliteModule.DatabaseSync(await checkedDbPath(), { readOnly: true });
          return db.prepare(sql).all(...values).map((row) => Object.fromEntries(Object.entries(row)));
        } catch (error) {
          throw new Error(`sqlite 查询失败: ${error.message}`);
        } finally {
          if (db) { try { db.close(); } catch (_) {} }
        }
      },
      async run(sql, params = []) {
        const values = normalizeParameters(sql, params);
        let db;
        try {
          db = new sqliteModule.DatabaseSync(await checkedDbPath());
          const result = db.prepare(sql).run(...values);
          return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
        } catch (error) {
          throw new Error(`sqlite 写入失败: ${error.message}`);
        } finally {
          if (db) { try { db.close(); } catch (_) {} }
        }
      },
      async transaction(statements) {
        const preparedStatements = normalizeTransactionStatements(statements);
        let db;
        try {
          db = new sqliteModule.DatabaseSync(await checkedDbPath());
          db.exec('BEGIN IMMEDIATE');
          const results = preparedStatements.map((statement) => {
            const result = db.prepare(statement.sql).run(...statement.params);
            return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
          });
          db.exec('COMMIT');
          return results;
        } catch (error) {
          if (db) { try { db.exec('ROLLBACK'); } catch (_) {} }
          throw new Error(`sqlite 事务失败: ${error.message}`);
        } finally {
          if (db) { try { db.close(); } catch (_) {} }
        }
      },
      // 回调式事务：读取、判定、写入在同一个 BEGIN IMMEDIATE 内完成，
      // 避免「先 SELECT 再开事务」之间被客户端改动。work 抛错即整体回滚。
      async writeTransaction(work) {
        let db;
        try {
          db = new sqliteModule.DatabaseSync(dbPath);
          db.exec('PRAGMA busy_timeout = 5000');
          db.exec('BEGIN IMMEDIATE');
          const tx = {
            all(sql, params = []) {
              const values = normalizeParameters(sql, params);
              return db.prepare(sql).all(...values).map((row) => Object.fromEntries(Object.entries(row)));
            },
            run(sql, params = []) {
              const values = normalizeParameters(sql, params);
              const result = db.prepare(sql).run(...values);
              return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
            },
          };
          const output = await work(tx);
          db.exec('COMMIT');
          return output;
        } catch (error) {
          if (db) { try { db.exec('ROLLBACK'); } catch (_) {} }
          throw new Error(`sqlite 事务失败: ${error.message}`);
        } finally {
          if (db) { try { db.close(); } catch (_) {} }
        }
      },
    };
  }

  return {
    backend: 'sqlite3-cli',
    backupBeforeDelete,
    async all(sql, params = []) {
      const compiled = bindCliSql(sql, params);
      const stdout = await runCli(sqliteCommand, ['-readonly', '-json', await checkedDbPath()], `${compiled}\n`);
      if (!stdout.trim()) return [];
      try {
        const rows = JSON.parse(stdout);
        if (!Array.isArray(rows)) throw new Error('结果不是数组');
        return rows;
      } catch (error) {
        throw new Error(`sqlite3 CLI 不支持可靠的 -json 结构化输出: ${error.message}`);
      }
    },
    async run(sql, params = []) {
      const compiled = bindCliSql(sql, params);
      await runCli(sqliteCommand, [await checkedDbPath()], `${compiled}\n`);
      return { changes: null, lastInsertRowid: null };
    },
    async transaction(statements) {
      const preparedStatements = normalizeTransactionStatements(statements);
      const sql = preparedStatements.map((statement) => {
        const compiled = bindCliSql(statement.sql, statement.params);
        return statement.hasTrailingSemicolon ? compiled : compiled + '\n;';
      }).join('\n');
      await runCli(sqliteCommand, ['-bail', await checkedDbPath()], `BEGIN IMMEDIATE;\n${sql}\nCOMMIT;\n`);
      return preparedStatements.map(() => ({ changes: null, lastInsertRowid: null }));
    },
  };
}

module.exports = {
  bindCliSql,
  createSessionDb,
  normalizeSessionIdBatch,
  parameterCount,
};
