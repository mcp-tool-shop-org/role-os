import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseCliArgs } from "../src/cli-args.mjs";
import { atomicWriteFile, copyDirSafe, writeFileSafe, readFileSafe } from "../src/fs-utils.mjs";

describe("parseCliArgs (d1ffc32d)", () => {
  it("keeps boolean flags from swallowing following positional arguments across all 5 CLI flag sets", () => {
    const jury = parseCliArgs(["--json", "--allow-unproven", "--require-recipe", "validation.json"], {
      booleanFlags: ["json", "allow-unproven", "require-recipe"],
    });
    assert.deepEqual(jury.flags, { json: true, "allow-unproven": true, "require-recipe": true });
    assert.deepEqual(jury.positional, ["validation.json"]);

    const recipe = parseCliArgs(["--force", "--json", "card.json"], {
      booleanFlags: ["json", "force"],
    });
    assert.deepEqual(recipe.flags, { force: true, json: true });
    assert.deepEqual(recipe.positional, ["card.json"]);

    const citations = parseCliArgs(["--local-panel", "--no-receipt", "--json", "dispatch.md", "--provider", "ollama"], {
      booleanFlags: ["json", "local-panel", "no-receipt"],
    });
    assert.deepEqual(citations.flags, {
      "local-panel": true,
      "no-receipt": true,
      json: true,
      provider: "ollama",
    });
    assert.deepEqual(citations.positional, ["dispatch.md"]);

    const claims = parseCliArgs(["--strict-refuted", "--no-receipt", "claims.json"], {
      booleanFlags: ["json", "strict-refuted", "no-receipt"],
    });
    assert.deepEqual(claims.flags, { "strict-refuted": true, "no-receipt": true });
    assert.deepEqual(claims.positional, ["claims.json"]);

    const specialist = parseCliArgs(["--json", "Critic Reviewer"], {
      booleanFlags: ["json", "force"],
    });
    assert.deepEqual(specialist.flags, { json: true });
    assert.deepEqual(specialist.positional, ["Critic Reviewer"]);
  });

  it("supports --flag=value and -- positional terminator", () => {
    const r = parseCliArgs(["--provider=ollama", "--", "--not-a-flag", "file.md"], {
      booleanFlags: ["json"],
    });
    assert.deepEqual(r.flags, { provider: "ollama" });
    assert.deepEqual(r.positional, ["--not-a-flag", "file.md"]);
  });
});

describe("atomicWriteFile (d1ffc32d)", () => {
  it("creates parent directories, writes UTF-8 content, overwrites existing files, and leaves no stray tmp files", () => {
    const dir = mkdtempSync(join(tmpdir(), "roleos-atomic-write-"));
    try {
      const target = join(dir, "nested", "state.json");
      atomicWriteFile(target, '{"v":1}\n');
      assert.equal(readFileSync(target, "utf-8"), '{"v":1}\n');

      atomicWriteFile(target, '{"v":2}\n');
      assert.equal(readFileSync(target, "utf-8"), '{"v":2}\n');

      const entries = readdirSync(join(dir, "nested"));
      assert.deepEqual(entries, ["state.json"], "no leftover .tmp files should remain");

      // Rename failure (target is a directory) cleans up staging temp file and rethrows
      const dirTarget = join(dir, "dir-collision");
      mkdirSync(dirTarget, { recursive: true });
      assert.throws(() => atomicWriteFile(dirTarget, "nope"));
      assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);

      // writeFileSafe, readFileSafe, copyDirSafe coverage
      const safeFile = join(dir, "safe", "a.txt");
      assert.equal(readFileSafe(safeFile), null);
      assert.equal(writeFileSafe(safeFile, "v1"), true);
      assert.equal(writeFileSafe(safeFile, "v2"), false);
      assert.equal(writeFileSafe(safeFile, "v2", { force: true }), true);
      assert.equal(readFileSafe(safeFile), "v2");

      const srcDir = join(dir, "src-copy");
      const dstDir = join(dir, "dst-copy");
      mkdirSync(join(srcDir, "protected"), { recursive: true });
      writeFileSync(join(srcDir, "a.txt"), "src-a", "utf-8");
      writeFileSync(join(srcDir, "protected", "p.txt"), "src-p", "utf-8");
      const r1 = copyDirSafe(srcDir, dstDir);
      assert.equal(r1.created.length, 2);
      writeFileSync(join(dstDir, "protected", "p.txt"), "user-p", "utf-8");
      const r2 = copyDirSafe(srcDir, dstDir, { force: true, protectedPaths: ["protected/"] });
      assert.equal(r2.updated.length, 1);
      assert.equal(r2.skipped.length, 1);
      assert.equal(readFileSafe(join(dstDir, "protected", "p.txt")), "user-p");
      assert.throws(() => copyDirSafe(join(dir, "missing-src"), dstDir), /does not exist/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
