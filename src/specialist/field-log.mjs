/**
 * field-log.mjs — append-only JSONL of the inputs a role actually sees in the field, so the
 * field-vs-exam drift check (S5) has a distribution to test against. Default path is the
 * sibling of the events ledger: `<.role-os>/specialist-field-log.jsonl`.
 *
 * Hides one secret family: how a field input is REPRESENTED for drift. Today that is a bounded
 * raw snapshot plus a full-input sha256. The representation-level two-sample test (Rabanser et
 * al. 2019, arXiv:1810.11953) embeds these lazily at ANALYSIS time, with the same embedder used
 * on the sealed exam items — so no embedder choice is pinned in the dispatch hot path (Parnas:
 * the volatile decision stays out of the receipt schema, and out of this module's interface).
 * Consumers call logDispatchInput / readFieldInputs / summarizeFieldInputs and never parse the
 * JSONL themselves.
 *
 * The drift VERDICT (fresh vs stale) is deliberately NOT computed here yet — summarizeFieldInputs
 * reports honest accumulation counts only. The verdict lands once enough field inputs exist and
 * the two-sample test is wired (S5 "later"); until then "monitored"/"stale" are absent by design,
 * not faked (honesty contract, record.mjs findings 16-17).
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

const READ_CHUNK_BYTES = 64 * 1024;
const SUMMARY_CACHE_MAX = 256;
/** @type {Map<string, { mtimeMs: number, size: number, value: object }>} */
const summaryCache = new Map();
/** @type {Set<string>} */
const knownLogDirs = new Set();
const KNOWN_DIRS_MAX = 256;

/** Field inputs needed before the two-sample drift test is meaningful (Rabanser 2019). */
export const DRIFT_MIN_SAMPLES = 100;

/** Cap on the stored raw snapshot; the sha256 is always over the FULL canonical input. */
export const FIELD_INPUT_MAX_CHARS = 4000;

/** Canonicalize any input to a stable string (objects via key-sorted JSON, so the sha is order-stable). */
function canonical(input) {
  if (typeof input === "string") return input;
  try { return stableStringify(input); } catch { return String(input); }
}

function stableStringify(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
  const keys = Object.keys(v).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(v[k])).join(",") + "}";
}

/** Reduce a verdict to a short categorical label (the BBSDh reducer's class). */
function verdictLabel(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v.slice(0, 64);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try { return JSON.stringify(v).slice(0, 64); } catch { return null; }
}

/**
 * Append one field observation. Best-effort by contract: the caller wraps this so a logging
 * failure never breaks a dispatch. The OUTPUT (verdict + score) is logged alongside the input so
 * the drift detector can reduce each dispatch through the specialist's own output (BBSD — the
 * empirically best reducer, Rabanser et al. 2019) without re-running the model. See
 * design/specialist-drift-detection.md.
 *
 * @param {string} path
 * @param {object} obs
 * @param {string} obs.role
 * @param {string} obs.ts        ISO-8601
 * @param {string} obs.traceId
 * @param {string} obs.route     gate decision: specialist | claude
 * @param {string} obs.source    realized source: specialist | claude
 * @param {*}      obs.input      the dispatch input (any shape)
 * @param {*}      [obs.verdict]  the realized result/verdict (reduced to a categorical label)
 * @param {number} [obs.score]    the specialist's self-reported confidence in [0,1] (specialist source only)
 */
function formatFieldRecord({ role, ts, traceId, route, source, input, verdict, score }) {
  const text = canonical(input);
  const truncated = text.length > FIELD_INPUT_MAX_CHARS;
  const label = verdictLabel(verdict);
  const record = {
    role,
    ts,
    trace_id: traceId,
    route,
    source,
    input_sha256: createHash("sha256").update(text).digest("hex"),
    input_len: text.length,
    input: truncated ? text.slice(0, FIELD_INPUT_MAX_CHARS) : text,
    ...(truncated ? { input_truncated: true } : {}),
    ...(label !== null ? { verdict: label } : {}),
    ...(typeof score === "number" ? { score } : {}),
  };
  return JSON.stringify(record) + "\n";
}

function rememberDir(dir) {
  if (knownLogDirs.size >= KNOWN_DIRS_MAX) knownLogDirs.clear();
  knownLogDirs.add(dir);
}

export function logDispatchInput(path, obs) {
  const line = formatFieldRecord(obs);
  const dir = dirname(path);
  if (!knownLogDirs.has(dir)) {
    mkdirSync(dir, { recursive: true });
    rememberDir(dir);
  }
  appendFileSync(path, line, "utf8");
}

/**
 * Async variant of `logDispatchInput` for non-blocking dispatch hot paths (545236fb).
 */
export async function logDispatchInputAsync(path, obs) {
  const line = formatFieldRecord(obs);
  const dir = dirname(path);
  if (!knownLogDirs.has(dir)) {
    await mkdir(dir, { recursive: true });
    rememberDir(dir);
  }
  await appendFile(path, line, "utf8");
}

/**
 * Stream-scan JSONL records in bounded chunks without reading the entire log
 * into one giant string or JSON-parsing unrelated roles (bc926cb6).
 *
 * @param {string} path
 * @param {string|undefined} roleFilter
 * @param {(rec: object) => void} onRecord
 */
function forEachFieldInput(path, roleFilter, onRecord) {
  if (!existsSync(path)) return;
  const roleNeedle = typeof roleFilter === "string" && roleFilter.length > 0
    ? JSON.stringify(roleFilter)
    : null;
  const fd = openSync(path, "r");
  const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  const decoder = new StringDecoder("utf8");
  let carry = "";
  const processLine = (rawLine) => {
    const s = rawLine.trim();
    if (!s) return;
    if (roleNeedle !== null && !s.includes(roleNeedle)) return;
    let rec;
    try { rec = JSON.parse(s); } catch { return; }
    if (!rec || typeof rec !== "object") return;
    if (roleFilter && rec.role !== roleFilter) return;
    onRecord(rec);
  };
  try {
    while (true) {
      const bytesRead = readSync(fd, buf, 0, READ_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      const chunk = carry + decoder.write(buf.subarray(0, bytesRead));
      let start = 0;
      let nl = chunk.indexOf("\n", start);
      while (nl !== -1) {
        processLine(chunk.slice(start, nl));
        start = nl + 1;
        nl = chunk.indexOf("\n", start);
      }
      carry = chunk.slice(start);
    }
    const tail = carry + decoder.end();
    if (tail) processLine(tail);
  } finally {
    closeSync(fd);
  }
}

/**
 * Read field-input observations, optionally filtered by role. File order (oldest first).
 * Non-parsing lines are skipped (operator-editable in a pinch), matching events.mjs.
 *
 * @param {string} path
 * @param {object} [filter]
 * @param {string} [filter.role]
 */
export function readFieldInputs(path, filter = {}) {
  if (!existsSync(path)) return [];
  const out = [];
  forEachFieldInput(path, filter.role, (rec) => {
    out.push(rec);
  });
  return out;
}

/**
 * Accumulation summary for the Record's divergence field — honest counts only, no drift verdict
 * (that lands with the two-sample test once `samples >= minSamples`). Status ladder:
 *   "unmonitored"  — no field inputs logged yet (matches the pre-S5 placeholder)
 *   "accumulating" — collecting toward the test threshold; `test_ready` flips at minSamples
 * The "monitored"/"stale" verdict states are intentionally future work, not emitted here.
 *
 * Streams the log in bounded chunks with role pre-filtering and mtime+size caching so
 * inspecting one role never retains all 4,000-char raw inputs in memory (bc926cb6).
 *
 * @param {string} path
 * @param {object} [opts]
 * @param {string} [opts.role]
 * @param {number} [opts.minSamples]  threshold the drift test needs; default DRIFT_MIN_SAMPLES
 */
export function summarizeFieldInputs(path, { role, minSamples = DRIFT_MIN_SAMPLES } = {}) {
  let st;
  try {
    st = statSync(path);
  } catch {
    return { status: "unmonitored", samples: 0, min_samples: minSamples, note: "no field inputs logged yet" };
  }
  const cacheKey = `${path}\0${role ?? ""}\0${minSamples}`;
  const cached = summaryCache.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return { ...cached.value };
  }

  let samples = 0;
  let specialistRouted = 0;
  let lastSeen;
  const distinct = new Set();
  forEachFieldInput(path, role, (rec) => {
    samples++;
    distinct.add(rec.input_sha256);
    if (rec.source === "specialist") specialistRouted++;
    lastSeen = rec.ts;
  });

  const value = samples === 0
    ? { status: "unmonitored", samples: 0, min_samples: minSamples, note: "no field inputs logged yet" }
    : (() => {
        const ready = samples >= minSamples;
        return {
          status: "accumulating",
          samples,
          distinct_inputs: distinct.size,
          specialist_routed: specialistRouted,
          min_samples: minSamples,
          test_ready: ready,
          last_seen: lastSeen,
          note: ready
            ? `${samples} field inputs (>= ${minSamples}) — ready for the field-vs-exam two-sample test`
            : `${samples}/${minSamples} field inputs toward the drift test`,
        };
      })();

  if (summaryCache.size >= SUMMARY_CACHE_MAX) summaryCache.clear();
  summaryCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, value });
  return { ...value };
}
