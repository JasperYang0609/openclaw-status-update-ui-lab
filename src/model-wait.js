import { parseSessionKeyRoute } from "./core.js";
import { resolveAutomaticRoute } from "./turn-enforcement.js";

// Initial canary is deliberately pinned, even if an operator supplies other routes.
export const MODEL_WAIT_CANARY = "100000000000000001";
export const modelWaitLimits = Object.freeze({ runs: 128, callsPerRun: 64, ttlMs: 3_600_000 });
export const modelWaitMessages = Object.freeze({
  wait: "狀態更新：目前仍在等待模型回應；收到結果後會繼續處理並驗證。",
  timeout: "狀態更新：本次處理已結束，曾發生模型回應逾時；接著需確認恢復方式。",
  stopped: "狀態更新：本次處理已結束，曾發生模型呼叫中止；接著需確認是否重新執行。",
  failed: "狀態更新：本次處理失敗，等待已結束；接著需確認恢復方式。",
});
const text = (value) => typeof value === "string" ? value.trim() : "";

export function resolveModelWaitConfig(config = {}) {
  const delay = config.modelWaitAfterMs;
  return {
    afterMs: typeof delay === "number" && Number.isFinite(delay) && delay > 0
      ? Math.max(5_000, Math.min(60_000, Math.trunc(delay))) : 0,
    routes: Array.isArray(config.modelWaitRoutes)
      ? config.modelWaitRoutes.filter((route) => typeof route === "string").slice(0, 128) : [],
  };
}

export function createModelWaitObserver({
  deliver,
  now = () => Date.now(),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  background = (run) => run(),
} = {}) {
  if (typeof deliver !== "function") throw new TypeError("deliver must be a function");
  const runs = new Map();
  let disposed = false;

  function owned(run) {
    return !disposed && runs.get(run.runId) === run && !run.cancelled && now() < run.expiresAt;
  }
  function cancelTimer(call) {
    if (call.timer !== undefined) clearTimeoutFn(call.timer);
    call.timer = undefined;
  }
  function remove(run) {
    if (runs.get(run.runId) !== run) return;
    run.cancelled = true;
    clearTimeoutFn(run.expiryTimer);
    for (const call of run.calls.values()) cancelTimer(call);
    runs.delete(run.runId);
  }
  function prune() {
    for (const run of runs.values()) if (now() >= run.expiresAt) remove(run);
  }
  function enqueue(run, action) {
    // End hooks mutate state synchronously; queued waits recheck immediately before I/O.
    // A terminal message waits for an already dispatched wait's confirmed receipt.
    run.queue = run.queue.then(() => background(() => owned(run) ? action() : undefined)).catch(() => {});
  }
  function matches(run, event, ctx) {
    const ids = [event?.runId, ctx?.runId].map(text).filter(Boolean);
    if (!ids.length || ids.some((id) => id !== run.runId)) return false;
    let hasSession = false;
    for (const source of [event, ctx]) {
      for (const key of ["sessionKey", "sessionId"]) {
        const value = text(source?.[key]);
        if (value) {
          hasSession = true;
          if (value !== run[key]) return false;
        }
      }
    }
    return hasSession;
  }
  function find(event = {}, ctx = {}) {
    prune();
    const runId = text(event.runId) || text(ctx.runId);
    const run = runs.get(runId);
    return run && owned(run) && matches(run, event, ctx) ? run : null;
  }
  function capture({ event = {}, ctx = {}, pluginConfig = {} } = {}) {
    if (disposed) return false;
    const config = resolveModelWaitConfig(pluginConfig);
    if (!config.afterMs || !config.routes.length) return false;
    // Native provenance, never user-role text, distinguishes internal/inter-session inputs.
    if (ctx.trigger !== "user" || ctx.jobId
      || (ctx.inputProvenance && ctx.inputProvenance.kind !== "external_user")) return false;
    const runId = text(ctx.runId);
    const sessionKey = text(ctx.sessionKey);
    const sessionId = text(ctx.sessionId);
    const accountId = text(event.accountId);
    if (!runId || !sessionKey || !sessionId || !accountId
      || (text(event.runId) && text(event.runId) !== runId)
      || (text(ctx.accountId) && text(ctx.accountId) !== accountId)) return false;
    const parsed = parseSessionKeyRoute(sessionKey);
    const route = resolveAutomaticRoute(event, ctx);
    if (!parsed || !route || route.channel !== "discord" || route.threadId
      || route.to !== `channel:${MODEL_WAIT_CANARY}`) return false;
    if (!config.routes.includes(sessionKey)
      && !config.routes.includes(`discord:channel:${MODEL_WAIT_CANARY}`)) return false;
    prune();
    const prior = runs.get(runId);
    if (prior) {
      // Never retarget a captured run, including a conflicting duplicate admission.
      if (prior.sessionKey !== sessionKey || prior.sessionId !== sessionId
        || prior.accountId !== accountId) {
        prior.cancelled = true;
        for (const call of prior.calls.values()) cancelTimer(call);
      }
      return false;
    }
    if (runs.size >= modelWaitLimits.runs) return false;
    const run = {
      runId, sessionKey, sessionId, accountId, afterMs: config.afterMs,
      expiresAt: now() + modelWaitLimits.ttlMs,
      calls: new Map(), queue: Promise.resolve(), ended: false, cancelled: false,
      waitClaimed: false, waitConfirmed: false, terminalClaimed: false, failureKind: "failed",
      ctx: {
        runId, sessionKey, sessionId,
        deliveryContext: { ...route, runId, sessionKey, sessionId },
      },
    };
    runs.set(runId, run);
    run.expiryTimer = background(() => setTimeoutFn(() => remove(run), modelWaitLimits.ttlMs));
    run.expiryTimer?.unref?.();
    return true;
  }
  function start({ event = {}, ctx = {} } = {}) {
    if (!text(event.runId) || !text(event.callId)) return false;
    const run = find(event, ctx);
    if (!run || run.ended || run.calls.has(event.callId)
      || run.calls.size >= modelWaitLimits.callsPerRun) return false;
    const call = { callId: event.callId, active: true, ended: false };
    run.calls.set(call.callId, call);
    if (run.waitClaimed) return true;
    call.timer = background(() => setTimeoutFn(() => {
      call.timer = undefined;
      if (!owned(run) || run.ended || !call.active || run.waitClaimed) return;
      // One quota for the whole user run, including tools, progress and native retries.
      // Consume before queueing: stale, failed and unknown attempts never replenish it.
      run.waitClaimed = true;
      for (const other of run.calls.values()) cancelTimer(other);
      enqueue(run, async () => {
        if (run.ended || !call.active) return;
        const receipt = await deliver({ ctx: run.ctx, message: modelWaitMessages.wait,
          kind: "wait", shouldDispatch: () => owned(run) && call.active && !run.ended,
          scope: JSON.stringify([run.runId, "wait"]) });
        run.waitConfirmed = receipt?.isError !== true
          && receipt?.details?.deliveryState === "confirmed"
          && Boolean(receipt?.details?.messageId);
      });
    }, run.afterMs));
    call.timer?.unref?.();
    return true;
  }
  function finish(call) {
    if (!call.active) return false;
    call.active = false;
    cancelTimer(call);
    return true;
  }
  function end({ event = {}, ctx = {} } = {}) {
    if (!text(event.runId) || !text(event.callId)) return false;
    const run = find(event, ctx);
    if (!run || run.ended) return false;
    const call = run.calls.get(event.callId);
    if (call?.ended) return false;
    if (!call && run.calls.size >= modelWaitLimits.callsPerRun) return false;
    // Retain only the bounded metadata classification, never raw errors/payloads.
    // A non-final model failure may be retried; it must not produce a failure card.
    if (event.outcome === "error") {
      const kind = event.failureKind === "timeout" ? "timeout"
        : event.failureKind === "aborted" ? "stopped" : "failed";
      if (kind !== "failed" || run.failureKind === "failed") run.failureKind = kind;
    }
    if (!call) {
      run.calls.set(event.callId, { callId: event.callId, active: false, ended: true });
      return false;
    }
    call.ended = true;
    return finish(call);
  }
  function progress({ event = {}, ctx = {} } = {}) {
    const run = find(event, ctx);
    if (!run || run.ended) return;
    // Progress cancels stale inference timers, never the run-level wait quota.
    for (const call of run.calls.values()) finish(call);
  }
  function agentEnd({ event = {}, ctx = {} } = {}) {
    const run = find(event, ctx);
    if (!run || run.ended) return;
    run.ended = true;
    for (const call of run.calls.values()) finish(call);
    // Final answer owns successful completion. Only a definitive run failure may
    // close a confirmed wait; queue behind any in-flight wait receipt, exactly once.
    if (event.success !== false || run.terminalClaimed) return;
    run.terminalClaimed = true;
    const kind = run.failureKind;
    enqueue(run, async () => {
      if (!run.waitConfirmed) return;
      await deliver({ ctx: run.ctx, message: modelWaitMessages[kind], kind,
        shouldDispatch: () => owned(run),
        scope: JSON.stringify([run.runId, "terminal"]) });
    });
  }
  function cleanup({ runId, sessionKey, sessionId } = {}) {
    // Only selectors supplied by the host; absent selectors mean host-wide cleanup.
    for (const run of runs.values()) {
      if ((!runId || run.runId === runId) && (!sessionKey || run.sessionKey === sessionKey)
        && (!sessionId || run.sessionId === sessionId)) remove(run);
    }
  }
  function clear() { cleanup(); }
  function dispose() { disposed = true; clear(); }
  return { capture, start, end, progress, agentEnd, cleanup, clear, dispose,
    size: () => { prune(); return runs.size; },
    settled: () => Promise.all([...runs.values()].map((run) => run.queue)),
  };
}
