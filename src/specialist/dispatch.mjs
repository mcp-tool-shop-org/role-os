/**
 * Specialist dispatch — the consumer-facing entry point. Wires registry → gate → (specialist
 * | Claude) → shadow probe → halt check, and returns a receipt the caller can attach to its
 * own audit trail.
 *
 * The consumer supplies the Claude path (`claudeFn`) and the domain-aware agreement
 * comparator (`agreeFn`). This keeps the tier consumer-agnostic — `verify-citations` will
 * supply prism-aware functions; the future Token Budget Analyst will supply budget-aware
 * ones; an external consumer can supply anything.
 *
 * The dispatch is fail-open in three places:
 *   1. The gate fails open (registry/gate-level rejects → Claude).
 *   2. The specialist call fails open (transport/parse/adapter-mismatch errors → Claude).
 *   3. A consumer-side reject of the specialist's verdict (its own guards, e.g. prism's
 *      submodularity check) is reported back through `consumerReject` and the caller can
 *      retry against Claude. The dispatcher itself doesn't see consumer guards — it just
 *      surfaces the specialist's verdict and lets the caller apply them.
 *
 * Halt persistence is the exception: it is fail-CLOSED. A sticky halt that cannot be
 * written must surface STATE_PERSIST_ERROR rather than vanish across process boundaries.
 * A STATE_PARSE_ERROR / STATE_SCHEMA_MISMATCH on load likewise refuses specialist
 * routing until the operator repairs the file — it must never reset to emptyState()
 * (that wipe is how a halt silently unsticks).
 *
 * Shadow probes happen on the Kth specialist dispatch (the gate routed to a specialist).
 * They never fire when the gate routed to Claude — there is nothing to compare. They
 * also never fire against a synthetic fail-open claudeFn (no second opinion exists).
 * After a probe, the halt check runs and may flip the role into a halted state.
 */

import { loadRegistry } from "./registry.mjs";
import { gate, defaultClassifier } from "./gate.mjs";
import { callSpecialist } from "./client.mjs";
import {
  loadState,
  saveStateAsync,
  quotaStateFor,
  recordDispatch,
  incrementProbeCounter,
  resetProbeCounter,
  getHalt,
  setHalt,
} from "./state.mjs";
import {
  shouldShadowProbe,
  recordProbe,
  checkHalt,
  contrastiveHaltMessage,
  appendHaltEvent,
  resolveShadowConfig,
} from "./shadow.mjs";
import { logDispatchInputAsync } from "./field-log.mjs";
import { dirname, join, resolve } from "node:path";

const DEFAULT_REGISTRY_PATH = ".role-os/specialists.json";
const DEFAULT_STATE_PATH = ".role-os/specialist-state.json";
const DEFAULT_EVENTS_PATH = ".role-os/specialist-events.jsonl";
const DEFAULT_WINDOW = 200;

/**
 * Per-path in-process promise queue serializing `specialist-state.json` read-modify-write
 * updates so concurrent dispatches and background shadow probes never clobber quota entries,
 * probe counters, or sticky halts.
 */
const _stateQueues = new Map();

function withStateLock(statePath, fn) {
  const key = resolve(statePath);
  const prev = _stateQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => { if (_stateQueues.get(key) === tail) _stateQueues.delete(key); },
    () => { if (_stateQueues.get(key) === tail) _stateQueues.delete(key); },
  );
  _stateQueues.set(key, tail);
  return next;
}

/**
 * @typedef {object} DispatchReceipt
 * @property {string} schema
 * @property {string} role
 * @property {string} ts                       ISO-8601
 * @property {string} trace_id
 * @property {"specialist"|"claude"} route     gate's decision
 * @property {"specialist"|"claude"} source    where `result` actually came from
 * @property {object} decision                 from gate.mjs
 * @property {object} [specialist_call]
 * @property {object} [shadow]
 */

/**
 * Run a dispatch through the specialist tier.
 *
 * @param {object} params
 * @param {string} params.role
 * @param {*}      params.input
 * @param {(input:any) => Promise<*>} params.claudeFn  the role's Claude-backed path
 * @param {(specialistVerdict:any, claudeVerdict:any) => boolean} [params.agreeFn]
 *        domain comparator for shadow probes; defaults to strict deep-equal
 * @param {string} params.traceId
 * @param {string} params.nowIso              ISO-8601; injected for testability
 * @param {object} [params.paths]             { registry, state, events } file paths
 * @param {object} [params.classifier]        gate classifier (scoreFn + oodFn)
 * @param {Function} [params.httpFn]          injectable HTTP for the specialist call
 * @param {object} [params.shadow]            { K, N, tau } overrides
 * @param {boolean} [params.syncShadow=false] when true, await shadow probe inline before returning
 * @param {(err:Error) => void} [params.onShadowError] optional hook for background shadow probe errors
 * @param {number} [params.windowSize]        quota window size; default 200
 * @param {number} [params.timeoutMs]         specialist call timeout
 * @returns {Promise<{ result: *, receipt: DispatchReceipt, shadowProbe: Promise<object>|null }>}
 */
export async function dispatchSpecialist({
  role,
  input,
  claudeFn,
  agreeFn = strictEqualVerdicts,
  traceId,
  nowIso,
  paths = {},
  classifier = defaultClassifier,
  httpFn,
  shadow: shadowCfg = {},
  syncShadow = false,
  onShadowError,
  windowSize = DEFAULT_WINDOW,
  timeoutMs,
  allowedHosts,
}) {
  if (typeof claudeFn !== "function") {
    throw new Error("dispatchSpecialist: claudeFn (the Claude-backed path) is required");
  }
  if (typeof traceId !== "string" || !traceId) {
    throw new Error("dispatchSpecialist: traceId is required");
  }
  if (typeof nowIso !== "string" || !nowIso) {
    throw new Error("dispatchSpecialist: nowIso is required");
  }

  const registryPath = paths.registry || process.env.ROLEOS_SPECIALISTS_PATH || DEFAULT_REGISTRY_PATH;
  const statePath = paths.state || process.env.ROLEOS_SPECIALIST_STATE_PATH || DEFAULT_STATE_PATH;
  const eventsPath = paths.events || process.env.ROLEOS_SPECIALIST_EVENTS_PATH || DEFAULT_EVENTS_PATH;
  // The field-input log lives beside the events ledger by default, so any caller that already
  // points events at a tmp dir gets a co-located field log for free (hermetic tests).
  const fieldLogPath =
    paths.fieldLog || process.env.ROLEOS_SPECIALIST_FIELD_LOG_PATH || join(dirname(eventsPath), "specialist-field-log.jsonl");

  const { K, N, tau } = resolveShadowConfig(shadowCfg);

  // ── Load registry + state ────────────────────────────────────────────────────────────────
  const urlPolicyOpts = allowedHosts ? { allowedHosts } : {};
  const { byRole, errors: regErrors } = loadRegistry(registryPath, urlPolicyOpts);
  let state;
  let stateLoadError = null;
  try {
    state = loadState(statePath);
  } catch (err) {
    // Corrupt / mismatched state must NOT reset to emptyState() — that wipe drops a
    // sticky halt and re-opens specialist routing. Refuse the specialist until repaired.
    stateLoadError = err;
  }
  const entry = byRole.get(role) || null;

  if (stateLoadError) {
    const result = await claudeFn(input);
    try {
      await logDispatchInputAsync(fieldLogPath, {
        role, ts: nowIso, traceId, route: "claude", source: "claude", input,
        verdict: result,
      });
    } catch { /* best-effort */ }
    const code = stateLoadError.code || "STATE_LOAD_ERROR";
    return {
      result,
      shadowProbe: null,
      receipt: {
        schema: "roleos-specialist-receipt/v1",
        role,
        ts: nowIso,
        trace_id: traceId,
        route: "claude",
        source: "claude",
        decision: {
          route: "claude",
          reason: "state_unreadable",
          score: 0,
          ood: false,
          quotaOk: true,
          detail: `${code}: repair ${statePath} before specialist routing resumes (${stateLoadError.message})`,
        },
      },
    };
  }

  const haltState = entry ? getHalt(state, role) : { halted: false };

  // ── Gate decision ────────────────────────────────────────────────────────────────────────
  const quotaState = quotaStateFor(state, role, windowSize);
  const decision = entry
    ? gate({ role, input, registryEntry: entry, quotaState, haltState, classifier })
    : { route: "claude", reason: "no_registry_entry", score: 0, ood: false, quotaOk: true, detail: regErrors.length ? `registry errors: ${regErrors.join("; ")}` : "no registry entry for role" };

  // ── Route to specialist or Claude ────────────────────────────────────────────────────────
  let specialistCall = null;
  let result;
  let source;
  if (decision.route === "specialist" && entry) {
    const active = entry.versions.find((v) => v.id === entry.active_version);
    specialistCall = await callSpecialist({
      backendUrl: entry.backend_url,
      adapterId: active.adapter_id,
      role,
      input,
      traceId,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(allowedHosts ? { allowedHosts } : {}),
      ...(httpFn ? { httpFn } : {}),
    });
    if (specialistCall.ok) {
      result = specialistCall.verdict;
      source = "specialist";
    } else {
      // Specialist call failed → fail open to Claude. The gate's "route" was specialist, but
      // the realized source is Claude. Both are recorded in the receipt.
      result = await claudeFn(input);
      source = "claude";
    }
  } else {
    result = await claudeFn(input);
    source = "claude";
  }

  // ── Field-input logging (S5) ─────────────────────────────────────────────────────────────
  // Accumulate the distribution of inputs each role actually sees so the field-vs-exam drift
  // check has something to test against. Both routes are logged, tagged with the realized
  // source. Best-effort: a logging failure must never break a dispatch. Halt persistence
  // below is fail-closed (not best-effort). The embedder is NOT pinned here — embedding
  // is deferred to analysis time.
  try {
    await logDispatchInputAsync(fieldLogPath, {
      role, ts: nowIso, traceId, route: decision.route, source, input,
      verdict: result,
      score: source === "specialist" && specialistCall ? specialistCall.score : undefined,
    });
  } catch { /* best-effort */ }

  // ── Serialized state update (quota + probe counter) ──────────────────────────────────────
  // Reload latest state inside the per-path queue before mutating and saving so concurrent
  // dispatches never drop quota entries, probe increments, or sticky halts.
  let shadow = null;
  let fireProbeCounter = null;

  const receipt = {
    schema: "roleos-specialist-receipt/v1",
    role,
    ts: nowIso,
    trace_id: traceId,
    route: decision.route,
    source,
    decision,
    ...(specialistCall ? { specialist_call: stripVerdictFromCall(specialistCall) } : {}),
  };

  await withStateLock(statePath, async () => {
    let latest;
    try {
      latest = loadState(statePath);
    } catch {
      latest = state;
    }
    // Record EVERY dispatch (both routes) in the quota window, tagged with the REALIZED source.
    recordDispatch(latest, source, windowSize, parseIsoMs(nowIso));

    if (source === "specialist") {
      if (isSyntheticFailOpen(claudeFn)) {
        shadow = { fired: false, skipped: "synthetic_fail_open" };
      } else {
        const c = incrementProbeCounter(latest, role);
        if (shouldShadowProbe(c, K)) {
          resetProbeCounter(latest, role);
          fireProbeCounter = c;
          shadow = { fired: true, status: "pending", counter: c };
        } else {
          shadow = { fired: false, counter: c };
        }
      }
    }

    if (shadow) receipt.shadow = shadow;

    const haltMustPersist = getHalt(latest, role).halted;
    if (haltMustPersist) {
      try {
        await saveStateAsync(statePath, latest);
      } catch (err) {
        receipt.persist_error = String(err && err.message ? err.message : err);
        const wrapped = new Error(`failed to persist specialist halt to ${statePath}: ${err.message}`);
        wrapped.code = "STATE_PERSIST_ERROR";
        wrapped.cause = err;
        wrapped.result = result;
        wrapped.receipt = receipt;
        throw wrapped;
      }
    } else {
      try { await saveStateAsync(statePath, latest); } catch { /* best-effort for quota/probe counters */ }
    }
  });

  // ── Shadow probe (async off the response path by default) ────────────────────────────────
  // Probes only fire when the dispatch actually went to a specialist (source === "specialist")
  // and the counter reached K. Running asynchronously keeps dispatch tail latency free of
  // Claude round-trips; callers needing deterministic settlement await `shadowProbe` or pass
  // `{ syncShadow: true }`.
  if (fireProbeCounter === null) {
    return { result, receipt, shadowProbe: null };
  }

  const runProbe = async () => {
    const claudeVerdict = await claudeFn(input);
    const comparison = compareVerdicts(agreeFn, result, claudeVerdict);
    if (!comparison.comparable) {
      // abstain / incomparable — do not record a disagreement
      const settled = { fired: false, skipped: "incomparable", counter: fireProbeCounter };
      receipt.shadow = settled;
      return settled;
    }
    const agreed = comparison.agreed;
    const specialist_summary = summarize(result);
    const claude_summary = summarize(claudeVerdict);
    recordProbe(eventsPath, {
      role,
      ts: nowIso,
      trace_id: traceId,
      agreed,
      specialist_summary,
      claude_summary,
    });
    const { probes, rate, agreed: agreedCount, shouldHalt } = checkHalt(eventsPath, role, N, tau);
    const settled = { fired: true, status: "settled", agreed, probes, rate, halt_triggered: shouldHalt };

    if (shouldHalt) {
      await withStateLock(statePath, async () => {
        // Reload latest state inside the serialized queue so concurrent dispatches never lose
        // quota/probe updates or drop a sticky halt.
        const fresh = loadState(statePath);
        if (!getHalt(fresh, role).halted) {
          const reason = contrastiveHaltMessage({
            role, probes, rate, tau, specialist_summary, claude_summary,
          });
          setHalt(fresh, role, { reason, since: nowIso });
          // `agreed` is checkHalt's exact window count — never recompute it lossily from the rate.
          appendHaltEvent(eventsPath, {
            role, ts: nowIso, reason, probes, agreed: agreedCount, rate, tau,
            specialist_summary, claude_summary,
          });
          try {
            await saveStateAsync(statePath, fresh);
          } catch (err) {
            receipt.persist_error = String(err && err.message ? err.message : err);
            const wrapped = new Error(`failed to persist specialist halt to ${statePath}: ${err.message}`);
            wrapped.code = "STATE_PERSIST_ERROR";
            wrapped.cause = err;
            wrapped.result = result;
            wrapped.receipt = receipt;
            throw wrapped;
          }
        }
      });
    }

    receipt.shadow = settled;
    return settled;
  };

  if (syncShadow) {
    const settled = await runProbe();
    return { result, receipt, shadowProbe: Promise.resolve(settled) };
  }

  const shadowProbe = runProbe().catch((err) => {
    if (typeof onShadowError === "function") {
      try { onShadowError(err); } catch { /* error hook must not mask probe failure */ }
    }
    throw err;
  });
  // Prevent unhandledRejection crashes for fire-and-forget callers; awaiting `shadowProbe`
  // still surfaces the exact rejection (including STATE_PERSIST_ERROR).
  shadowProbe.catch(() => {});

  return { result, receipt, shadowProbe };
}

/** Default verdict comparator — strict deep-equal on JSON-stringifiable verdicts. */
function strictEqualVerdicts(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b); }
  catch { return false; }
}

/**
 * Domain comparator wrapper. `null`/`undefined` means the pair is incomparable
 * (e.g. an abstain fallback) — the caller must not record a disagreement.
 * A throwing comparator is still a disagreement (existing contract).
 */
function compareVerdicts(fn, a, b) {
  try {
    const r = fn(a, b);
    if (r === null || r === undefined) return { comparable: false };
    return { comparable: true, agreed: !!r };
  } catch {
    return { comparable: true, agreed: false };
  }
}

/** Marker on a claudeFn that is a synthetic fail-open, not a real second opinion. */
function isSyntheticFailOpen(fn) {
  return typeof fn === "function" && fn.syntheticFailOpen === true;
}

function parseIsoMs(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/** Operator-facing one-liner for the shadow-probe log. */
function summarize(v) {
  if (v === null || v === undefined) return "(none)";
  if (typeof v === "string") return v.slice(0, 80);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try { return JSON.stringify(v).slice(0, 120); } catch { return "(unserializable)"; }
}

/** Don't repeat the verdict in `specialist_call`; it's already in `result`/receipt source. */
function stripVerdictFromCall(call) {
  const { verdict: _verdict, ...rest } = call;
  return rest;
}
