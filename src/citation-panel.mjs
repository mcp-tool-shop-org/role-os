/**
 * Local-panel seat — a SECOND, family-different verifier seat for the citation gate, layered on
 * prism. Where prism RETRIEVES (the deterministic existence floor + the source title/abstract) and
 * runs its own groundedness lens, this seat re-judges each citation prism vouched for with an
 * independent grounded-entailment PANEL running entirely on local models (Qwen + Mistral via
 * llama-swap, the `offload` CLI). It is decorrelated from the Claude generator by construction
 * (no Anthropic model in the panel) and from prism's single groundedness model (3 seats, ≥2
 * families, conservative majority).
 *
 * Why it can only TIGHTEN: the panel's measured property (tensor-engine-knowledge wave-5 #156) is
 * ZERO false-confirms — a 3-seat conservative-majority panel never stamps a false claim
 * "supported". So a panel DISAGREEMENT on a citation prism marked `supported` is a real
 * false-confirm signal: we downgrade that citation's gate accept -> escalate (a human checkpoint
 * with a contrastive message). The panel NEVER turns a non-accept into an accept, and the
 * deterministic existence floor (`fabricated` -> blocking) always dominates. EXTERNAL_VERIFIER
 * (workflow-standard #6), now runnable locally for free.
 *
 * Read-only (shells the read-only `offload verify`); no compensator. Mirrors the inject-`exec`,
 * closed-gate-on-unreachable discipline of verify-citations.mjs. See
 * design/citation-verification-runner.md (Local-panel seat).
 */

import { execFile, execFileSync } from "node:child_process";

/** The offload command, overridable for non-default rigs. */
export const DEFAULT_OFFLOAD_PYTHON = process.env.OFFLOAD_PYTHON || "python";
/** Offload verify script. Unset env is "panel not configured" — never a studio drive path. */
export const DEFAULT_OFFLOAD_SCRIPT = process.env.OFFLOAD_SCRIPT || "";

/**
 * Build the evidence string the panel judges the claim against: prism's retrieved source title +
 * its FULL retrieved abstract (prism v1.0+ surfaces `source_abstract`), falling back to the single
 * supporting span on older prism builds. Judging against the whole abstract — not one sentence —
 * stops the panel from escalating a faithful claim that the abstract entails but prism's single
 * span does not (the wave-6 e2e Kambhampati false-escalation). A strict panel that STILL cannot
 * entail the claim from the full abstract is exactly the false-confirm worth catching.
 * @returns {string} evidence, or "" when prism surfaced nothing to judge against.
 */
export function buildEvidence({ source_title, source_abstract, span } = {}) {
  const title = (source_title || "").trim();
  const body = (source_abstract || "").trim() || (span || "").trim();
  if (!title && !body) return "";
  return [title ? `Title: ${title}` : "", body].filter(Boolean).join("\n\n");
}

/** Default exec — execFileSync, capturing stdout even on a non-zero exit, no shell (args verbatim). */
function defaultOffloadExec(cmd, args, { timeout, cwd, env }) {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd,
      timeout,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    if (err.code === "ENOENT") throw err; // missing python/script -> caller escalates
    return {
      status: err.status ?? 1,
      stdout: (err.stdout || "").toString(),
      stderr: (err.stderr || "").toString(),
    };
  }
}

/** Async non-blocking default exec using `execFile`, capturing stdout even on non-zero exit. */
function defaultOffloadExecAsync(cmd, args, { timeout, cwd, env }) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      cwd,
      timeout,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === "ENOENT") return reject(err);
        return resolve({
          status: typeof err.code === "number" ? err.code : (err.status ?? 1),
          stdout: (stdout || "").toString(),
          stderr: (stderr || "").toString(),
        });
      }
      resolve({
        status: 0,
        stdout: (stdout || "").toString(),
        stderr: (stderr || "").toString(),
      });
    });
  });
}

function tryParseJson(text) {
  const s = (text || "").trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    const a = s.indexOf("{");
    const b = s.lastIndexOf("}");
    if (a !== -1 && b > a) {
      try {
        return JSON.parse(s.slice(a, b + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * @typedef {object} PanelCitation
 * @property {string|null} id
 * @property {string|null} identifier
 * @property {string} claim
 * @property {string} evidence
 */

/**
 * @typedef {object} PanelResult
 * @property {boolean} requested      always true when this ran
 * @property {boolean} reachable      false iff offload/llama-swap could not be reached at all
 * @property {string[]} seats         the actual model tags the panel used (PIN_PER_STEP)
 * @property {number} checked         citations the panel actually adjudicated
 * @property {object[]} perCitation   { id, identifier, panel_verdict, seats }
 * @property {object[]} disagreements { id, identifier, prism, panel } where prism=supported, panel≠supported
 * @property {string} [detail]
 */

/**
 * Run the offload entailment panel over the citations prism marked `supported` (the only ones whose
 * acceptance the panel can challenge). Each call is `offload verify --panel --json`; the actual seat
 * models come back in the panel JSON and are recorded for the receipt (PIN_PER_STEP).
 *
 * @param {PanelCitation[]} supported  citations prism vouched for, with evidence already built
 * @param {object} [options]
 * @param {Function} [options.exec]    injectable (cmd,args,{timeout,cwd,env}) -> {status,stdout,stderr}
 * @param {string} [options.python]    default DEFAULT_OFFLOAD_PYTHON
 * @param {string} [options.script]    default DEFAULT_OFFLOAD_SCRIPT
 * @param {string} [options.base]      LLAMASWAP_BASE passed to the child (default offload's own)
 * @param {string} [options.seats]     OFFLOAD_PANEL_SEATS for the child — CSV of model tags (PIN_PER_STEP).
 *                                      Lets the panel run on Ollama's /v1 (base http://localhost:11434,
 *                                      seats e.g. "mistral-small:24b,granite4.1:30b,gemma4:31b").
 * @param {number} [options.timeout]   per-call ms (default 300000 — first call may swap 3 models)
 * @param {string} [options.cwd]
 * @returns {PanelResult}
 */
export function runOffloadPanel(supported, options = {}) {
  const exec = options.exec || defaultOffloadExec;
  const python = options.python || DEFAULT_OFFLOAD_PYTHON;
  let script = options.script ?? DEFAULT_OFFLOAD_SCRIPT;
  const base = options.base ?? (process.env.LLAMASWAP_BASE || "");
  const seats = options.seats ?? (process.env.OFFLOAD_PANEL_SEATS || "");
  const timeout = options.timeout ?? 300_000;
  const cwd = options.cwd ?? process.cwd();

  if (!script) {
    if (exec === defaultOffloadExec) {
      return {
        requested: true,
        reachable: false,
        unreachable: true,
        seats: [],
        checked: 0,
        perCitation: [],
        disagreements: [],
        detail: "panel not configured: set OFFLOAD_SCRIPT to the offload verify script path",
      };
    }
    // Injectable tests omit script; a relative placeholder keeps exec wired
    // without shipping a studio-local drive path.
    script = "offload.py";
  }

  const env = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    ...(base ? { LLAMASWAP_BASE: base } : {}),
    // The panel seat models (PIN_PER_STEP). Forwarded to offload's OFFLOAD_PANEL_SEATS so the second
    // seat can run on Ollama's OpenAI-compat endpoint (base http://localhost:11434, seats e.g.
    // "mistral-small:24b,granite4.1:30b,gemma4:31b") when the default llama-swap server is not up.
    ...(seats ? { OFFLOAD_PANEL_SEATS: seats } : {}),
  };

  const perCitation = [];
  const disagreements = [];
  const seatModels = new Set();
  let reachable = false;
  let anyError = false;
  let detail = "";

  for (const c of supported) {
    if (!c.evidence) {
      // prism marked it supported but surfaced no span/title to re-judge — note, do not downgrade
      // (absence of evidence is not a contradiction); surfaced in the report.
      perCitation.push({ id: c.id, identifier: c.identifier, panel_verdict: "no_evidence", seats: [] });
      continue;
    }
    const args = [
      script, "verify", "--panel", "--json",
      "--claim", c.claim,
      "--evidence", c.evidence,
    ];
    let res;
    try {
      res = exec(python, args, { timeout, cwd, env });
    } catch (err) {
      // ENOENT (no python / no script) or spawn failure -> the panel is unreachable as a whole.
      detail = `offload not runnable: ${err.code || err.message}`;
      anyError = true;
      perCitation.push({ id: c.id, identifier: c.identifier, panel_verdict: "error", seats: [] });
      if (err.code === "ENOENT") break; // no point retrying the rest with a missing binary
      continue;
    }
    const parsed = tryParseJson((res.stdout || "").toString());
    if (!parsed || typeof parsed.verdict !== "string") {
      anyError = true;
      detail = detail || `offload produced no parseable panel JSON (exit ${res.status}): ${(res.stderr || res.stdout || "").toString().slice(0, 200)}`;
      perCitation.push({ id: c.id, identifier: c.identifier, panel_verdict: "error", seats: [] });
      continue;
    }
    reachable = true;
    const seats = Array.isArray(parsed.seats) ? parsed.seats.map((s) => s.model).filter(Boolean) : [];
    seats.forEach((m) => seatModels.add(m));
    const verdict = String(parsed.verdict).toLowerCase();
    perCitation.push({ id: c.id, identifier: c.identifier, panel_verdict: verdict, seats });
    if (verdict !== "supported") {
      disagreements.push({ id: c.id, identifier: c.identifier, prism: "supported", panel: verdict });
    }
  }

  // `checked` = citations the panel actually ADJUDICATED (a real verdict came back). "error" and
  // "no_evidence" entries were never re-judged — counting them (or join-by-nullable-id tricks)
  // would overstate the second seat's coverage in the receipt.
  const checked = perCitation.filter((p) => p.panel_verdict !== "error" && p.panel_verdict !== "no_evidence").length;
  return {
    requested: true,
    reachable,
    seats: [...seatModels],
    checked,
    perCitation,
    disagreements,
    ...(detail ? { detail } : {}),
    // unreachable iff we never got a single parseable verdict AND something errored
    ...(anyError && !reachable ? { unreachable: true } : {}),
  };
}

/**
 * Async bounded-concurrency version of `runOffloadPanel` using non-blocking `execFile`.
 * Preserves exact `PanelResult` shape, deterministic citation ordering, `ENOENT` short-circuiting,
 * and `applyLocalPanel` monotone-tightening semantics.
 *
 * @param {PanelCitation[]} supported
 * @param {object} [options]
 * @param {Function} [options.exec]        injectable async/sync (cmd,args,{timeout,cwd,env}) -> {status,stdout,stderr}
 * @param {number}   [options.concurrency=2] max concurrent offload invocations (small default avoids VRAM thrash)
 * @param {string}   [options.python]
 * @param {string}   [options.script]
 * @param {string}   [options.base]
 * @param {string}   [options.seats]
 * @param {number}   [options.timeout]
 * @param {string}   [options.cwd]
 * @returns {Promise<PanelResult>}
 */
export async function runOffloadPanelAsync(supported, options = {}) {
  const exec = options.exec || defaultOffloadExecAsync;
  const python = options.python || DEFAULT_OFFLOAD_PYTHON;
  let script = options.script ?? DEFAULT_OFFLOAD_SCRIPT;
  const base = options.base ?? (process.env.LLAMASWAP_BASE || "");
  const seatsOpt = options.seats ?? (process.env.OFFLOAD_PANEL_SEATS || "");
  const timeout = options.timeout ?? 300_000;
  const cwd = options.cwd ?? process.cwd();
  const limit = Math.max(1, Number.isInteger(options.concurrency) && options.concurrency > 0 ? options.concurrency : 2);

  if (!script) {
    if (exec === defaultOffloadExecAsync) {
      return {
        requested: true,
        reachable: false,
        unreachable: true,
        seats: [],
        checked: 0,
        perCitation: [],
        disagreements: [],
        detail: "panel not configured: set OFFLOAD_SCRIPT to the offload verify script path",
      };
    }
    script = "offload.py";
  }

  const env = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    ...(base ? { LLAMASWAP_BASE: base } : {}),
    ...(seatsOpt ? { OFFLOAD_PANEL_SEATS: seatsOpt } : {}),
  };

  const results = new Array(supported.length);
  let nextIdx = 0;
  let abortedOnEnoent = false;

  async function worker() {
    while (!abortedOnEnoent && nextIdx < supported.length) {
      const idx = nextIdx++;
      const c = supported[idx];
      if (!c.evidence) {
        results[idx] = {
          entry: { id: c.id, identifier: c.identifier, panel_verdict: "no_evidence", seats: [] },
          reachable: false,
          error: false,
          detail: "",
          disagreement: null,
        };
        continue;
      }
      const args = [
        script, "verify", "--panel", "--json",
        "--claim", c.claim,
        "--evidence", c.evidence,
      ];
      let res;
      try {
        res = await exec(python, args, { timeout, cwd, env });
      } catch (err) {
        if (err && err.code === "ENOENT") abortedOnEnoent = true;
        results[idx] = {
          entry: { id: c.id, identifier: c.identifier, panel_verdict: "error", seats: [] },
          reachable: false,
          error: true,
          detail: `offload not runnable: ${err.code || err.message}`,
          disagreement: null,
        };
        if (abortedOnEnoent) break;
        continue;
      }
      const parsed = tryParseJson((res.stdout || "").toString());
      if (!parsed || typeof parsed.verdict !== "string") {
        results[idx] = {
          entry: { id: c.id, identifier: c.identifier, panel_verdict: "error", seats: [] },
          reachable: false,
          error: true,
          detail: `offload produced no parseable panel JSON (exit ${res.status}): ${(res.stderr || res.stdout || "").toString().slice(0, 200)}`,
          disagreement: null,
        };
        continue;
      }
      const parsedSeats = Array.isArray(parsed.seats) ? parsed.seats.map((s) => s.model).filter(Boolean) : [];
      const verdict = String(parsed.verdict).toLowerCase();
      results[idx] = {
        entry: { id: c.id, identifier: c.identifier, panel_verdict: verdict, seats: parsedSeats },
        reachable: true,
        error: false,
        detail: "",
        disagreement: verdict !== "supported"
          ? { id: c.id, identifier: c.identifier, prism: "supported", panel: verdict }
          : null,
      };
    }
  }

  const workerCount = Math.min(limit, supported.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const perCitation = [];
  const disagreements = [];
  const seatModels = new Set();
  let reachable = false;
  let anyError = false;
  let detail = "";

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (!r) continue; // skipped after ENOENT short-circuit
    perCitation.push(r.entry);
    for (const m of r.entry.seats) seatModels.add(m);
    if (r.reachable) reachable = true;
    if (r.error) anyError = true;
    if (r.detail && !detail) detail = r.detail;
    if (r.disagreement) disagreements.push(r.disagreement);
  }

  const checked = perCitation.filter((p) => p.panel_verdict !== "error" && p.panel_verdict !== "no_evidence").length;
  return {
    requested: true,
    reachable,
    seats: [...seatModels],
    checked,
    perCitation,
    disagreements,
    ...(detail ? { detail } : {}),
    ...(anyError && !reachable ? { unreachable: true } : {}),
  };
}

/**
 * Contrastive escalation message (workflow-standard #5 / Buçinca 2024): name what the dispatch
 * assumed, then what the independent panel found — so the human reviews the disagreement, not a
 * bare "uncertain".
 */
function contrastiveDetail(disagreements) {
  const lead = disagreements
    .slice(0, 3)
    .map((d) => `${d.identifier || d.id}: prism read the source as SUPPORTING the claim; the local Qwen+Mistral panel found "${d.panel}" on prism's own span`)
    .join("; ");
  const more = disagreements.length > 3 ? ` (+${disagreements.length - 3} more)` : "";
  return `local entailment panel disagrees with prism on ${disagreements.length} citation(s) — review before accepting. ${lead}${more}`;
}

/**
 * Apply the panel to a gate result — MONOTONE-TIGHTENING. Only ever downgrades accept -> escalate;
 * never loosens, never overrides the existence floor (blocking).
 *
 *   - gate passing + panel DISAGREES on ≥1 supported citation -> escalate (local_panel_disagreement)
 *   - gate passing + panel UNREACHABLE (and it was requested) -> escalate (local_panel_unreachable)
 *     ("an unreachable gate is a closed gate" — same invariant prism uses)
 *   - gate passing + panel ERRORED on ≥1 citation it was asked to re-check -> escalate
 *     (local_panel_incomplete — per-citation errors are per-citation unreachability; a citation
 *     the second seat never adjudicated cannot be stamped fully verified)
 *   - gate already blocking/advisory                          -> unchanged (panel adds notes only)
 *
 * @param {object} gate    GateResult from gateCitations / runCitationGate
 * @param {PanelResult} panel
 * @returns {object} gate (possibly downgraded), with `local_panel` attached
 */
export function applyLocalPanel(gate, panel) {
  const annotated = { ...gate, local_panel: panel };
  if (gate.blocking || !gate.pass) return annotated; // floor + non-pass dominate; panel only annotates

  if (panel.unreachable) {
    return {
      ...annotated,
      verdict: "escalate",
      pass: false,
      advisory: true,
      reason: "local_panel_unreachable",
      detail: panel.detail || "the local verifier panel could not be reached (offload/llama-swap down)",
    };
  }
  if (panel.disagreements.length > 0) {
    return {
      ...annotated,
      verdict: "escalate",
      pass: false,
      advisory: true,
      reason: "local_panel_disagreement",
      detail: contrastiveDetail(panel.disagreements),
    };
  }
  // A flaky session that adjudicates 1 of 10 citations must not let the other 9 pass as
  // "fully verified": every per-citation error closes the gate for the whole accept.
  // ("no_evidence" entries stay notes — prism surfaced nothing to re-judge, and absence of
  // evidence is not a contradiction; they are visible in perCitation and excluded from `checked`.)
  const unadjudicated = (panel.perCitation || []).filter((p) => p.panel_verdict === "error");
  if (unadjudicated.length > 0) {
    const names = unadjudicated.slice(0, 5).map((p) => p.identifier || p.id || "(unidentified)").join(", ");
    return {
      ...annotated,
      verdict: "escalate",
      pass: false,
      advisory: true,
      reason: "local_panel_incomplete",
      detail:
        `the local panel errored on ${unadjudicated.length} citation(s) it was asked to re-check (${names}) — ` +
        `these were never adjudicated by the second seat, so the accept cannot stand` +
        (panel.detail ? `; ${panel.detail}` : ""),
    };
  }
  return annotated; // panel agrees (or had nothing to challenge) -> pass stands
}
