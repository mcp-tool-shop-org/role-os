// @ts-check
/**
 * Specialist HTTP client — POST to `<backend_url>/verify` per the Specialist HTTP contract in
 * `starter-pack/policy/specialist-tier.md`.
 *
 * Security hardening:
 *   - Enforces `url-policy.mjs` (http/https only, no userinfo/query/fragment, loopback by default
 *     unless explicitly opted in via `allowedHosts` or `ROLEOS_SPECIALIST_ALLOWED_HOSTS`).
 *   - Constructs `/verify` via `new URL()` preserving base path prefixes.
 *   - Disables automatic HTTP redirects (`redirect: "error"`).
 *   - Enforces bounded response body reads (`DEFAULT_MAX_RESPONSE_BYTES`, 1 MiB default).
 *   - Preserves fail-open behavior to Claude on validation or transport errors.
 */

import { buildEndpointUrl, DEFAULT_MAX_RESPONSE_BYTES } from "./url-policy.mjs";

/**
 * @typedef {object} SpecialistCallResult
 * @property {boolean} ok
 * @property {object}  [verdict]      role-specific opaque verdict from the backend
 * @property {number}  [score]        backend self-reported score in [0, 1] (INFORMATIONAL only)
 * @property {string}  [adapter_id]   echo of the adapter pin
 * @property {string}  [base_model]   echo of the base model
 * @property {number}  [duration_ms]  backend-reported duration
 * @property {string}  [error]        on !ok — fail-open reason
 * @property {string}  [detail]       on !ok — human-readable detail
 * @property {number}  [status]       HTTP status (when relevant)
 */

const DEFAULT_TIMEOUT_MS = 10_000;

async function readBoundedText(res, maxBytes) {
  const clHeader = res.headers && typeof res.headers.get === "function"
    ? res.headers.get("content-length")
    : null;
  if (clHeader !== null && clHeader !== undefined) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      if (res.body && typeof res.body.cancel === "function") {
        try { await res.body.cancel(); } catch (err) { void err; }
      }
      return { ok: false, error: `response_too_large (content-length ${declared} > ${maxBytes})` };
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (err) { void err; }
          return { ok: false, error: `response_too_large (${total} > ${maxBytes} bytes)` };
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch (err) { void err; }
    }
    const text = Buffer.concat(chunks, total).toString("utf8");
    return { ok: true, text };
  }

  if (typeof res.arrayBuffer === "function") {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      return { ok: false, error: `response_too_large (${ab.byteLength} > ${maxBytes} bytes)` };
    }
    return { ok: true, text: Buffer.from(ab).toString("utf8") };
  }

  const text = typeof res.text === "function" ? await res.text() : "";
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return { ok: false, error: `response_too_large (> ${maxBytes} bytes)` };
  }
  return { ok: true, text };
}

/**
 * Default httpFn: a thin wrapper over global fetch that returns the same shape as the
 * injectable contract — { ok, status, json|null, error|null }.
 * Blocks HTTP redirects (`redirect: "error"`) and bounds response body size.
 */
async function defaultHttpFn(url, { method, headers, body, timeoutMs, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES }) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body,
      redirect: "error",
      signal: ac.signal,
    });
    const bodyRes = await readBoundedText(res, maxResponseBytes);
    if (!bodyRes.ok) {
      return { ok: false, status: res.status || 0, json: null, error: bodyRes.error };
    }
    let json = null;
    let parseError = null;
    try { json = JSON.parse(bodyRes.text); }
    catch (err) { parseError = err.message; }
    return { ok: res.ok, status: res.status, json, error: parseError };
  } catch (err) {
    if (err && err.name === "AbortError") return { ok: false, status: 0, json: null, error: "timeout" };
    return { ok: false, status: 0, json: null, error: err && err.message ? err.message : String(err) };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Call the specialist backend. Always returns a result object; never throws on transport
 * or URL-policy failure. A failed call returns `{ ok: false, error, detail }` and the
 * dispatcher fails open to Claude — that's the contract.
 *
 * @param {object} params
 * @param {string} params.backendUrl
 * @param {string} params.adapterId
 * @param {string} params.role
 * @param {*}      params.input
 * @param {string} params.traceId
 * @param {number} [params.timeoutMs=10000]
 * @param {string[]} [params.allowedHosts]
 * @param {number} [params.maxResponseBytes]
 * @param {Function} [params.httpFn]  injectable for tests: (url, opts) => Promise<{ok,status,json,error}>
 * @returns {Promise<SpecialistCallResult>}
 */
export async function callSpecialist({
  backendUrl,
  adapterId,
  role,
  input,
  traceId,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  allowedHosts,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  httpFn = defaultHttpFn,
}) {
  if (typeof backendUrl !== "string" || !backendUrl) {
    return { ok: false, error: "no_backend_url", detail: "backendUrl is required" };
  }
  if (typeof adapterId !== "string" || !adapterId) {
    return { ok: false, error: "no_adapter_id", detail: "adapterId is required" };
  }

  const endpoint = buildEndpointUrl(backendUrl, "verify", { allowedHosts });
  if (!endpoint.ok) {
    return {
      ok: false,
      error: "invalid_backend_url",
      detail: endpoint.error,
    };
  }
  const url = endpoint.url;

  const body = JSON.stringify({ adapter_id: adapterId, role, input, trace_id: traceId });
  const t0 = Date.now();
  const res = await httpFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    timeoutMs,
    maxResponseBytes,
  });
  const wireMs = Date.now() - t0;

  if (!res.ok) {
    if (typeof res.error === "string" && res.error.startsWith("response_too_large")) {
      return {
        ok: false,
        error: "response_too_large",
        detail: `specialist backend at ${url} exceeded response size limit (${res.error})`,
        status: res.status || 0,
      };
    }
    const error = res.status > 0 ? `http_${res.status}` : (res.error || "transport_error");
    return {
      ok: false,
      error,
      detail: `specialist backend at ${url} returned status=${res.status || 0}${res.error ? ` (${res.error})` : ""}`,
      status: res.status || 0,
    };
  }
  if (!res.json || typeof res.json !== "object") {
    return { ok: false, error: "malformed_response", detail: "backend response was not a JSON object", status: res.status };
  }
  const { verdict, score, adapter_id: echoedAdapterId, base_model, duration_ms } = res.json;
  if (verdict === undefined) {
    return { ok: false, error: "missing_verdict", detail: "backend response had no `verdict` field", status: res.status };
  }
  if (typeof echoedAdapterId !== "string" || echoedAdapterId !== adapterId) {
    return {
      ok: false,
      error: "adapter_id_mismatch",
      detail: `pinned adapter_id="${adapterId}", backend echoed "${echoedAdapterId}"`,
      status: res.status,
    };
  }
  return {
    ok: true,
    verdict,
    score: typeof score === "number" ? score : undefined,
    adapter_id: echoedAdapterId,
    base_model: typeof base_model === "string" ? base_model : undefined,
    duration_ms: typeof duration_ms === "number" ? duration_ms : wireMs,
  };
}
