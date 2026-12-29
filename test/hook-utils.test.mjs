import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SESSION_STATE_FILE,
  INTEGRITY_ALG,
  defaultSessionState,
  atomicWriteFileSync,
  warnOnce,
  readHookStdin,
  resolveStateSecret,
  computeSessionStateMac,
  signSessionState,
  verifySessionStateIntegrity,
  readVerifiedSessionState,
  writeVerifiedSessionState,
} from "../src/hook-utils.mjs";
import { syncActiveRole, readSessionState, getSessionState } from "../src/hooks.mjs";

const TMP_DIRS = [];
function makeTmpDir(prefix = "roleos-hook-utils-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

after(() => {
  for (const dir of TMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

describe("hook-utils: atomicWriteFileSync & warnOnce", () => {
  it("writes atomically, overwrites cleanly, and cleans up temp file when target is a directory", () => {
    const dir = makeTmpDir();
    const target = join(dir, "sub", "file.json");
    atomicWriteFileSync(target, '{"a":1}\n');
    assert.equal(readFileSync(target, "utf-8"), '{"a":1}\n');
    atomicWriteFileSync(target, '{"a":2}\n');
    assert.equal(readFileSync(target, "utf-8"), '{"a":2}\n');

    // Target path is an existing directory -> renameSync & unlinkSync both fail, temp file cleaned up
    const dirTarget = join(dir, "occupied-dir");
    mkdirSync(dirTarget, { recursive: true });
    assert.throws(() => atomicWriteFileSync(dirTarget, "data"));
    const leftovers = readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  });

  it("warnOnce writes marker once, throttles repeat calls, and still emits stderr if marker write fails", () => {
    const dir = makeTmpDir();
    const written = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      written.push(String(chunk));
      return true;
    };
    try {
      warnOnce(dir, "unit-key", "first warning");
      warnOnce(dir, "unit-key", "duplicate warning");
      assert.equal(written.length, 1);
      assert.match(written[0], /first warning/);
      assert.ok(existsSync(join(dir, ".claude", "hooks", ".unit-key.warned")));

      // Force marker write failure by passing a regular file as cwd
      const fileAsCwd = join(dir, "not-a-dir");
      writeFileSync(fileAsCwd, "x", "utf-8");
      warnOnce(fileAsCwd, "fail-key", "fallback stderr");
      assert.equal(written.length, 2);
      assert.match(written[1], /warn-marker write failed/);
    } finally {
      process.stderr.write = origWrite;
    }
  });
});

describe("hook-utils: readHookStdin & resolveStateSecret", () => {
  it("parses empty, valid object, non-object, and malformed stdin strings", () => {
    assert.deepEqual(readHookStdin(""), { ok: true, input: {} });
    assert.deepEqual(readHookStdin("   \n\t "), { ok: true, input: {} });
    assert.deepEqual(readHookStdin('{"tool_name":"Bash"}'), { ok: true, input: { tool_name: "Bash" } });

    const arr = readHookStdin("[1,2]");
    assert.equal(arr.ok, false);
    assert.match(arr.error, /JSON object/);

    const prim = readHookStdin('"hello"');
    assert.equal(prim.ok, false);

    const bad = readHookStdin("{not-json");
    assert.equal(bad.ok, false);
  });

  it("honors ROLEOS_STATE_SECRET and ROLEOS_STATE_KEY_DIR key-file persistence", () => {
    const prevSecret = process.env.ROLEOS_STATE_SECRET;
    const prevKeyDir = process.env.ROLEOS_STATE_KEY_DIR;
    const keyDir = makeTmpDir("roleos-keydir-");
    try {
      process.env.ROLEOS_STATE_SECRET = "explicit-test-secret-0123456789abcdef";
      assert.equal(resolveStateSecret(), "explicit-test-secret-0123456789abcdef");

      delete process.env.ROLEOS_STATE_SECRET;
      process.env.ROLEOS_STATE_KEY_DIR = keyDir;
      const generated = resolveStateSecret();
      assert.equal(generated.length, 64);
      assert.ok(existsSync(join(keyDir, "state-key")));
      // Second call reads the persisted key verbatim
      assert.equal(resolveStateSecret(), generated);
    } finally {
      if (prevSecret === undefined) delete process.env.ROLEOS_STATE_SECRET;
      else process.env.ROLEOS_STATE_SECRET = prevSecret;
      if (prevKeyDir === undefined) delete process.env.ROLEOS_STATE_KEY_DIR;
      else process.env.ROLEOS_STATE_KEY_DIR = prevKeyDir;
    }
  });

  it("d2e85e65: rejects symlinked key files, uses unpredictable ephemeral fallback instead of hardcoded secret, and restricts key perms on POSIX", async () => {
    const { chmodSync, statSync, symlinkSync } = await import("node:fs");
    const prevSecret = process.env.ROLEOS_STATE_SECRET;
    const prevKeyDir = process.env.ROLEOS_STATE_KEY_DIR;
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const keyDir = makeTmpDir("roleos-sec-keydir-");
    const targetFile = join(keyDir, "external-secret");
    writeFileSync(targetFile, "a".repeat(64) + "\n", "utf-8");

    try {
      delete process.env.ROLEOS_STATE_SECRET;
      process.env.ROLEOS_STATE_KEY_DIR = keyDir;

      // Replace state-key with a symlink (when supported) and confirm it is never trusted
      const keyPath = join(keyDir, "state-key");
      let symlinkCreated = false;
      try {
        symlinkSync(targetFile, keyPath, "file");
        symlinkCreated = true;
      } catch (err) {
        if (!(err && (err.code === "EPERM" || err.code === "EACCES"))) throw err;
      }
      if (symlinkCreated) {
        const resolved = resolveStateSecret();
        assert.notEqual(resolved, "a".repeat(64));
        assert.notEqual(resolved, "roleos-fallback-state-key-readonly-env");
        assert.equal(resolved.length, 64);
        rmSync(keyPath, { force: true });
      }

      // Fresh key file creation persists a 64-hex CSPRNG key with 0600 perms on POSIX
      const freshKeyDir = makeTmpDir("roleos-fresh-keydir-");
      process.env.ROLEOS_STATE_KEY_DIR = freshKeyDir;
      const fresh = resolveStateSecret();
      assert.match(fresh, /^[0-9a-f]{64}$/);
      assert.notEqual(fresh, "roleos-fallback-state-key-readonly-env");
      if (typeof process.getuid === "function") {
        assert.equal(statSync(join(freshKeyDir, "state-key")).mode & 0o077, 0);
        // Existing overly-permissive owned key file is tightened to 0600
        chmodSync(join(freshKeyDir, "state-key"), 0o644);
        assert.equal(resolveStateSecret(), fresh);
        assert.equal(statSync(join(freshKeyDir, "state-key")).mode & 0o077, 0);
      }

      // Directory occupying keyPath forces skipping candidate; result is never hardcoded literal
      const fileAsKeyDir = makeTmpDir("roleos-blocked-keydir-");
      mkdirSync(join(fileAsKeyDir, "state-key"), { recursive: true });
      process.env.ROLEOS_STATE_KEY_DIR = fileAsKeyDir;
      const nonHardcoded = resolveStateSecret();
      assert.match(nonHardcoded, /^[0-9a-f]{64}$/);
      assert.notEqual(nonHardcoded, "roleos-fallback-state-key-readonly-env");
    } finally {
      if (prevSecret === undefined) delete process.env.ROLEOS_STATE_SECRET;
      else process.env.ROLEOS_STATE_SECRET = prevSecret;
      if (prevKeyDir === undefined) delete process.env.ROLEOS_STATE_KEY_DIR;
      else process.env.ROLEOS_STATE_KEY_DIR = prevKeyDir;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  });
});

describe("hook-utils: signed session state verification & corruption modes", () => {
  it("canonicalizes nested objects/arrays and rejects invalid shapes, missing/bad signatures, and tampering", () => {
    const dir = makeTmpDir();
    const s1 = { ...defaultSessionState(), activeRole: "Judge", toolsUsed: ["Read", "Grep"], meta: { b: 2, a: 1, skip: undefined } };
    const s2 = { meta: { a: 1, b: 2 }, toolsUsed: ["Read", "Grep"], activeRole: "Judge", ...defaultSessionState(), activeRole2: undefined };
    delete s2.activeRole2;
    assert.equal(computeSessionStateMac(dir, s1), computeSessionStateMac(dir, { ...s1, meta: { a: 1, b: 2 } }));

    const signed = signSessionState(dir, s1);
    assert.equal(signed._integrity.alg, INTEGRITY_ALG);
    assert.equal(verifySessionStateIntegrity(dir, signed).ok, true);

    assert.equal(verifySessionStateIntegrity(dir, null).reason, "invalid_shape");
    assert.equal(verifySessionStateIntegrity(dir, []).reason, "invalid_shape");
    assert.equal(verifySessionStateIntegrity(dir, { activeRole: "Judge" }).reason, "missing_integrity");
    assert.equal(
      verifySessionStateIntegrity(dir, { activeRole: "Judge", _integrity: { alg: "md5", mac: "a".repeat(64) } }).reason,
      "missing_integrity",
    );
    assert.equal(
      verifySessionStateIntegrity(dir, { activeRole: "Judge", _integrity: { alg: INTEGRITY_ALG, mac: "short" } }).reason,
      "missing_integrity",
    );

    const tampered = { ...signed, activeRole: null };
    assert.equal(verifySessionStateIntegrity(dir, tampered).reason, "integrity_mismatch");
  });

  it("readVerifiedSessionState handles ENOENT, valid, parse_error, invalid_shape, missing_integrity, and read_error", () => {
    const dir = makeTmpDir();
    const statePath = join(dir, SESSION_STATE_FILE);

    const missing = readVerifiedSessionState(dir);
    assert.equal(missing.exists, false);
    assert.equal(missing.corrupt, false);

    writeVerifiedSessionState(dir, { activeRole: "Test Engineer", toolsUsed: ["Read"] });
    const ok = readVerifiedSessionState(dir);
    assert.equal(ok.exists, true);
    assert.equal(ok.corrupt, false);
    assert.equal(ok.state.activeRole, "Test Engineer");

    writeFileSync(statePath, "{broken", "utf-8");
    assert.equal(readVerifiedSessionState(dir).reason, "parse_error");

    writeFileSync(statePath, '["not","an","object"]', "utf-8");
    assert.equal(readVerifiedSessionState(dir).reason, "invalid_shape");

    writeFileSync(statePath, JSON.stringify({ activeRole: "Judge" }), "utf-8");
    assert.equal(readVerifiedSessionState(dir).reason, "missing_integrity");

    // syncActiveRole refuses to overwrite corrupt state unless recover: true
    assert.equal(syncActiveRole("", { activeRole: "Judge" }), false);
    assert.equal(syncActiveRole(dir, { activeRole: "Judge" }), false);
    assert.equal(syncActiveRole(dir, { activeRole: "Judge", activePack: "core", runId: "run-1" }, { recover: true }), true);
    assert.equal(readSessionState(dir).corrupt, false);
    assert.equal(getSessionState(dir).activeRole, "Judge");

    // Directory in place of session-state.json triggers parse_error/read_error without throwing
    rmSync(statePath, { force: true });
    mkdirSync(statePath, { recursive: true });
    const dirErr = readVerifiedSessionState(dir);
    assert.equal(dirErr.corrupt, true);
    assert.equal(readSessionState(dir).corrupt, true);
  });
});
