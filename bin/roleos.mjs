#!/usr/bin/env node
// @ts-check

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

let _cachedVersion = null;
function getVersion() {
  if (_cachedVersion === null) {
    _cachedVersion = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8")).version;
  }
  return _cachedVersion;
}

function isHelpFlag(arg) {
  return arg === "--help" || arg === "-h";
}

function helpCatalog() {
  return `
roleos v${getVersion()} — Role OS bootstrap CLI

Usage:
  roleos start <task>                 Decide entry path: mission, pack, or free routing
  roleos run "<task>"                Create and start a persistent run
  roleos run list                    List all runs
  roleos run show <id>               Show run detail
  roleos resume [id]                 Resume an interrupted run
  roleos next                        Start the next step (or show what's next)
  roleos explain [id]                Explain current run state
  roleos complete <artifact> [note]  Complete the active step
  roleos fail <partial|failed> <reason>  Fail the active step
  roleos retry <step-index>          Retry a failed step
  roleos reroute <step> <role> <reason>  Reroute a step to a different role
  roleos escalate <from> <to> <trigger> <action>  Escalate between roles
  roleos block <step-index> <reason> Block a step
  roleos reopen <step-index> <reason> Reopen a completed step
  roleos abandon [id]               Give up on a run that has not already ended
  roleos report [id]                 Generate completion report
  roleos friction [id]               Measure operator friction
  roleos init                        Scaffold Role OS into .claude/
  roleos init --force                Update canonical files (protects context/)
  roleos init claude [--force]       Scaffold Claude Code session integration (CLAUDE.md, commands, hooks)
  roleos packet new <type>           Create a new packet (feature|integration|identity)
  roleos route <packet-file> [--verbose]  Recommend the smallest valid chain
  roleos review <packet-file> <verdict>  Record a review verdict
  roleos status                      Show active work, verdicts, and health
  roleos status --write              Write .claude/status/index.md
  roleos status --json               Output as JSON
  roleos packs list                  List all available team packs
  roleos packs suggest <packet-file> Suggest a pack for a packet
  roleos packs show <pack-key>       Show full detail for a named pack
  roleos artifacts                   List all role artifact contracts
  roleos artifacts show <role>       Show artifact contract for a role
  roleos artifacts validate <role> <file>  Validate a file against a contract
  roleos artifacts chain <pack>      Show pack handoff flow
  roleos audit                        Start a deep audit on the current repo
  roleos audit manifest               Show the audit manifest
  roleos audit manifest --generate    Generate a skeleton manifest from src/
  roleos audit status                 Show audit run progress
  roleos audit verify                 Re-verify findings against current code; fail if outputs missing/empty
  roleos swarm                        Start a dogfood swarm on the current repo
  roleos swarm manifest               Show the swarm manifest
  roleos swarm manifest --generate    Auto-detect domains and generate manifest
  roleos swarm status                 Show swarm run progress
  roleos swarm findings               List findings captured from wave reports
  roleos swarm approve                Approve the current user gate
  roleos swarm verify                 Phase 9: require a run, fail on open CRITICAL/HIGH, run build gate
  roleos verify-citations <dispatch>  Verify a research dispatch's citations via prism (gate)
  roleos verify-claims <claims.json>  Adjudicate claims via the ollama-intern cross-family cloud panel (gate)
  roleos specialist list              List all specialists in the registry (active version + cert)
  roleos specialist status [--role]   Show registry + halt + quota state per role
  roleos specialist register <r> <f>  Register a new version for a role
  roleos specialist promote <r> <v>   Promote a certified version to active (refused on L0)
  roleos specialist rollback <r> <v>  NAMED COMPENSATOR — pointer-swap to a prior certified version
  roleos specialist clear-halt <r>    Clear a shadow-probe halt on a role
  roleos recipe init <role>           Start a dataset recipe card for a trained role
  roleos recipe check <card.json>     Validate a card; measure gaps, unresolved, reversed-correction, hash
  roleos recipe hash <card.json>      Print a recipe card's sha256
  roleos recipe controls              List the standard controls a critic recipe ships with
  roleos jury check <validation.json> Accuracy, intervals, recipe controls, inverted and duplicate flags
  roleos jury select <validation.json>  Panel only if it beats the best critic; --allow-unproven --require-recipe
  roleos jury score <panel.json> <items>  Score new items with a saved panel
  roleos calibration [--json]        Recorded runs: calibration report and combination table
  roleos crew                         Crew report — grades (by basis), reps, techniques per role
  roleos crew <role>                  Full sheet: grade band, verbatim dispatch profile, the Record
  roleos crew --programs              Curriculum tech tree (S6 training programs)
  roleos crew --preview <technique>   Recipe preview for one technique
  roleos mission list                List all missions
  roleos mission show <key>          Show full mission detail
  roleos mission suggest <text>      Suggest a mission for a task
  roleos mission validate [key]      Validate mission wiring
  roleos doctor                      Verify repo is wired for Role OS sessions
  roleos help                        Show this help
  roleos --version, -v               Print version
  roleos --debug                     Dump stack traces on errors

Verdicts: accept | accept-with-notes | reject | blocked
`;
}

function printHelp(write = console.log) {
  write(helpCatalog());
}

/** Catalog lines for one verb (`roleos run`, `roleos run list`, …). */
function usageLinesFor(verb) {
  if (!verb) return "";
  const prefix = `roleos ${verb}`;
  return helpCatalog()
    .split("\n")
    .filter((line) => {
      const trimmed = line.trimStart();
      return trimmed === prefix || trimmed.startsWith(`${prefix} `);
    })
    .join("\n");
}

/**
 * Per-verb help with on-demand dynamic imports so lightweight verbs never load
 * unrelated command subtrees.
 */
async function printVerbHelp(verb, write = console.log) {
  if (verb === "swarm") {
    const { swarmCommand } = await import("../src/swarm-cmd.mjs");
    await swarmCommand(["help"]);
    return;
  }
  if (verb === "audit") {
    const { auditCommand } = await import("../src/audit-cmd.mjs");
    await auditCommand(["help"]);
    return;
  }
  if (verb === "specialist") {
    const { specialistCommand } = await import("../src/specialist-cmd.mjs");
    await specialistCommand(["help"]);
    return;
  }
  if (verb === "recipe") {
    const { recipeCommand } = await import("../src/recipe-cmd.mjs");
    await recipeCommand(["help"]);
    return;
  }
  if (verb === "jury") {
    const { juryCommand } = await import("../src/jury-cmd.mjs");
    await juryCommand(["help"]);
    return;
  }
  if (verb === "calibration") {
    const { calibrationCommand } = await import("../src/calibration-cmd.mjs");
    await calibrationCommand(["help"]);
    return;
  }
  if (!verb || verb === "help" || isHelpFlag(verb)) {
    printHelp(write);
    return;
  }
  const lines = usageLinesFor(verb);
  if (lines) {
    write(`\nroleos ${verb}\n\nUsage:\n${lines}\n`);
  } else {
    printHelp(write);
  }
}

/**
 * Structured error output. Matches shipcheck error shape:
 * code, message, hint, retryable.
 */
function handleError(err) {
  const isUserError = err.exitCode === 1;
  const code = isUserError ? "USER_ERROR" : "RUNTIME_ERROR";
  const exitCode = isUserError ? 1 : 2;

  if (process.argv.includes("--debug")) {
    console.error(err.stack || err);
    process.exit(exitCode);
  }

  console.error(JSON.stringify({
    code,
    message: err.message,
    hint: err.hint || null,
    retryable: false,
  }));
  process.exit(exitCode);
}

const RUN_VERBS = {
  run: "runCommand",
  resume: "resumeCommand",
  next: "nextCommand",
  explain: "explainCommand",
  complete: "completeCommand",
  fail: "failCommand",
  retry: "retryCommand",
  reroute: "rerouteCommand",
  escalate: "escalateCommand",
  block: "blockCommand",
  reopen: "reopenCommand",
  abandon: "abandonCommand",
  report: "reportCommand",
  friction: "frictionCommand",
};

const command = process.argv[2] || "help";
const args = process.argv.slice(3);

try {
  // Post-verb --help/-h: print that verb's usage and exit 0. Never dispatch.
  if (args.some(isHelpFlag)) {
    await printVerbHelp(command);
    process.exit(0);
  }

  if (Object.hasOwn(RUN_VERBS, command)) {
    const runMod = await import("../src/run-cmd.mjs");
    await runMod[RUN_VERBS[command]](args);
  } else {
    switch (command) {
      case "start": {
        const { startCommand } = await import("../src/entry-cmd.mjs");
        await startCommand(args);
        break;
      }
      case "init":
        if (args[0] === "claude") {
          const { scaffoldClaude } = await import("../src/session.mjs");
          const force = args.includes("--force");
          const result = scaffoldClaude(process.cwd(), { force });
          if (result.created.length > 0) {
            console.log(`Created:`);
            result.created.forEach(f => console.log(`  + ${f}`));
          }
          if (result.skipped.length > 0) {
            console.log(`Skipped:`);
            result.skipped.forEach(f => console.log(`  ~ ${f}`));
          }
          console.log(`\nDone. Claude Code will now use Role OS for routing.\nRun: roleos doctor  to verify.`);
        } else {
          const { initCommand } = await import("../src/init.mjs");
          await initCommand(args);
        }
        break;
      case "doctor": {
        const { doctor, formatDoctor } = await import("../src/session.mjs");
        const result = doctor(process.cwd());
        console.log(formatDoctor(result));
        if (!result.healthy) process.exit(1);
        break;
      }
      case "packet": {
        const { packetCommand } = await import("../src/packet.mjs");
        await packetCommand(args);
        break;
      }
      case "route": {
        const { routeCommand } = await import("../src/route.mjs");
        await routeCommand(args);
        break;
      }
      case "review": {
        const { reviewCommand } = await import("../src/review.mjs");
        await reviewCommand(args);
        break;
      }
      case "status": {
        const { statusCommand } = await import("../src/status.mjs");
        await statusCommand(args);
        break;
      }
      case "packs": {
        const { packsCommand } = await import("../src/packs-cmd.mjs");
        await packsCommand(args);
        break;
      }
      case "artifacts": {
        const { artifactsCommand } = await import("../src/artifacts-cmd.mjs");
        await artifactsCommand(args);
        break;
      }
      case "audit": {
        const { auditCommand } = await import("../src/audit-cmd.mjs");
        await auditCommand(args);
        break;
      }
      case "swarm": {
        const { swarmCommand } = await import("../src/swarm-cmd.mjs");
        await swarmCommand(args);
        break;
      }
      case "verify-citations": {
        const { verifyCitationsCommand } = await import("../src/verify-citations-cmd.mjs");
        await verifyCitationsCommand(args);
        break;
      }
      case "verify-claims": {
        const { verifyClaimsCommand } = await import("../src/verify-claims-cmd.mjs");
        await verifyClaimsCommand(args);
        break;
      }
      case "specialist": {
        const { specialistCommand } = await import("../src/specialist-cmd.mjs");
        await specialistCommand(args);
        break;
      }
      case "crew": {
        const { crewCommand } = await import("../src/crew-cmd.mjs");
        await crewCommand(args);
        break;
      }
      case "recipe": {
        const { recipeCommand } = await import("../src/recipe-cmd.mjs");
        await recipeCommand(args);
        break;
      }
      case "jury": {
        const { juryCommand } = await import("../src/jury-cmd.mjs");
        await juryCommand(args);
        break;
      }
      case "calibration": {
        const { calibrationCommand } = await import("../src/calibration-cmd.mjs");
        await calibrationCommand(args);
        break;
      }
      case "mission": {
        const { missionCommand } = await import("../src/mission-cmd.mjs");
        await missionCommand(args);
        break;
      }
      case "help":
      case "--help":
      case "-h":
        printHelp();
        break;
      case "--version":
      case "-v":
        console.log(`roleos v${getVersion()}`);
        break;
      default: {
        const err = new Error(`Unknown command: ${command}`);
        err.exitCode = 1;
        err.hint = "Run 'roleos help' for usage.";
        throw err;
      }
    }
  }
} catch (err) {
  handleError(err);
}
