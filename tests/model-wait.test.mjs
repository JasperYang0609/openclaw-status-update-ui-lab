import assert from "node:assert/strict";
import { createModelWaitObserver, MODEL_WAIT_CANARY, modelWaitLimits, modelWaitMessages,
  resolveModelWaitConfig } from "../src/model-wait.js";
import { executeStatusUpdateUi, clearDeliveryGuardForTest } from "../src/delivery.js";

const SESSION = "agent:main:discord:channel:" + MODEL_WAIT_CANARY;
const config = { enforcementMode: "off", autoWaitAfterMs: 0,
  modelWaitAfterMs: 20_000, modelWaitRoutes: [SESSION] };
const context = (runId = "run-1", extra = {}) => ({ runId, sessionKey: SESSION,
  sessionId: "session-1", channel: "discord", chatId: MODEL_WAIT_CANARY,
  trigger: "user", inputProvenance: { kind: "external_user" }, ...extra });
const meta = (callId = "call-1", runId = "run-1", extra = {}) => ({
  runId, callId, sessionKey: SESSION, ...extra });
const confirmed = () => ({ details: { deliveryState: "confirmed", messageId: "receipt-1" } });
const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
function clock() {
  let time = 0, id = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimeoutFn(fn, delay) { timers.set(++id, { at: time + delay, fn }); return id; },
    clearTimeoutFn(key) { timers.delete(key); },
    tick(ms) {
      time += ms;
      const due = [...timers].filter(([, t]) => t.at <= time).sort((a, b) => a[1].at - b[1].at);
      for (const [key, timer] of due) if (timers.delete(key)) timer.fn();
    },
    pending: () => timers.size,
  };
}
function fixture(delivery) {
  const time = clock(), sent = [], backgroundCalls = [];
  const observer = createModelWaitObserver({ ...time,
    background: (run) => { backgroundCalls.push(true); return run(); },
    deliver: async (args) => { sent.push(args); return delivery ? delivery(args) : confirmed(); },
  });
  const capture = (ctx = context(), event = { accountId: "default" }, pluginConfig = config) =>
    observer.capture({ event, ctx, pluginConfig });
  const start = (event = meta(), ctx = { runId: "run-1", sessionKey: SESSION, sessionId: "session-1" }) =>
    observer.start({ event, ctx });
  const end = (extra = {}, event = meta(), ctx = {}) =>
    observer.end({ event: { ...event, outcome: "completed", ...extra }, ctx });
  return { time, sent, observer, capture, start, end, backgroundCalls };
}
let cases = 0;
async function test(name, fn) {
  try { await fn(); cases++; } catch (error) { error.message = name + ": " + error.message; throw error; }
}
await test("config off by default and independent from hybrid/off", async () => {
  assert.deepEqual(resolveModelWaitConfig(), { afterMs: 0, routes: [] });
  for (const delay of [undefined, 0, -1, "20000", null, NaN, Infinity]) {
    assert.equal(resolveModelWaitConfig({ modelWaitAfterMs: delay }).afterMs, 0);
  }
  assert.equal(resolveModelWaitConfig({ modelWaitAfterMs: 1 }).afterMs, 5000);
  assert.equal(resolveModelWaitConfig({ modelWaitAfterMs: 100000 }).afterMs, 60000);
  for (const mode of ["hybrid", "off", "prompt"]) {
    const f = fixture();
    assert.equal(f.capture(context(), { accountId: "default" }, { enforcementMode: mode }), false);
    f.start(); f.time.tick(60_000); await flush();
    assert.equal(f.sent.length, 0); assert.equal(f.time.pending(), 0);
  }
  const f = fixture(); assert.equal(f.capture(), true); f.observer.dispose();
});
await test("under threshold none; above threshold one run wait; successful completion silent", async () => {
  const f = fixture(); f.capture(); assert.equal(f.start(), true);
  f.time.tick(19_999); await flush(); assert.equal(f.sent.length, 0);
  f.time.tick(1); await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]);
  f.time.tick(200_000); await flush(); assert.equal(f.sent.length, 1);
  f.end(); await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]);
  assert.equal(f.sent[0].message, modelWaitMessages.wait);
  assert.equal(f.sent[0].ctx.deliveryContext.accountId, "default");
  assert.equal(f.sent[0].ctx.deliveryContext.to, "channel:" + MODEL_WAIT_CANARY);
  assert.equal(f.backgroundCalls.length, 3); // expiry + call timer + wait; no terminal/poll
  f.observer.dispose();
});
await test("ended before threshold, including out-of-order end/start, no card", async () => {
  const f = fixture(); f.capture(); f.start(); f.time.tick(19999); f.end();
  f.time.tick(2); await f.observer.settled(); assert.equal(f.sent.length, 0);
  assert.equal(f.start(), false);
  f.end({}, meta("early-end")); assert.equal(f.start(meta("early-end")), false);
  f.time.tick(60000); await flush(); assert.equal(f.sent.length, 0); f.observer.dispose();
});
for (const [outcome, failureKind, expected] of [
  ["error", "timeout", "timeout"], ["error", "aborted", "stopped"],
  ["error", "connection_closed", "failed"], ["error", undefined, "failed"],
]) await test("terminal " + expected + " only at definitive run failure with confirmed waiting", async () => {
  const f = fixture(); f.capture(); f.start(); f.time.tick(20_000); await f.observer.settled();
  f.end({ outcome, failureKind }); f.end({ outcome, failureKind });
  await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]);
  f.observer.agentEnd({ event: { success: false, runId: "run-1" }, ctx: { sessionKey: SESSION } });
  await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait", expected]);
  assert.equal(f.start(), false); f.observer.dispose();
  const early = fixture(); early.capture(); early.start(); early.end({ outcome, failureKind });
  early.time.tick(20_000); await early.observer.settled(); assert.equal(early.sent.length, 0); early.observer.dispose();
});
await test("duplicate hooks and new retry calls share the run claim", async () => {
  const f = fixture(); assert.equal(f.capture(), true); assert.equal(f.capture(), false);
  assert.equal(f.start(), true); assert.equal(f.start(), false);
  f.time.tick(20_000); await f.observer.settled();
  f.end({ outcome: "error", failureKind: "timeout" }); await f.observer.settled();
  f.start(meta("retry-2")); f.time.tick(20_000); await f.observer.settled(); f.end({}, meta("retry-2"));
  await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]);
  assert.equal(new Set(f.sent.map((x) => x.scope)).size, 1); f.observer.dispose();
});
await test("conflicting duplicate route capture cannot retarget or resurrect a run", async () => {
  const f = fixture(); assert.equal(f.capture(), true); f.start();
  assert.equal(f.capture(context(), { accountId: "other-account" }), false);
  assert.equal(f.capture(), false); assert.equal(f.start(meta("retry")), false);
  f.time.tick(20000); await f.observer.settled(); assert.equal(f.sent.length, 0);
  f.observer.dispose(); assert.equal(f.time.pending(), 0);
});
await test("native metadata context has no route or account; mismatched identity fails closed", async () => {
  const f = fixture(); f.capture();
  for (const [event, ctx] of [
    [meta(), { runId: "other", sessionKey: SESSION }],
    [meta("x", "unknown"), {}], [meta("x", "run-1", { sessionKey: "other" }), {}],
    [meta("x", "run-1", { sessionId: "other" }), {}],
    [{ runId: "run-1", callId: "x" }, {}], [{ callId: "x", sessionKey: SESSION }, { runId: "run-1" }],
    [meta(""), {}],
  ]) assert.equal(f.start(event, ctx), false);
  assert.equal(f.start({ runId: "run-1", callId: "call-1" }, { runId: "run-1", sessionId: "session-1" }), true);
  f.time.tick(20_000); await f.observer.settled();
  assert.equal(f.observer.end({ event: meta(), ctx: { sessionId: "wrong" } }), false);
  assert.equal(f.end(), true); await f.observer.settled(); assert.equal(f.sent.length, 1); f.observer.dispose();
});
await test("unsafe routes/accounts/triggers/provenance are never admitted", async () => {
  for (const extra of [
    { runId: "" }, { sessionKey: "" }, { sessionId: "" }, { accountId: "wrong" },
    { chatId: "other" }, { channel: "telegram" }, { jobId: "job" },
    { trigger: "cron" }, { trigger: "heartbeat" }, { trigger: "subagent" }, { trigger: "internal" },
    { inputProvenance: { kind: "inter_session" } }, { inputProvenance: { kind: "internal_system" } },
    { sessionKey: "agent:main:subagent:abc" },
    { sessionKey: SESSION + ":thread:123" },
    { sessionKey: SESSION.replace(MODEL_WAIT_CANARY, "999"), chatId: "999" },
  ]) {
    const f = fixture(); assert.equal(f.capture(context("run-1", extra)), false);
    f.time.tick(60_000); await flush(); assert.equal(f.sent.length, 0); assert.equal(f.time.pending(), 0);
  }
  for (const event of [{}, { accountId: "" }, { accountId: "default", runId: "different" }]) {
    const f = fixture(); assert.equal(f.capture(context(), event), false);
  }
  for (const routes of [[], ["*"], ["discord:*"], ["discord:channel:999"], [SESSION + ":thread:1"]]) {
    const f = fixture(); assert.equal(f.capture(context(), { accountId: "default" }, { ...config, modelWaitRoutes: routes }), false);
  }
  const f = fixture(); assert.equal(f.capture(context(), { accountId: "default" },
    { ...config, modelWaitRoutes: ["discord:channel:" + MODEL_WAIT_CANARY] }), true); f.observer.dispose();
});
await test("concurrent runs isolated, other channels never enabled even if allowlisted", async () => {
  const f = fixture(); f.capture(); f.capture(context("run-2"), { accountId: "second-account" });
  const other = context("run-3", { sessionKey: "agent:main:discord:channel:999", chatId: "999" });
  assert.equal(f.capture(other, { accountId: "default" }, { ...config, modelWaitRoutes: [other.sessionKey] }), false);
  f.start(); f.start(meta("call-2", "run-2"), { sessionId: "session-1" });
  f.time.tick(20_000); await f.observer.settled(); assert.equal(f.sent.length, 2);
  f.end(); await f.observer.settled(); assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent.filter((x) => x.ctx.runId === "run-2").map((x) => x.kind), ["wait"]);
  f.observer.dispose();
});
await test("queued wait cancelled if ended synchronously before dispatch", async () => {
  const f = fixture(); f.capture(); f.start(); f.time.tick(20_000); f.end();
  await f.observer.settled(); assert.equal(f.sent.length, 0); f.observer.dispose();
});
await test("in-flight wait receipt serializes terminal and next call; no stale waiting", async () => {
  const pending = deferred(); const f = fixture((x) => x.kind === "wait" ? pending.promise : confirmed());
  f.capture(); f.start(); f.time.tick(20_000); await flush(); assert.equal(f.sent.length, 1);
  f.end(); f.start(meta("call-2")); f.time.tick(20_000); await flush(); assert.equal(f.sent.length, 1);
  f.end({}, meta("call-2")); pending.resolve(confirmed()); await f.observer.settled();
  assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]); f.observer.dispose();
});
for (const result of [undefined, { isError: true }, { details: { deliveryState: "unknown" } },
  { details: { deliveryState: "confirmed" } }, { details: { deliveryState: "suppressed", messageId: "id" } },
  new Error("dispatch rejected or unknown")]) await test("unknown/rejected/suppressed delivery never retries or recovers", async () => {
  const f = fixture(() => { if (result instanceof Error) throw result; return result; });
  f.capture(); f.start(); f.time.tick(20_000); await f.observer.settled();
  f.end(); f.start(meta("new-retry")); f.time.tick(20000); f.end({}, meta("new-retry"));
  f.observer.agentEnd({ event: { success: false, runId: "run-1" }, ctx: { sessionKey: SESSION } });
  f.time.tick(60000); await f.observer.settled();
  assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]); f.observer.dispose();
});
await test("agent_end clears all call timers and only reports after wait", async () => {
  for (const success of [true, false]) for (const waited of [true, false]) {
    const f = fixture(); f.capture(); f.start(); if (waited) { f.time.tick(20000); await f.observer.settled(); }
    f.observer.agentEnd({ event: { success, runId: "run-1" }, ctx: { sessionKey: SESSION } });
    await f.observer.settled(); f.time.tick(60000); await flush();
    assert.deepEqual(f.sent.map((x) => x.kind), waited ? (success ? ["wait"] : ["wait", "failed"]) : []);
    assert.equal(f.start(meta("new-call")), false); f.observer.dispose(); assert.equal(f.time.pending(), 0);
  }
});
await test("tool/manual progress cancels model timer without enabling auto-start", async () => {
  for (const toolName of ["exec", "status_update_ui"]) {
    const f = fixture(); f.capture(); f.start(); f.time.tick(19999);
    f.observer.progress({ event: { toolName }, ctx: { runId: "run-1", sessionId: "session-1" } });
    f.time.tick(20000); await f.observer.settled(); assert.equal(f.sent.length, 0); f.observer.dispose();
  }
});
await test("reset/session cleanup is scoped; clear/dispose prevents ghosts", async () => {
  for (const method of ["cleanup", "clear", "dispose"]) for (const inflight of [false, true]) {
    const pending = deferred(); const f = fixture(() => pending.promise); f.capture(); f.start();
    if (inflight) { f.time.tick(20000); await flush();
      f.observer.agentEnd({ event: { success: false, runId: "run-1" }, ctx: { sessionKey: SESSION } }); }
    f.observer[method](method === "cleanup" ? { sessionKey: SESSION } : undefined);
    pending.resolve(confirmed()); f.time.tick(60000); await flush();
    assert.equal(f.sent.length, inflight ? 1 : 0); assert.equal(f.observer.size(), 0); assert.equal(f.time.pending(), 0);
    if (method === "dispose") assert.equal(f.capture(), false);
  }
  const f = fixture(); f.capture(); f.capture(context("run-2", { sessionId: "session-2" }));
  f.observer.cleanup({ sessionId: "session-1" }); assert.equal(f.observer.size(), 1); f.observer.dispose();
});
await test("TTL, run cap and per-run call cap are bounded", async () => {
  const f = fixture();
  for (let i = 0; i < modelWaitLimits.runs; i++) assert.equal(f.capture(context("run-" + i)), true);
  assert.equal(f.capture(context("over-cap")), false);
  for (let i = 0; i < modelWaitLimits.callsPerRun; i++) assert.equal(f.start(meta("call-" + i)), true);
  assert.equal(f.start(meta("over-cap")), false);
  f.time.tick(modelWaitLimits.ttlMs); await flush(); assert.equal(f.sent.length, 0);
  assert.equal(f.observer.size(), 0); assert.equal(f.time.pending(), 0);
});
await test("actual delivery preparation cancellation and structured receipts", async () => {
  clearDeliveryGuardForTest(); const adapterReady = deferred(); const sent = [];
  // Use actual delivery with a synthetic adapter, no network or model calls.
  const time = clock();
  const api = { pluginConfig: { title: "測試", style: "text" }, config: {},
    runtime: { channel: { outbound: { loadAdapter: () => adapterReady.promise } } } };
  const observer = createModelWaitObserver({ ...time, deliver: ({ ctx, message, scope, shouldDispatch }) =>
    executeStatusUpdateUi({ api, ctx, params: { message }, deliveryScope: scope, shouldDispatch }) });
  observer.capture({ event: { accountId: "default" }, ctx: context(), pluginConfig: config });
  observer.start({ event: meta(), ctx: {} }); time.tick(20000); await flush();
  observer.end({ event: { ...meta(), outcome: "completed" }, ctx: {} });
  adapterReady.resolve({ sendText: async (x) => { sent.push(x); return { messageId: "actual-1" }; } });
  await observer.settled(); assert.equal(sent.length, 0); observer.dispose();
  const ctx = { runId: "receipt-run", deliveryContext: { channel: "discord", to: "channel:" + MODEL_WAIT_CANARY, accountId: "default" } };
  const first = await executeStatusUpdateUi({ api, ctx, params: { message: "fixed" }, deliveryScope: "call-1" });
  assert.equal(first.details.deliveryState, "confirmed"); assert.equal(first.details.messageId, "actual-1");
  const duplicate = await executeStatusUpdateUi({ api, ctx, params: { message: "fixed" }, deliveryScope: "call-1" });
  assert.equal(duplicate.details, undefined);
  await executeStatusUpdateUi({ api, ctx, params: { message: "fixed" }, deliveryScope: "call-2" });
  assert.equal(sent.length, 2);
});

await test("presentation render race is fenced before dispatch", async () => {
  clearDeliveryGuardForTest();
  const rendering = deferred(), time = clock(), sent = [];
  const api = { pluginConfig: { title: "測試", style: "presentation" }, config: {},
    runtime: { channel: { outbound: { loadAdapter: async () => ({
      sendText: async (args) => { sent.push(args); return { messageId: "fallback" }; },
      renderPresentation: () => rendering.promise,
      sendPayload: async (args) => { sent.push(args); return { messageId: "rich" }; },
    }) } } } };
  const observer = createModelWaitObserver({ ...time, deliver: ({ ctx, message, scope, shouldDispatch }) =>
    executeStatusUpdateUi({ api, ctx, params: { message }, deliveryScope: scope, shouldDispatch }) });
  observer.capture({ event: { accountId: "default" }, ctx: context(), pluginConfig: config });
  observer.start({ event: meta(), ctx: {} }); time.tick(20000); await flush();
  observer.end({ event: { ...meta(), outcome: "completed" }, ctx: {} });
  rendering.resolve({ text: "", presentation: {} });
  await observer.settled(); assert.equal(sent.length, 0); observer.dispose();
});
await test("terminal rejection and in-flight agent_end do not resend", async () => {
  const pending = deferred();
  const f = fixture((args) => {
    if (args.kind === "wait") return pending.promise;
    throw new Error("terminal outcome unknown");
  });
  f.capture(); f.start(); f.time.tick(20000); await flush();
  f.observer.agentEnd({ event: { success: false, runId: "run-1" }, ctx: { sessionId: "session-1" } });
  assert.equal(f.sent.length, 1); pending.resolve(confirmed()); await f.observer.settled();
  assert.deepEqual(f.sent.map((args) => args.kind), ["wait", "failed"]);
  f.end(); f.observer.agentEnd({ event: { success: false, runId: "run-1" }, ctx: { sessionId: "session-1" } });
  f.time.tick(60000); await f.observer.settled(); assert.equal(f.sent.length, 2); f.observer.dispose();
});

await test("four slow calls with tools, manual cards and retries consume one run wait", async () => {
  const f = fixture(); f.capture();
  for (let i = 0; i < 4; i++) {
    const event = meta("cycle-" + i);
    assert.equal(f.start(event), true);
    f.time.tick(20_001); await f.observer.settled();
    f.end(i % 2 ? {} : { outcome: "error", failureKind: "timeout" }, event);
    for (const toolName of ["exec", "status_update_ui", "status_update_ui"]) {
      f.observer.progress({ event: { toolName }, ctx: context() });
    }
    assert.equal(f.capture(), false, "duplicate admission must not reset quota");
    await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]);
  }
  f.observer.agentEnd({ event: { success: true }, ctx: context() });
  await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]);
  assert.equal(f.time.pending(), 1, "only bounded expiry remains");
  f.capture(context("next-run"));
  f.start(meta("next-call", "next-run"), context("next-run"));
  f.time.tick(20_001); await f.observer.settled();
  f.end({}, meta("next-call", "next-run"));
  f.observer.agentEnd({ event: { success: true }, ctx: context("next-run") });
  await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait", "wait"]);
  assert.notEqual(f.sent[0].scope, f.sent[1].scope); f.observer.dispose();
});
await test("timeout retry success never claims premature or final failure", async () => {
  const f = fixture(); f.capture(); f.start(); f.time.tick(20001); await f.observer.settled();
  f.end({ outcome: "error", failureKind: "timeout" });
  await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]);
  f.start(meta("retry")); f.time.tick(20001); await f.observer.settled(); f.end({}, meta("retry"));
  f.observer.agentEnd({ event: { success: true }, ctx: context() });
  await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]); f.observer.dispose();
});
for (const failureKind of ["timeout", "aborted", "connection_reset"]) {
  await test("definitive failure retains best metadata classification " + failureKind, async () => {
    const f = fixture(); f.capture(); f.start(); f.time.tick(20001); await f.observer.settled();
    f.end({ outcome: "error", failureKind });
    f.observer.progress({ ctx: context() });
    f.start(meta("retry")); f.time.tick(20001); f.end({ outcome: "error" }, meta("retry"));
    await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]);
    for (let i = 0; i < 3; i++) f.observer.agentEnd({ event: { success: false }, ctx: context() });
    await f.observer.settled();
    assert.deepEqual(f.sent.map((x) => x.kind), ["wait", failureKind === "aborted" ? "stopped"
      : failureKind === "timeout" ? "timeout" : "failed"]);
    f.observer.dispose();
  });
}
await test("overlapping calls at threshold share one atomic wait claim", async () => {
  const f = fixture(); f.capture();
  for (let i = 0; i < 4; i++) f.start(meta("parallel-" + i));
  f.time.tick(20000); await f.observer.settled();
  f.observer.agentEnd({ event: { success: false }, ctx: context() });
  await f.observer.settled(); assert.deepEqual(f.sent.map((x) => x.kind), ["wait", "failed"]);
  f.observer.dispose();
});
await test("stale queued wait consumes quota without resurrecting on a later call", async () => {
  for (const endedBy of ["model", "progress", "agent"]) {
    const f = fixture(); f.capture(); f.start(); f.time.tick(20000);
    if (endedBy === "model") f.end({ outcome: "error", failureKind: "timeout" });
    else if (endedBy === "progress") f.observer.progress({ ctx: context() });
    else f.observer.agentEnd({ event: { success: false }, ctx: context() });
    await f.observer.settled(); assert.equal(f.sent.length, 0);
    f.start(meta("later")); f.time.tick(20001); await f.observer.settled();
    f.observer.agentEnd({ event: { success: false }, ctx: context() });
    await f.observer.settled(); assert.equal(f.sent.length, 0); f.observer.dispose();
  }
});
await test("in-flight wait with successful or unknown run end has no terminal", async () => {
  for (const success of [true, undefined]) {
    const pending = deferred(), f = fixture(() => pending.promise);
    f.capture(); f.start(); f.time.tick(20000); await flush();
    f.observer.agentEnd({ event: { success }, ctx: context() });
    pending.resolve(confirmed()); await f.observer.settled();
    assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]); f.observer.dispose();
  }
});
await test("cleanup and recapture same identity cannot inherit in-flight receipt", async () => {
  for (const method of ["cleanup", "clear"]) {
    const pending = deferred(), f = fixture(() => pending.promise);
    f.capture(); f.start(); f.time.tick(20000); await flush();
    f.observer.agentEnd({ event: { success: false }, ctx: context() });
    f.observer[method](method === "cleanup" ? { runId: "run-1" } : undefined);
    f.capture(); f.start(meta("fresh"));
    pending.resolve(confirmed()); await flush();
    f.observer.agentEnd({ event: { success: false }, ctx: context() });
    f.time.tick(60000); await f.observer.settled();
    assert.deepEqual(f.sent.map((x) => x.kind), ["wait"]); f.observer.dispose();
  }
});

console.log("model-wait tests passed (" + cases + " deterministic scenarios)");
