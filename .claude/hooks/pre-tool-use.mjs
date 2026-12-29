#!/usr/bin/env node
/**
 * Role OS PreToolUse hook (repository dogfood seam).
 * Runs `onPreToolUse()` from `../../src/hooks.mjs` which enforces:
 *   1. Role tool envelope (`TOOL_PROFILES`, fail-closed -> exit 2 on denial)
 *   2. Opt-in capability gate (`ROLEOS_CAPABILITY_GATE`, fail-closed -> exit 2 on denial)
 *   3. Advisory route-card + Tool-Call Conformance floor (fail-open -> additionalContext + exit 0)
 */
import { readFileSync } from "node:fs";

let input = {};
try {
  const parsed = JSON.parse(readFileSync(0, "utf-8").toString() || "{}");
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed;
} catch (err) {
  process.stderr.write(`[role-os hook] PreToolUse stdin was unreadable (${err.message}) — continuing with empty input.\n`);
}

const gateEnabled = process.env.ROLEOS_CAPABILITY_GATE === "1" || process.env.ROLEOS_CAPABILITY_GATE === "true";

try {
  const { onPreToolUse } = await import("../../src/hooks.mjs");
  const res = onPreToolUse({
    cwd: input.cwd || process.cwd(),
    tool_name: input.tool_name || "",
    tool_input: input.tool_input,
    session_id: input.session_id,
  });
  if (res && res.deny) {
    process.stderr.write((res.deny.reason || "Tool call denied by Role OS PreToolUse hook.") + "\n");
    process.exit(2);
  }
  if (res && res.addContext) {
    console.log(JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: res.addContext },
    }));
  }
} catch (err) {
  process.stderr.write(`[role-os hook] PreToolUse hook failed (${err && err.message ? err.message : err}).\n`);
  if (gateEnabled) process.exit(2);
}

process.exit(0);
