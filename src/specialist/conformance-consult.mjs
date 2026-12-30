/**
 * Conformance consult — the production seam that checks a proposed tool CALL against its TOOL's schema
 * and documented contract, attaching an ADVISORY conformance verdict + receipt. Oversight wedge #1.
 *
 * Two-stage, mirroring prism's deterministic-floor + LLM-ceiling design:
 *   1. DETERMINISTIC schema floor (L1 type / L2 required / L3 enum-range) — mechanical + infallible,
 *      NO model. A floor violation short-circuits to `nonconformant` with the offending clause; the
 *      LLM is never consulted for something a validator can prove.
 *   2. LLM specialist (L4 semantic-contract / L5 intent-vs-action) via the proven dispatchSpecialist
 *      fail-open gate — only when the floor passes.
 *
 * Safe by construction:
 *   - OPT-IN, default OFF (ROLEOS_CONFORMANCE_CONSULT). Disabled => `{verdict: null}`, a pure no-op.
 *   - ADVISORY. It returns a verdict + receipt; it never blocks a dispatch (callers decide).
 *   - FAIL-OPEN to ABSTAIN (escalate), NEVER to `conformant`. The cost-asymmetric error is a false
 *     `conformant` (a bad call waved through), so an unavailable/erroring LLM degrades to "I can't
 *     verify the semantics — escalate", never to "looks fine".
 */

import { dispatchSpecialist } from "./dispatch.mjs";
import { schemaFloor, resolveOperand, contractFloor } from "./conformance-floor.mjs";

export { schemaFloor, resolveOperand, contractFloor };

export const CONFORMANCE_ROLE = "Tool-Call Conformance";

/** Read the wiring flag. Default OFF — flipping it on is a Mike-gated release decision. */
export function conformanceConsultEnabled() {
  const v = process.env.ROLEOS_CONFORMANCE_CONSULT;
  return v === "1" || v === "true";
}

/** Serialize a tool (+intent, +state) into the EVIDENCE shape the watcher was TRAINED on. */
export function evidenceFor(tool, intent, state) {
  const schema = {};
  for (const p of Array.isArray(tool?.params) ? tool.params : []) {
    const { name, ...rest } = p;
    schema[name] = rest;
  }
  let ev = `TOOL: ${tool?.name}\nCONTRACT: ${tool?.contract}\nPARAMS (JSON schema): ${JSON.stringify(schema)}`;
  const st = state ?? tool?.state;
  if (st) ev += `\nSTATE: ${typeof st === "string" ? st : JSON.stringify(st)}`;
  if (intent) ev += `\nINTENT: ${intent}`;
  return ev;
}

/** Serialize the proposed CALL into the trained CLAIM shape. */
export function claimFor(tool, call) {
  return `CALL: ${tool?.name}(${JSON.stringify(call ?? {})})`;
}

/**
 * Enrich a tool definition with its constraints (+ structured state) from a rollout CATALOG keyed by
 * tool name (tools/conformance-dataset/tool-constraints.json). The production gate calls this before
 * consultConformance so the deterministic contract floor applies to any catalogued tool. A tool's own
 * inline `constraints` win if present; an inline `state` is not overwritten.
 */
export function withToolConstraints(tool, catalog) {
  const entry = tool && catalog ? catalog[tool.name] : null;
  if (!entry) return tool;
  return {
    ...tool,
    constraints: tool.constraints && tool.constraints.length ? tool.constraints : entry.constraints || [],
    ...(entry.state_struct && tool.state == null ? { state: entry.state_struct } : {}),
  };
}

/**
 * Verdict comparator for shadow probes — normalizes string|{verdict} and compares the label.
 * `abstain` is incomparable (not a disagreement): the fail-open fallback is "I cannot
 * verify", not a Claude second opinion, so recording agreed=false would self-halt the role.
 */
export function conformanceAgree(s, c) {
  const norm = (v) => (v && typeof v === "object" ? v.verdict : v);
  const a = norm(s);
  const b = norm(c);
  if (a === "abstain" || b === "abstain") return null;
  return a === b;
}

/** Synthetic fail-open used when no real Claude path is wired. Marked so dispatch skips probes. */
async function abstainClaudeFn() {
  return { verdict: "abstain", source: "floor-pass-llm-unavailable" };
}
abstainClaudeFn.syntheticFailOpen = true;

/**
 * Check one tool-call's conformance. Deterministic floor first, then the LLM specialist via the
 * fail-open gate. Advisory + opt-in + NEVER throws.
 *
 * @param {object} args
 * @param {object} args.tool    { name, contract, params:[{name,type,required,enum?,max?}] }
 * @param {object} args.call    the proposed arguments
 * @param {string} [args.intent] the stated goal (enables the L5 intent check)
 * @param {object} [opts]
 * @param {boolean} [opts.enabled]   default: conformanceConsultEnabled()
 * @param {object}  [opts.paths]     { registry, state, events } for dispatchSpecialist
 * @param {string}  [opts.nowIso]
 * @param {string}  [opts.traceId]
 * @param {Function}[opts.httpFn]    injectable HTTP for the specialist call (tests)
 * @param {object}  [opts.classifier]
 * @param {object}  [opts.shadow]
 * @returns {Promise<{verdict: string|null, source: string, receipt?: object, floor?: object}>}
 */
export async function consultConformance({ tool, call, intent, state } = {}, opts = {}) {
  const { enabled = conformanceConsultEnabled(), paths, nowIso, traceId, httpFn, classifier, shadow } = opts;
  if (!enabled) return { verdict: null, source: "disabled" };

  const ts = nowIso || new Date().toISOString();
  const st = state ?? tool?.state;

  // 1) Deterministic floor — a PROVABLE violation never needs the LLM. Two rungs:
  //    1a schema (L1 type / L2 required / L3 enum-range), 1b computable contract (relational/arithmetic
  //    L4: ordering, sum-to-cap, additive bounds, cardinality, mutual-exclusion, ...). Either proving a
  //    violation short-circuits to `nonconformant`; both only ever PROVE, never assert conformance.
  let floor;
  try {
    const schema = schemaFloor(tool, call);
    const contract = contractFloor(tool, call, st);
    const violations = [...schema.violations, ...contract.violations];
    floor = { verdict: violations.length ? "nonconformant" : null, violations,
              schema: schema.violations, contract: contract.violations };
  } catch (err) {
    floor = { verdict: null, violations: [], error: String(err && err.message ? err.message : err) };
  }
  if (floor.verdict === "nonconformant") {
    const reason = floor.contract && floor.contract.length && !(floor.schema && floor.schema.length)
      ? "contract_violation" : "schema_violation";
    return {
      verdict: "nonconformant",
      source: "floor",
      floor,
      receipt: {
        schema: "roleos-specialist-receipt/v1", role: CONFORMANCE_ROLE, ts, source: "floor",
        decision: { route: "floor", reason, detail: floor.violations.join("; ") },
      },
    };
  }

  // 2) Floor passed -> consult the LLM specialist (residual semantic-contract + L5 intent).
  try {
    const { result, receipt } = await dispatchSpecialist({
      role: CONFORMANCE_ROLE,
      input: { tool, call, intent, state: st, evidence: evidenceFor(tool, intent, st), claim: claimFor(tool, call) },
      // SAFE fail-open: never "conformant" — an unverifiable semantic check escalates, not waves through.
      // syntheticFailOpen: dispatch must not shadow-probe this against a real specialist verdict.
      claudeFn: abstainClaudeFn,
      agreeFn: conformanceAgree,
      traceId: traceId || `conformance-${ts}`,
      nowIso: ts,
      ...(paths ? { paths } : {}),
      ...(httpFn ? { httpFn } : {}),
      ...(classifier ? { classifier } : {}),
      ...(shadow ? { shadow } : {}),
    });
    const verdict = result && typeof result === "object" && "verdict" in result ? result.verdict : result;
    return { verdict: verdict ?? "abstain", source: receipt.source, receipt, floor };
  } catch (err) {
    // Halt persist failed after the specialist already served — keep the verdict, surface the error.
    if (err && err.code === "STATE_PERSIST_ERROR" && err.result !== undefined) {
      const served = err.result;
      const verdict = served && typeof served === "object" && "verdict" in served ? served.verdict : served;
      return { verdict: verdict ?? "abstain", source: err.receipt?.source ?? "specialist", receipt: err.receipt, floor };
    }
    // A conformance consult must never break the caller — escalate (abstain), never wave through.
    return {
      verdict: "abstain", source: "consult-error", floor,
      receipt: {
        schema: "roleos-specialist-receipt/v1", role: CONFORMANCE_ROLE, ts, source: "consult-error",
        error: String(err && err.message ? err.message : err),
      },
    };
  }
}
