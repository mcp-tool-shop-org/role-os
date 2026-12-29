// @ts-check
/**
 * Specialist backend URL policy — SSRF defense for `.role-os/specialists.json`
 * and `src/specialist/client.mjs`.
 *
 * Enforces:
 *   - Strict `new URL()` parsing with `http:` or `https:` schemes only
 *   - No embedded userinfo (username / password), query strings, or fragments
 *   - Loopback-only hosts (`localhost`, `127.0.0.1`, `::1`) by default
 *   - Explicit remote host opt-in via `options.allowedHosts` or `ROLEOS_SPECIALIST_ALLOWED_HOSTS`
 *   - Safe endpoint URL construction via `new URL()` preserving base path prefixes
 */

export const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function normalizeHost(hostname) {
  let h = String(hostname || "").trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) {
    h = h.slice(1, -1);
  }
  return h;
}

/**
 * Determine whether a hostname is a local loopback host.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLoopbackHost(hostname) {
  const h = normalizeHost(hostname);
  return LOOPBACK_HOSTS.has(h);
}

/**
 * Collect explicitly allowed remote hostnames from options and/or environment.
 * @param {object} [options]
 * @param {string[]} [options.allowedHosts]
 * @returns {Set<string>}
 */
export function parseAllowedHosts(options = {}) {
  const allowed = new Set();
  if (Array.isArray(options?.allowedHosts)) {
    for (const host of options.allowedHosts) {
      const h = normalizeHost(host);
      if (h) allowed.add(h);
    }
  }
  const envVal = process.env.ROLEOS_SPECIALIST_ALLOWED_HOSTS;
  if (typeof envVal === "string" && envVal.trim()) {
    for (const part of envVal.split(",")) {
      const h = normalizeHost(part);
      if (h) allowed.add(h);
    }
  }
  return allowed;
}

/**
 * Validate a specialist `backend_url` against the local-only / allowlisted URL policy.
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {string[]} [options.allowedHosts]
 * @returns {{ ok: boolean, url?: string, parsed?: URL, error?: string }}
 */
export function validateBackendUrl(rawUrl, options = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, error: "backend_url must be a non-empty string" };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: `backend_url "${rawUrl}" is not a valid URL` };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `backend_url protocol "${parsed.protocol}" is not allowed (only http: and https: are permitted)`,
    };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "backend_url must not contain embedded credentials (userinfo)" };
  }
  if (parsed.search) {
    return { ok: false, error: "backend_url must not contain a query string" };
  }
  if (parsed.hash) {
    return { ok: false, error: "backend_url must not contain a URL fragment" };
  }

  const host = normalizeHost(parsed.hostname);
  if (!host) {
    return { ok: false, error: "backend_url must specify a hostname" };
  }

  if (!isLoopbackHost(host)) {
    const allowedHosts = parseAllowedHosts(options);
    if (!allowedHosts.has(host)) {
      return {
        ok: false,
        error:
          `backend_url host "${host}" is not loopback (localhost, 127.0.0.1, ::1); ` +
          `to allow a remote host explicitly, set ROLEOS_SPECIALIST_ALLOWED_HOSTS=${host}`,
      };
    }
  }

  // Normalize trailing slashes on pathname while preserving base path prefixes (e.g. /v1)
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const normalized = `${parsed.origin}${cleanPath}`;
  return { ok: true, url: normalized, parsed };
}

/**
 * Safely construct an endpoint URL (e.g. `/verify` or `/health`) on top of a validated backend URL.
 * @param {string} rawUrl
 * @param {string} endpoint - e.g. "verify" or "/verify"
 * @param {object} [options]
 * @returns {{ ok: boolean, url?: string, error?: string }}
 */
export function buildEndpointUrl(rawUrl, endpoint, options = {}) {
  const check = validateBackendUrl(rawUrl, options);
  if (!check.ok) return { ok: false, error: check.error };
  const cleanEndpoint = String(endpoint || "").replace(/^\/+/, "");
  const baseWithSlash = check.url.endsWith("/") ? check.url : `${check.url}/`;
  const resolved = new URL(cleanEndpoint, baseWithSlash);
  return { ok: true, url: resolved.toString() };
}
