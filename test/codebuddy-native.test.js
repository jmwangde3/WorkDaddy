'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {replaceNativeSession}=require('../scripts/codebuddy-native.js');
const original={account:{uid:'old'},auth:{accessToken:'fixture-old'}};
const next={account:{uid:'new'},auth:{accessToken:'fixture-new'}};
function service(){const events=[];return {events,currentSession:original,initialized:Promise.resolve(),storeSession:async function(s){events.push('store:'+s.account.uid);},_onDidChangeSession:{fire:s=>events.push('notify:'+s.account.uid)},scheduleRefresh:()=>events.push('schedule')};}
test('native switch persists, publishes and schedules without quitting or relaunching',async()=>{
  const s=service();assert.deepEqual(await replaceNativeSession.call(s,next),{uid:'new'});
  assert.deepEqual(s.events,['store:new','notify:new','schedule']);assert.equal(s.currentSession,next);
});
test('native switch rolls back a failed publish and refuses refresh races',async()=>{
  const s=service();s._onDidChangeSession.fire=x=>{if(x===next)throw Error('fail');s.events.push('notify:old');};
  await assert.rejects(replaceNativeSession.call(s,next),/原登录态/);
  assert.equal(s.currentSession,original);assert.deepEqual(s.events,['store:new','store:old','notify:old','schedule']);
  s.refreshInFlight=true;await assert.rejects(replaceNativeSession.call(s,next),/正在更新/);
});
test('invalid backups never reach native storage',async()=>{
  const s=service();await assert.rejects(replaceNativeSession.call(s,{account:{uid:'x'}}),/无效/);assert.deepEqual(s.events,[]);
});

test('a failed native write never deletes the previous encrypted session', async () => {
  const s = service();
  s.storeSession = async session => { if (session === next) throw new Error('storage unavailable'); s.events.push('store:'+session.account.uid); };
  s.storageService = { remove: async () => s.events.push('remove') };
  await assert.rejects(replaceNativeSession.call(s, next), /原登录态/);
  assert.deepEqual(s.events, ['store:old','notify:old','schedule']);
  assert.equal(s.currentSession, original);
});

test('a failed switch from logged-out state removes the new encrypted identity', async () => {
  const s = service(); s.currentSession = undefined;
  s.storageService = {remove:async () => s.events.push('remove')};
  s.getStorageKey = () => 'fixture';
  s._onDidChangeSession.fire = value => { if(value) throw Error('fail'); };
  await assert.rejects(replaceNativeSession.call(s,next), /已恢复/);
  assert.equal(s.currentSession, undefined);
  assert.deepEqual(s.events, ['store:new','remove','schedule']);
  assert.equal(s.refreshInFlight, false);
});
test('native switching excludes a concurrent transaction and fake logout never revokes tokens', async () => {
  const s = service(); let finish;
  s.storeSession = () => new Promise(resolve => { finish = resolve; });
  const first = replaceNativeSession.call(s, next);
  await Promise.resolve();
  await assert.rejects(replaceNativeSession.call(s, original), /正在更新/);
  finish(); await first;
  s.storageService = {remove:async () => s.events.push('remove')};
  s.getStorageKey = () => 'fixture';
  s._onDidChangeSession.fire = value => s.events.push(value ? 'login' : 'logout');
  await replaceNativeSession.call(s, null);
  assert.equal(s.currentSession, undefined);
  assert.ok(s.events.includes('remove'));
});

test('native session changes persist before notifying both renderer generations, reject stale/running sessions',async()=>{
  const {writeNativeSessions}=require('../scripts/codebuddy-native');
  const before={conversationId:'fixture',userId:'u1',updatedAt:1,deletedAt:2};
  const events=[];
  const s={_sessions:new Map([['fixture',before]]),_newSessions:new Set(),enqueueV2Write:fn=>fn(),
    _db:{updateItems:async()=>events.push('persist')},nextV2Revision:()=>3,
    broadcastV2:()=>events.push('v2'),notifyAgentManager:()=>events.push('legacy')};
  const next={...before,deletedAt:null,updatedAt:4};
  await writeNativeSessions.call(s,[{id:'fixture',before,after:next}]);
  assert.equal(s._sessions.get('fixture').deletedAt,undefined);
  assert.deepEqual(events,['persist','v2','legacy']);
  await assert.rejects(writeNativeSessions.call(s,[{id:'fixture',before,after:next}]),/已变化/);
  s._sessions.set('fixture',{...next,status:'Working'});
  await assert.rejects(writeNativeSessions.call(s,[{id:'fixture',before:s._sessions.get('fixture'),after:null}]),/正在运行/);
});

const LEGACY_LIST = 'codebuddy:getSession';
const V2_LIST = 'codebuddy:sessionBus:v2:list';

function sessionInspector(channels, receiver) {
  const calls = [];
  let onPause;
  return {
    calls,
    get pauseListener() { return onPause; },
    setPause(listener) { onPause = listener; },
    async send(method, params = {}) {
      calls.push({ method, params });
      switch (method) {
        case 'Runtime.evaluate': {
          const channel = [...channels].find(name => params.expression.includes(name));
          return { result: channel ? { type: 'function', objectId: 'handler' } : { type: 'undefined' } };
        }
        case 'Runtime.getProperties':
          if (params.objectId === 'handler') return { internalProperties: [{ name: '[[Scopes]]', value: { objectId: 'scopes' } }] };
          if (params.objectId === 'scopes') return { result: [{ value: { description: 'Closure', objectId: 'closure' } }] };
          if (params.objectId === 'closure') return { result: [{ value: { type: 'function', objectId: 'callback' } }] };
          break;
        case 'Debugger.setBreakpointOnFunctionCall':
          assert.equal(params.objectId, 'callback');
          return { breakpointId: 'fixture-breakpoint' };
        case 'Debugger.evaluateOnCallFrame':
          assert.equal(params.expression, 'this');
          return { result: { objectId: 'receiver' } };
        case 'Runtime.callFunctionOn':
          if (params.objectId === 'callback') {
            onPause({ hitBreakpoints: ['fixture-breakpoint'], callFrames: [{ callFrameId: 'frame' }] });
            return { result: { type: 'undefined' } };
          }
          assert.equal(params.objectId, 'receiver');
          const check = Function('return (' + params.functionDeclaration + ')')();
          return { result: { value: check.call(receiver) } };
        case 'Debugger.enable':
        case 'Debugger.resume':
        case 'Debugger.removeBreakpoint':
        case 'Debugger.disable':
        case 'Runtime.releaseObjectGroup':
          return {};
      }
      assert.fail('Unexpected inspector command ' + method);
    },
  };
}

const v2WritableReceiver = () => ({
  _sessions: new Map(), _newSessions: new Set(),
  _db: { updateItems() {} }, enqueueV2Write() {}, broadcastV2() {}, nextV2Revision() {},
});

test('session discovery handles a v2-only registry without invoking any mutation channel', async () => {
  const { findSessionService } = require('../scripts/codebuddy-native');
  const inspector = sessionInspector([V2_LIST], v2WritableReceiver());
  const service = await findSessionService(inspector.send, inspector.setPause);
  assert.deepEqual(service, { objectId: 'receiver', writable: true });
  const probes = inspector.calls.filter(call => call.method === 'Runtime.evaluate');
  assert.equal(probes.length, 2);
  assert.match(probes[0].params.expression, /codebuddy:getSession/);
  assert.match(probes[1].params.expression, /codebuddy:sessionBus:v2:list/);
  const invocation = inspector.calls.find(call => call.method === 'Runtime.callFunctionOn' && call.params.objectId === 'callback');
  assert.deepEqual(invocation.params.arguments, [{ value: {} }]);
  assert.ok(inspector.calls.some(call => call.method === 'Debugger.removeBreakpoint'));
  assert.equal(inspector.pauseListener, null);
});

test('legacy discovery stays supported and an unverified v2 write interface is read-only', async () => {
  const { findSessionService } = require('../scripts/codebuddy-native');
  const old = sessionInspector([LEGACY_LIST], { ...v2WritableReceiver(), broadcastV2: undefined, notifyAgentManager() {} });
  assert.deepEqual(await findSessionService(old.send, old.setPause), { objectId: 'receiver', writable: true });
  const newReadOnly = sessionInspector([V2_LIST], { _sessions: new Map() });
  assert.deepEqual(await findSessionService(newReadOnly.send, newReadOnly.setPause), { objectId: 'receiver', writable: false });
});

test('unknown session interfaces surface a specific, safe compatibility error', async () => {
  const { findSessionService } = require('../scripts/codebuddy-native');
  const { sanitizeSessionCopyError } = require('../scripts/session-copy-error');
  for (const channels of [[], [V2_LIST]]) {
    const inspector = sessionInspector(channels, { unrecognized: [] });
    await assert.rejects(findSessionService(inspector.send, inspector.setPause), error => {
      assert.match(error.message, /当前 CodeBuddy 版本.*会话服务不兼容/);
      assert.equal(sanitizeSessionCopyError(error), error.message);
      return true;
    });
  }
});
