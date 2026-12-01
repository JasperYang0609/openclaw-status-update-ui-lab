import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { MODEL_WAIT_CANARY } from '../src/model-wait.js';
import { registerStatusUpdateUiPlugin } from '../src/plugin.js';

const hooks = new Map();
const tools = [];
const api = {
  pluginConfig: { enforcementMode: 'prompt' },
  config: {},
  registerTool(factory, options) {
    tools.push({ factory, options });
  },
  on(name, handler) {
    hooks.set(name, handler);
  },
};

registerStatusUpdateUiPlugin(api);
assert.equal(tools.length, 1);
assert.equal(tools[0].options.name, 'status_update_ui');
for (const name of ['before_agent_run', 'before_prompt_build', 'before_tool_call', 'after_tool_call']) {
  assert.equal(typeof hooks.get(name), 'function', `${name} must be registered`);
}

const event = new Proxy({ accountId: 'default' }, {
  get(target, property) {
    if (['prompt', 'messages', 'systemPrompt'].includes(String(property))) {
      throw new Error(`forbidden conversation field read: ${String(property)}`);
    }
    return Reflect.get(target, property);
  },
});
const pass = await hooks.get('before_agent_run')(event, {
  runId: 'run-registration',
  sessionKey: 'agent:main:discord:channel:123',
  sessionId: 'session-registration',
  channel: 'discord',
  chatId: '123',
  channelId: '123',
  trigger: 'user',
});
assert.deepEqual(pass, { outcome: 'pass' });
assert.match(
  hooks.get('before_prompt_build')({}, {})?.appendSystemContext ?? '',
  /final answer must remain an ordinary assistant reply/,
);

const hybridHooks = new Map();
registerStatusUpdateUiPlugin({
  pluginConfig: { enforcementMode: 'hybrid' },
  config: {},
  registerTool() {},
  on(name, handler) { hybridHooks.set(name, handler); },
  runtime: { channel: { outbound: { loadAdapter: async () => { throw new Error('adapter unavailable'); } } } },
});
assert.deepEqual(await hybridHooks.get('before_agent_run')({ accountId: 'default' }, {
  runId: 'run-fail-open',
  sessionKey: 'agent:main:discord:channel:123',
  sessionId: 'session-fail-open',
  channel: 'discord',
  chatId: '123',
  channelId: '123',
  trigger: 'user',
}), { outcome: 'pass' });

const enforcementCalls = [];
const injectedHooks = new Map();
registerStatusUpdateUiPlugin({
  pluginConfig: {},
  registerTool() {},
  on(name, handler) { injectedHooks.set(name, handler); },
}, { enforcement: {
  async start() { enforcementCalls.push('start'); },
  beforeTool() { enforcementCalls.push('beforeTool'); },
  afterTool() { enforcementCalls.push('afterTool'); },
  noteProgress() { enforcementCalls.push('noteProgress'); },
} });
injectedHooks.get('before_tool_call')({ toolName: 'status_update_ui', runId: 'run-status' }, { runId: 'run-status' });
injectedHooks.get('after_tool_call')({ toolName: 'status_update_ui', runId: 'run-status' }, { runId: 'run-status' });
injectedHooks.get('before_tool_call')({ toolName: 'exec', runId: 'run-exec' }, { runId: 'run-exec' });
injectedHooks.get('after_tool_call')({ toolName: 'exec', runId: 'run-exec' }, { runId: 'run-exec' });
assert.deepEqual(enforcementCalls, ['noteProgress', 'beforeTool', 'afterTool']);

const operationalLogs = [];
const loggingHooks = new Map();
registerStatusUpdateUiPlugin({
  pluginConfig: {},
  logger: { info(message) { operationalLogs.push(message); } },
  registerTool() {},
  on(name, handler) { loggingHooks.set(name, handler); },
}, { enforcement: {
  async start() {
    return { attempted: true, deliveryState: 'confirmed' };
  },
  beforeTool() {},
  afterTool() {},
  noteProgress() {},
} });
const loggedPass = await loggingHooks.get('before_agent_run')({
  prompt: 'private prompt content',
}, {});
assert.deepEqual(loggedPass, { outcome: 'pass' });
assert.deepEqual(operationalLogs, [
  'status-update-ui-lab: auto-start attempted=true reason=none delivery=confirmed',
]);
assert.doesNotMatch(operationalLogs[0], /private prompt content/);

const manifest = JSON.parse(fs.readFileSync(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
assert.equal(manifest.version, '0.4.0');
assert.deepEqual(manifest.configSchema.properties.enforcementMode.enum, ['off', 'prompt', 'hybrid']);
assert.equal(manifest.configSchema.properties.autoWaitAfterMs.minimum, 0);
assert.equal(manifest.configSchema.properties.turnStateTtlMs.maximum, 3_600_000);
assert.equal(manifest.configSchema.properties.turnToolTimerMaxEntries.maximum, 1_000);


// The observer reads metadata only, and every timer installation and outbound
// background callback detaches the triggering turn while retaining the owner.
const storage = new AsyncLocalStorage();
const ownedHooks = new Map(), disposers = [], lifecycleRegistrations = [], timers = new Map(), deliveries = [];
let timerId = 0, clockNow = 0, backgroundCount = 0;
const savedSetTimeout = globalThis.setTimeout, savedClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = (fn, delay) => {
  assert.equal(storage.getStore(), undefined, 'timer installation must detach the turn');
  timers.set(++timerId, { fn, at: clockNow + delay });
  return timerId;
};
globalThis.clearTimeout = (id) => timers.delete(id);
const ownedConfig = { enforcementMode: 'off', autoWaitAfterMs: 0,
  modelWaitAfterMs: 20_000, modelWaitRoutes: ['discord:channel:' + MODEL_WAIT_CANARY], title: '測試', style: 'text' };
const blockConversation = (values, extraForbidden = []) => new Proxy(values, {
  get(target, key) {
    assert.ok(!['prompt', 'messages', 'historyMessages', 'systemPrompt', 'assistantTexts', 'error',
      ...extraForbidden].includes(String(key)), 'forbidden metadata observer read: ' + String(key));
    return Reflect.get(target, key);
  },
});
try {
  registerStatusUpdateUiPlugin({
    pluginConfig: ownedConfig, config: {}, registerTool() {},
    on(name, fn) { ownedHooks.set(name, fn); },
    lifecycle: {
      runInBackgroundContext(fn) { backgroundCount++; return storage.exit(fn); },
      onDispose(fn) { disposers.push(fn); },
      registerRuntimeLifecycle(value) { lifecycleRegistrations.push(value); },
    },
    runtime: { channel: { outbound: { loadAdapter: async () => {
      assert.equal(storage.getStore(), undefined, 'outbound work must detach the turn');
      return { sendText: async (args) => { deliveries.push(args); return { messageId: 'test-' + deliveries.length }; } };
    } } } },
  });
} finally {
  globalThis.setTimeout = savedSetTimeout; globalThis.clearTimeout = savedClearTimeout;
}
for (const hook of ['model_call_started', 'model_call_ended', 'agent_end', 'before_reset', 'session_end', 'gateway_stop']) {
  assert.equal(typeof ownedHooks.get(hook), 'function');
}
assert.equal(ownedHooks.has('llm_input'), false); assert.equal(ownedHooks.has('llm_output'), false);
assert.equal(disposers.length, 1); assert.equal(lifecycleRegistrations.length, 1);
const waitSession = 'agent:main:discord:channel:' + MODEL_WAIT_CANARY;
const routeCtx = { runId: 'owned-run', sessionKey: waitSession, sessionId: 'owned-session',
  channel: 'discord', chatId: MODEL_WAIT_CANARY, trigger: 'user', inputProvenance: { kind: 'external_user' } };
const metadataCtx = blockConversation({ runId: 'owned-run', sessionKey: waitSession, sessionId: 'owned-session' },
  ['accountId', 'channel', 'chatId', 'channelId', 'messageProvider']);
const callEvent = blockConversation({ runId: 'owned-run', callId: 'owned-call', sessionKey: waitSession },
  ['accountId', 'provider', 'model', 'transport', 'upstreamRequestIdHash']);
const tickOwned = async (ms) => {
  clockNow += ms;
  for (const [id, timer] of [...timers]) if (timer.at <= clockNow && timers.delete(id)) timer.fn();
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
await storage.run('triggering-request', async () => {
  assert.deepEqual(await ownedHooks.get('before_agent_run')(blockConversation({ accountId: 'default' }), routeCtx), { outcome: 'pass' });
  ownedHooks.get('model_call_started')(callEvent, metadataCtx);
});
assert.equal(timers.size, 2);
await tickOwned(20000); assert.equal(deliveries.length, 1); assert.match(deliveries[0].text, /等待模型回應/);
storage.run('ending-request', () => ownedHooks.get('model_call_ended')(
  blockConversation({ runId: 'owned-run', callId: 'owned-call', sessionKey: waitSession, outcome: 'completed' }), metadataCtx));
await tickOwned(0); assert.equal(deliveries.length, 1, 'successful model end is silent');
assert.equal(backgroundCount, 3);
for (let i = 0; i < 4; i++) {
  const event = blockConversation({ runId: 'owned-run', callId: 'retry-' + i, sessionKey: waitSession },
    ['accountId', 'provider', 'model', 'transport']);
  ownedHooks.get('model_call_started')(event, metadataCtx);
  await tickOwned(20001);
  ownedHooks.get('model_call_ended')(blockConversation({ runId: 'owned-run', callId: 'retry-' + i,
    sessionKey: waitSession, outcome: i % 2 ? 'completed' : 'error', failureKind: 'timeout' }), metadataCtx);
  ownedHooks.get('before_tool_call')(blockConversation({ toolName: 'exec' }), metadataCtx);
  ownedHooks.get('after_tool_call')(blockConversation({ toolName: 'status_update_ui' }), metadataCtx);
  assert.equal(deliveries.length, 1, 'tools/retries never reset run quota or emit premature failure');
}
ownedHooks.get('agent_end')(blockConversation({ success: true }), metadataCtx);
await tickOwned(0); assert.equal(deliveries.length, 1, 'successful run is silent');
ownedHooks.get('before_reset')(blockConversation({}), { sessionKey: waitSession, sessionId: 'owned-session' });
assert.equal(timers.size, 0);
// Re-admit and prove session_end, host cleanup, gateway stop, and onDispose own timers.
for (const clearKind of ['session_end', 'runtime_cleanup', 'gateway_stop', 'dispose']) {
  await ownedHooks.get('before_agent_run')(blockConversation({ accountId: 'default' }), routeCtx);
  ownedHooks.get('model_call_started')(callEvent, metadataCtx);
  assert.equal(timers.size, 2);
  if (clearKind === 'runtime_cleanup') lifecycleRegistrations[0].cleanup({ reason: 'reset', sessionKey: waitSession });
  else if (clearKind === 'dispose') disposers[0]();
  else ownedHooks.get(clearKind)(blockConversation({ sessionId: 'owned-session' }), { sessionKey: waitSession });
  assert.equal(timers.size, 0);
  await tickOwned(60000); assert.equal(deliveries.length, 1);
}
// Unsupported/unmanaged hosts fail closed even when someone sets the opt-in config.
const unmanagedHooks = new Map();
registerStatusUpdateUiPlugin({ pluginConfig: ownedConfig, registerTool() {},
  on(name, fn) { unmanagedHooks.set(name, fn); },
  runtime: { channel: { outbound: { loadAdapter: () => { throw new Error('must not dispatch'); } } } },
});
await unmanagedHooks.get('before_agent_run')(blockConversation({ accountId: 'default' }), routeCtx);
unmanagedHooks.get('model_call_started')(callEvent, metadataCtx);
unmanagedHooks.get('model_call_ended')(callEvent, metadataCtx);
assert.equal(manifest.configSchema.properties.modelWaitAfterMs.default, 0);
assert.equal(manifest.configSchema.properties.modelWaitRoutes.maxItems, 128);
console.log('hook-registration tests passed (metadata-only observer, detached background ownership and cleanup)');
