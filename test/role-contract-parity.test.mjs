import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { ROLE_CATALOG } from "../src/route.mjs";
import { TOOL_PROFILES } from "../src/tool-profiles.mjs";
import { onPreToolUse, saveSessionState } from "../src/hooks.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const dirs = [];

function makeTempDir(tag) {
  const dir = join(tmpdir(), `roleos-parity-${tag}-${process.pid}-${Date.now()}`);
  mkdirSync(join(dir, ".claude", "hooks"), { recursive: true });
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true });
  }
});

function walkMarkdownFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkMarkdownFiles(full));
    } else if (entry.name.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

describe("4808d66f: 5-way role contract, policy, catalog, dossier, and TOOL_PROFILES parity", () => {
  it("keeps ROLE_CATALOG, TOOL_PROFILES, role-dossiers.json, tool-permissions.md, and starter-pack/agents in 1:1 parity", () => {
    const catalogNames = new Set(ROLE_CATALOG.map((r) => r.name));
    const profileNames = new Set(Object.keys(TOOL_PROFILES));

    const dossiers = JSON.parse(readFileSync(join(ROOT, "src", "role-dossiers.json"), "utf-8"));
    const dossierNames = new Set(Object.values(dossiers).map((d) => d.role));

    const policyText = readFileSync(join(ROOT, "starter-pack", "policy", "tool-permissions.md"), "utf-8");
    const policyNames = new Set(
      Array.from(policyText.matchAll(/^##\s+(.+)$/gm), (m) => m[1].trim()),
    );

    const agentFiles = walkMarkdownFiles(join(ROOT, "starter-pack", "agents"));
    const agentNames = new Set();
    for (const file of agentFiles) {
      const content = readFileSync(file, "utf-8");
      const m = content.match(/^#\s+(.+)$/m);
      assert.ok(m, `Agent contract ${file} must have a # Role Name heading`);
      agentNames.add(m[1].trim());
    }

    assert.equal(catalogNames.size, 65);
    assert.deepEqual([...profileNames].sort(), [...catalogNames].sort(), "TOOL_PROFILES must match ROLE_CATALOG 1:1");
    assert.deepEqual([...dossierNames].sort(), [...catalogNames].sort(), "role-dossiers.json must match ROLE_CATALOG 1:1");
    assert.deepEqual([...policyNames].sort(), [...catalogNames].sort(), "tool-permissions.md must match ROLE_CATALOG 1:1");
    assert.deepEqual([...agentNames].sort(), [...catalogNames].sort(), "starter-pack/agents/*.md must match ROLE_CATALOG 1:1");
  });

  it("allows contract-authorized tools in PreToolUse for previously drifted roles while denying unauthorized writes", () => {
    const cwd = makeTempDir("envelopes");

    // Performance Engineer optimizes code (Write/Edit/Bash authorized)
    saveSessionState(cwd, { toolsUsed: [], activeRole: "Performance Engineer", activePack: null });
    for (const tool of ["Read", "Glob", "Grep", "Bash", "Write", "Edit"]) {
      assert.equal(onPreToolUse({ cwd, tool_name: tool }).deny, undefined, `Performance Engineer must allow ${tool}`);
    }

    // Component Auditor, Test Truth Auditor, Red-Teamer, Caption Auditor allow Bash but deny Write/Edit
    for (const role of ["Component Auditor", "Test Truth Auditor", "Red-Teamer", "Caption Auditor"]) {
      saveSessionState(cwd, { toolsUsed: [], activeRole: role, activePack: null });
      assert.equal(onPreToolUse({ cwd, tool_name: "Bash" }).deny, undefined, `${role} must allow Bash`);
      assert.ok(onPreToolUse({ cwd, tool_name: "Write" }).deny, `${role} must deny Write`);
      assert.ok(onPreToolUse({ cwd, tool_name: "Edit" }).deny, `${role} must deny Edit`);
    }

    // Monster Taxonomy Verifier and Information Architect are registered read-only roles
    for (const role of ["Monster Taxonomy Verifier", "Information Architect"]) {
      saveSessionState(cwd, { toolsUsed: [], activeRole: role, activePack: null });
      assert.equal(onPreToolUse({ cwd, tool_name: "Read" }).deny, undefined, `${role} must allow Read`);
      assert.ok(onPreToolUse({ cwd, tool_name: "Bash" }).deny, `${role} must deny Bash`);
      assert.ok(onPreToolUse({ cwd, tool_name: "Write" }).deny, `${role} must deny Write`);
    }
  });
});
