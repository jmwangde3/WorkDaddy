'use strict';

const fs = require('fs');
const path = require('path');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

// Fixed allowlist only: never turn a local API payload into arbitrary Electron flags.
const SOFTWARE_RENDERING_ARGS = [
  '--disable-gpu',
  '--use-gl=angle',
  '--use-angle=swiftshader-webgl',
  '--enable-unsafe-swiftshader',
];
const BACKGROUND_AUTOMATION_ARGS = [
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion',
];
const SETTINGS_FILE = 'client-launch-settings.json';

function supportedLaunchSettings(profileId, platform) {
  const windows = platform === 'win32';
  return {
    softwareRendering: windows && profileId === 'workbuddy-ai',
    backgroundAutomation: windows && ['workbuddy-cn', 'workbuddy-ai'].includes(profileId),
  };
}

function readSavedSettings(file) {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return {};
}

function readClientLaunchSettings(dataDir, profileId, platform = process.platform) {
  const support = supportedLaunchSettings(profileId, platform);
  let saved = {};
  if (support.backgroundAutomation) {
    try { saved = readSavedSettings(path.join(dataDir, SETTINGS_FILE)); }
    catch (_) { /* An unreadable file keeps default startup arguments. */ }
  }
  return {
    supported: support.softwareRendering,
    softwareRendering: support.softwareRendering && saved.softwareRendering === true,
    backgroundAutomationSupported: support.backgroundAutomation,
    backgroundAutomation: support.backgroundAutomation && saved.backgroundAutomationByProfile?.[profileId] === true,
  };
}

function invalidSettings(message) {
  return Object.assign(new Error(message), { code: 'INVALID_CLIENT_LAUNCH_SETTINGS' });
}

function setClientLaunchSettings(dataDir, profileId, body, platform = process.platform) {
  const updates = {};
  for (const [key, supported] of Object.entries(supportedLaunchSettings(profileId, platform))) {
    if (!body || !Object.hasOwn(body, key)) continue;
    if (!supported) throw invalidSettings('当前客户端不支持此兼容设置');
    if (typeof body[key] !== 'boolean') throw invalidSettings('客户端启动开关值必须是布尔值');
    updates[key] = body[key];
  }
  if (!Object.keys(updates).length) throw invalidSettings('客户端启动开关值必须是布尔值');
  const file = path.join(dataDir, SETTINGS_FILE);
  const saved = readSavedSettings(file);
  if (Object.hasOwn(updates, 'softwareRendering')) saved.softwareRendering = updates.softwareRendering;
  if (Object.hasOwn(updates, 'backgroundAutomation')) {
    const profiles = saved.backgroundAutomationByProfile;
    saved.backgroundAutomationByProfile = {
      ...(profiles && typeof profiles === 'object' && !Array.isArray(profiles) ? profiles : {}),
      [profileId]: updates.backgroundAutomation,
    };
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  replaceFileWithRetry(file, JSON.stringify(saved, null, 2) + '\n', 0o600);
  return readClientLaunchSettings(dataDir, profileId, platform);
}

function getClientLaunchArgs(dataDir, profileId, platform = process.platform) {
  const settings = readClientLaunchSettings(dataDir, profileId, platform);
  return [
    ...(settings.softwareRendering ? SOFTWARE_RENDERING_ARGS : []),
    ...(settings.backgroundAutomation ? BACKGROUND_AUTOMATION_ARGS : []),
  ];
}

module.exports = { readClientLaunchSettings, setClientLaunchSettings, getClientLaunchArgs };
