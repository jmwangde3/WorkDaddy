'use strict';
const { AMBIGUOUS_SESSION_ACCOUNT } = require('./account-identity');
const CODEBUDDY_SESSION_INCOMPATIBLE = '当前 CodeBuddy 版本的会话服务不兼容，请更新 CodeDaddy';
const CODEBUDDY_SESSION_READ_ONLY = '当前 CodeBuddy 版本仅支持读取会话，暂不能修改或同步';
const SAFE_COPY_MESSAGES = new Set([
  CODEBUDDY_SESSION_INCOMPATIBLE,
  CODEBUDDY_SESSION_READ_ONLY,
  '源会话已变化，请重试',
  '会话文件正在变化，请稍后重试',
  '会话记录正在变化，请稍后重试',
  '源会话正在变化，已停止同步',
  '目标会话正在变化，已停止同步',
  '会话消息文件不唯一，未同步',
  '会话消息文件未写完或已损坏，未同步',
  '会话消息文件为空，未同步',
  '会话消息文件没有消息，未同步',
  '会话消息格式不受支持，未同步',
  '双方会话消息文件均缺失，未同步',
  '会话消息缺失且附属文件不一致，未覆盖',
  '会话产物索引损坏，未同步',
  '产物索引格式不受支持',
  '会话文件校验失败',
  '会话备份校验失败',
  '当前账号有会话仍在运行，请等待完成或停止后再同步',
  '无法确认会话状态，请连接 WorkBuddy 后重试',
  '无法确认会话状态，请等待面板加载后重试',
]);
// Allowlisted explanations only: arbitrary exception text may contain SQL rows,
// auth material or user input. Never send that text to the UI or task log.
function sanitizeSessionCopyError(error) {
  if (error && error.code === 'WBS_AMBIGUOUS_SESSION_ACCOUNT') return AMBIGUOUS_SESSION_ACCOUNT;
  if (error && SAFE_COPY_MESSAGES.has(error.message)) return error.message;
  const text = String(error && (error.code || error.message) || error || '');
  if (/SQLITE_BUSY|SQLITE_LOCKED/i.test(text)) return '会话数据库正被占用，请稍后重新同步';
  if (/EACCES|EPERM/i.test(text)) return '没有读取或写入会话文件的权限，请检查文件权限后重新同步';
  if (/EBUSY/i.test(text)) return '会话文件正被占用，请稍后重新同步';
  if (/ENOENT/i.test(text)) return '会话数据库或文件不存在，请确认 WorkBuddy 已正常启动后重新同步';
  if (/ENOSPC/i.test(text)) return '磁盘空间不足，请释放空间后重新同步';
  if (/SQLITE_CORRUPT|SQLITE_NOTADB/i.test(text)) return '会话数据库无法读取，请先检查 WorkBuddy 是否能正常打开会话';
  if (/SQLITE_ERROR/i.test(text)) return '会话数据库结构不兼容，请更新 WorkDaddy 后重新同步';
  return '同步任务异常中断，请稍后重新同步；若仍失败，请反馈客户端版本及同步阶段';
}
module.exports = { sanitizeSessionCopyError, CODEBUDDY_SESSION_INCOMPATIBLE, CODEBUDDY_SESSION_READ_ONLY };
