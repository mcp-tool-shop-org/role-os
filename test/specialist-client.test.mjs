import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { callSpecialist } from "../src/specialist/client.mjs";
import { validateBackendUrl, buildEndpointUrl } from "../src/specialist/url-policy.mjs";
import { validateRegistry, REGISTRY_SCHEMA } from "../src/specialist/registry.mjs";

// ── A canned httpFn factory: returns a fixed response regardless of input ──────────────────────

const httpReturning = (res) => async () => res;

describe("callSpecialist — happy path", () => {
  it("posts to /verify and returns the verdict on a 200 JSON response", async () => {
    let seenUrl = null;
    let seenOptions = null;
    const httpFn = async (url, opts) => {
      seenUrl = url;
      seenOptions = opts;
      return {
        ok: true,
        status: 200,
        json: {
          verdict: "supported",
          score: 0.92,
          adapter_id: "adapter-1",
          base_model: "Qwen/Qwen3-7B",
          duration_ms: 420,
        },
        error: null,
      };
    };
    const r = await callSpecialist({
      backendUrl: "http://localhost:8000",
      adapterId: "adapter-1",
      role: "Verifier",
      input: { claim: "x", evidence: "y" },
      traceId: "t1",
      httpFn,
    });
    assert.equal(r.ok, true);
    assert.equal(r.verdict, "supported");
    assert.equal(r.score, 0.92);
    assert.equal(r.adapter_id, "adapter-1");
    assert.equal(r.base_model, "Qwen/Qwen3-7B");
    assert.equal(r.duration_ms, 420);
    assert.equal(seenUrl, "http://localhost:8000/verify");
    assert.equal(seenOptions.method, "POST");
    assert.equal(seenOptions.headers["Content-Type"], "application/json");

    const body = JSON.parse(seenOptions.body);
    assert.equal(body.adapter_id, "adapter-1");
    assert.equal(body.role, "Verifier");
    assert.equal(body.trace_id, "t1");
    assert.deepEqual(body.input, { claim: "x", evidence: "y" });
  });

  it("strips trailing slashes and preserves base path prefixes", async () => {
    let seenUrl = null;
    const httpFn = async (url) => {
      seenUrl = url;
      return { ok: true, status: 200, json: { verdict: "ok", adapter_id: "a" }, error: null };
    };
    await callSpecialist({ backendUrl: "http://localhost:8000///", adapterId: "a", role: "R", input: {}, traceId: "t", httpFn });
    assert.equal(seenUrl, "http://localhost:8000/verify");

    await callSpecialist({ backendUrl: "http://127.0.0.1:8000/v1/", adapterId: "a", role: "R", input: {}, traceId: "t", httpFn });
    assert.equal(seenUrl, "http://127.0.0.1:8000/v1/verify");

    await callSpecialist({ backendUrl: "http://[::1]:8000", adapterId: "a", role: "R", input: {}, traceId: "t", httpFn });
    assert.equal(seenUrl, "http://[::1]:8000/verify");
  });
});

describe("callSpecialist — fail-open transport errors", () => {
  it("returns ok=false on timeout", async () => {
    const r = await callSpecialist({
      backendUrl: "http://127.0.0.1:8000", adapterId: "a", role: "R", input: {}, traceId: "t",
      httpFn: httpReturning({ ok: false, status: 0, json: null, error: "timeout" }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.error, "timeout");
  });

  it("returns ok=false on non-200 status", async () => {
    const r = await callSpecialist({
      backendUrl: "http://127.0.0.1:8000", adapterId: "a", role: "R", input: {}, traceId: "t",
      httpFn: httpReturning({ ok: false, status: 500, json: null, error: null }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.error, "http_500");
  });

  it("returns ok=false on malformed JSON", async () => {
    const r = await callSpecialist({
      backendUrl: "http://127.0.0.1:8000", adapterId: "a", role: "R", input: {}, traceId: "t",
      httpFn: httpReturning({ ok: true, status: 200, json: null, error: "Unexpected token" }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.error, "malformed_response");
  });

  it("returns ok=false when verdict field is missing", async () => {
    const r = await callSpecialist({
      backendUrl: "http://127.0.0.1:8000", adapterId: "a", role: "R", input: {}, traceId: "t",
      httpFn: httpReturning({ ok: true, status: 200, json: { adapter_id: "a" }, error: null }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.error, "missing_verdict");
  });

  it("returns ok=false on adapter_id echo mismatch (safety check)", async () => {
    const r = await callSpecialist({
      backendUrl: "http://127.0.0.1:8000", adapterId: "expected-adapter", role: "R", input: {}, traceId: "t",
      httpFn: httpReturning({ ok: true, status: 200, json: { verdict: "ok", adapter_id: "DIFFERENT-adapter" }, error: null }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.error, "adapter_id_mismatch");
    assert.match(r.detail, /expected-adapter/);
    assert.match(r.detail, /DIFFERENT-adapter/);
  });
});

describe("callSpecialist — input validation & SSRF URL policy (4159dcf3)", () => {
  it("ok=false on missing backendUrl", async () => {
    const r = await callSpecialist({ backendUrl: "", adapterId: "a", role: "R", input: {}, traceId: "t" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "no_backend_url");
  });

  it("ok=false on missing adapterId", async () => {
    const r = await callSpecialist({ backendUrl: "http://127.0.0.1:8000", adapterId: "", role: "R", input: {}, traceId: "t" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "no_adapter_id");
  });

  it("blocks invalid schemes, userinfo, query/fragment, metadata IPs, and non-loopback hosts by default", async () => {
    const blocked = [
      "file:///etc/passwd",
      "ftp://localhost:21",
      "http://user:pass@localhost:8000",
      "http://localhost:8000?foo=bar",
      "http://localhost:8000#frag",
      "http://169.254.169.254/latest/meta-data",
      "https://evil.example.com",
      "not-a-url",
    ];
    for (const url of blocked) {
      assert.equal(validateBackendUrl(url).ok, false, `must reject ${url}`);
      const res = await callSpecialist({
        backendUrl: url,
        adapterId: "a",
        role: "R",
        input: {},
        traceId: "t",
        httpFn: async () => { throw new Error("httpFn must not be invoked for blocked URL"); },
      });
      assert.equal(res.ok, false);
      assert.equal(res.error, "invalid_backend_url");
    }

    // Registry validation also enforces the URL policy
    const badReg = validateRegistry({
      schema: REGISTRY_SCHEMA,
      specialists: [{
        role: "Verifier",
        backend_url: "http://169.254.169.254",
        fallback: "claude",
        workload_quota: 0.5,
        active_version: null,
        versions: [],
      }],
    });
    assert.equal(badReg.ok, false);
    assert.ok(badReg.errors.some((e) => e.includes("loopback")));
  });

  it("allows explicit remote hosts via allowedHosts or ROLEOS_SPECIALIST_ALLOWED_HOSTS", async () => {
    const ep = buildEndpointUrl("https://vllm.internal:8443/api", "verify", { allowedHosts: ["vllm.internal"] });
    assert.equal(ep.ok, true);
    assert.equal(ep.url, "https://vllm.internal:8443/api/verify");

    const prev = process.env.ROLEOS_SPECIALIST_ALLOWED_HOSTS;
    try {
      process.env.ROLEOS_SPECIALIST_ALLOWED_HOSTS = "gpu.example.local";
      const r = await callSpecialist({
        backendUrl: "https://gpu.example.local:9000",
        adapterId: "a",
        role: "R",
        input: {},
        traceId: "t",
        httpFn: httpReturning({ ok: true, status: 200, json: { verdict: "ok", adapter_id: "a" }, error: null }),
      });
      assert.equal(r.ok, true);
    } finally {
      if (prev === undefined) delete process.env.ROLEOS_SPECIALIST_ALLOWED_HOSTS;
      else process.env.ROLEOS_SPECIALIST_ALLOWED_HOSTS = prev;
    }
  });

  it("exercises defaultHttpFn end-to-end: 200 OK, HTTP 500, invalid JSON, timeout, redirects, Content-Length cap, and chunked streaming cap", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/ok/verify") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ verdict: "supported", score: 0.91, adapter_id: "a", base_model: "Qwen/Qwen3-7B" }));
        return;
      }
      if (req.url === "/badjson/verify") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end("{not-valid-json");
        return;
      }
      if (req.url === "/err500/verify") {
        res.statusCode = 500;
        res.end("boom");
        return;
      }
      if (req.url === "/slow/verify") {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.statusCode = 200;
            res.end(JSON.stringify({ verdict: "late", adapter_id: "a" }));
          }
        }, 300);
        return;
      }
      if (req.url === "/redir/verify") {
        res.statusCode = 302;
        res.setHeader("Location", "http://169.254.169.254/");
        res.end();
        return;
      }
      if (req.url === "/big/verify") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ verdict: "x".repeat(4096), adapter_id: "a" }));
        return;
      }
      if (req.url === "/chunked-big/verify") {
        // Chunked transfer encoding omits Content-Length so streaming byte counter must abort
        res.writeHead(200, { "Content-Type": "application/json", "Transfer-Encoding": "chunked" });
        res.write('{"adapter_id":"a","verdict":"');
        res.write("y".repeat(512));
        res.end('"}');
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const { port } = server.address();
    try {
      const ok = await callSpecialist({
        backendUrl: `http://127.0.0.1:${port}/ok`,
        adapterId: "a",
        role: "R",
        input: { q: 1 },
        traceId: "t-ok",
      });
      assert.equal(ok.ok, true);
      assert.equal(ok.verdict, "supported");
      assert.equal(ok.score, 0.91);

      const badJson = await callSpecialist({
        backendUrl: `http://127.0.0.1:${port}/badjson`,
        adapterId: "a",
        role: "R",
        input: {},
        traceId: "t-badjson",
      });
      assert.equal(badJson.ok, false);
      assert.equal(badJson.error, "malformed_response");

      const err500 = await callSpecialist({
        backendUrl: `http://127.0.0.1:${port}/err500`,
        adapterId: "a",
        role: "R",
        input: {},
        traceId: "t-500",
      });
      assert.equal(err500.ok, false);
      assert.equal(err500.error, "http_500");

      const timedOut = await callSpecialist({
        backendUrl: `http://127.0.0.1:${port}/slow`,
        adapterId: "a",
        role: "R",
        input: {},
        traceId: "t-slow",
        timeoutMs: 40,
      });
      assert.equal(timedOut.ok, false);
      assert.equal(timedOut.error, "timeout");

      const redir = await callSpecialist({
        backendUrl: `http://127.0.0.1:${port}/redir`,
        adapterId: "a",
        role: "R",
        input: {},
        traceId: "t",
      });
      assert.equal(redir.ok, false, "HTTP redirect must fail open");

      const big = await callSpecialist({
        backendUrl: `http://127.0.0.1:${port}/big`,
        adapterId: "a",
        role: "R",
        input: {},
        traceId: "t",
        maxResponseBytes: 256,
      });
      assert.equal(big.ok, false, "oversized Content-Length response must fail open");
      assert.equal(big.error, "response_too_large");

      const chunkedBig = await callSpecialist({
        backendUrl: `http://127.0.0.1:${port}/chunked-big`,
        adapterId: "a",
        role: "R",
        input: {},
        traceId: "t-chunked",
        maxResponseBytes: 128,
      });
      assert.equal(chunkedBig.ok, false, "oversized chunked stream must abort and fail open");
      assert.equal(chunkedBig.error, "response_too_large");
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });
});
