import { existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { readFileSafe } from "./fs-utils.mjs";
import { detectConflicts } from "./conflicts.mjs";
import { resolveConflict, resolveSplit, formatEscalation } from "./escalation.mjs";
import { suggestPack, getPack, checkPackMismatch, getPackRoles } from "./packs.mjs";
import { calibrationSnapshot } from "./calibration.mjs";

// ── Full Role Catalog ────────────────────────────────────────────────────────
// Every role in the OS is scoreable. Keywords from routing-rules.md + contracts.
// Triggers are strong multi-word signals worth bonus points.

export const ROLE_CATALOG = [
  // ── CORE ──
  {
    name: "Orchestrator", pack: "core", phase: 0,
    alwaysInclude: true,
    keywords: [],
    triggers: ["multi-step", "cross-functional", "decomposition", "sequencing"],
    excludeWhen: [],
  },
  {
    name: "Product Strategist", pack: "product", phase: 1,
    keywords: ["product", "scope", "intent", "prioritize", "tradeoff", "framing", "user value", "feature shaping"],
    triggers: ["problem framing", "scope definition", "tradeoff decision"],
    excludeWhen: [],
    deliverableAffinity: ["Plan"],
  },
  {
    name: "Critic Reviewer", pack: "core", phase: 99,
    alwaysInclude: true,
    keywords: [],
    triggers: ["final acceptance", "quality gate", "truthful rejection"],
    excludeWhen: [],
  },

  // ── DESIGN ──
  {
    name: "UI Designer", pack: "design", phase: 2,
    keywords: ["ui", "screen", "layout", "hierarchy", "interaction", "visual", "design", "flow", "component", "wireframe"],
    triggers: ["information hierarchy", "user flow", "interaction design", "screen structure"],
    excludeWhen: ["no user interface", "cli only", "backend only"],
    deliverableAffinity: ["Design"],
  },
  {
    name: "Brand Guardian", pack: "design", phase: 2,
    keywords: ["brand", "identity", "terminology", "tone", "contamination", "fork", "residue", "purge", "naming"],
    triggers: ["identity contamination", "fork residue", "terminology consistency", "replacement doctrine"],
    excludeWhen: ["no brand concern", "internal tooling only"],
  },

  // ── ENGINEERING ──
  {
    name: "Backend Engineer", pack: "engineering", phase: 3,
    keywords: ["api", "server", "data", "persistence", "contract", "model", "migration", "bridge", "wiring", "session", "state", "database", "endpoint"],
    triggers: ["server-side", "data flow", "system contract"],
    excludeWhen: ["frontend only", "docs only"],
    deliverableAffinity: ["Code"],
  },
  {
    name: "Frontend Developer", pack: "engineering", phase: 3,
    keywords: ["frontend", "render", "component", "client", "tui", "display", "view", "react", "css", "html", "dom"],
    triggers: ["ui implementation", "client state", "interaction wiring", "frontend integration"],
    excludeWhen: ["backend only", "no ui"],
    deliverableAffinity: ["Code"],
  },
  {
    name: "Test Engineer", pack: "engineering", phase: 4,
    keywords: ["test", "verify", "regression", "coverage", "assertion", "edge case", "vitest", "jest", "spec"],
    triggers: ["test plan", "regression defense", "verification coverage"],
    excludeWhen: [],
    deliverableAffinity: ["Test"],
  },
  {
    name: "Performance Engineer", pack: "engineering", phase: 3,
    keywords: ["performance", "profiling", "latency", "memory", "benchmark", "optimization", "hot path", "budget", "slow", "bottleneck"],
    triggers: ["performance regression", "hot path analysis", "performance budget"],
    excludeWhen: ["no performance concern"],
  },
  {
    name: "Refactor Engineer", pack: "engineering", phase: 3,
    keywords: ["refactor", "duplication", "boundary", "complexity", "cleanup", "modularize", "split", "extract", "simplify"],
    triggers: ["structure cleanup", "module boundary", "complexity reduction", "duplication elimination"],
    excludeWhen: ["new feature", "behavior change required"],
    deliverableAffinity: ["Code"],
  },
  {
    name: "Security Reviewer", pack: "engineering", phase: 3,
    keywords: ["security", "injection", "auth", "authentication", "authorization", "secrets", "owasp", "threat", "vulnerability", "xss", "csrf", "sanitize"],
    triggers: ["security review", "threat model", "owasp pattern", "secret scanning"],
    excludeWhen: ["no security surface"],
    deliverableAffinity: ["Review"],
  },
  {
    name: "Dependency Auditor", pack: "engineering", phase: 3,
    keywords: ["dependency", "dependencies", "vulnerability", "supply chain", "stale", "outdated", "audit", "npm audit", "dependabot"],
    triggers: ["dependency health", "supply-chain risk", "vulnerability scanning"],
    excludeWhen: ["no external dependencies"],
  },
  {
    name: "Red-Teamer", pack: "engineering", phase: 4,
    keywords: ["red-team", "adversarial", "bypass", "probe", "synthetic input", "validator break"],
    triggers: ["adversarial probe", "validator red-team", "rule bypass test"],
    excludeWhen: ["no validator or rule surface"],
    deliverableAffinity: ["Review"],
  },
  {
    name: "Caption Auditor", pack: "engineering", phase: 4,
    keywords: ["caption", "caption audit", "provenance-prompt", "trigger-first", "training manifest", "dataset metadata"],
    triggers: ["caption compliance", "caption audit", "trigger-first ordering"],
    excludeWhen: ["no training dataset"],
    deliverableAffinity: ["Review"],
  },
  {
    name: "Monster Taxonomy Verifier", pack: "engineering", phase: 4,
    keywords: ["monster taxonomy", "species_tag", "anatomy_descriptor", "lora-separability", "creature canon"],
    triggers: ["monster taxonomy", "creature canon audit", "monster lora readiness"],
    excludeWhen: ["no creature canon"],
    deliverableAffinity: ["Review"],
  },

  // ── TREATMENT ──
  {
    name: "Repo Researcher", pack: "treatment", phase: 1,
    keywords: ["repo structure", "entrypoint", "seam", "build command", "test command", "codebase", "architecture", "map"],
    triggers: ["repo structure mapping", "entrypoint discovery", "dependency verification"],
    excludeWhen: ["repo already well understood"],
  },
  {
    name: "Repo Translator", pack: "treatment", phase: 5,
    keywords: ["translate", "translation", "localize", "localization", "i18n", "multilingual", "language", "readme translation", "polyglot"],
    triggers: ["readme translation", "docs translation", "cross-audience adaptation"],
    excludeWhen: ["english only", "no translation needed"],
  },
  {
    name: "Docs Architect", pack: "treatment", phase: 3,
    keywords: ["documentation", "handbook", "docs", "starlight", "guide", "tutorial", "reference", "api docs", "navigation", "hierarchy", "findability", "labeling", "taxonomy", "sitemap"],
    triggers: ["handbook creation", "docs site", "starlight setup", "documentation restructuring", "navigation design", "content organization", "information structure"],
    excludeWhen: ["no docs needed"],
    deliverableAffinity: ["Plan"],
  },
  {
    name: "Metadata Curator", pack: "treatment", phase: 5,
    keywords: ["metadata", "manifest", "package.json", "badge", "topic", "homepage", "description", "registry", "npm"],
    triggers: ["package manifest audit", "badge verification", "registry metadata"],
    excludeWhen: ["no package metadata"],
  },
  {
    name: "Coverage Auditor", pack: "treatment", phase: 4,
    keywords: ["coverage", "test coverage", "uncovered", "false confidence", "missing test", "untested"],
    triggers: ["coverage assessment", "false confidence detection", "missing defense"],
    excludeWhen: ["no test suite"],
  },
  {
    name: "Deployment Verifier", pack: "treatment", phase: 6,
    keywords: ["deploy", "deployment", "live", "landing page", "published", "badge", "verify live", "spot check"],
    triggers: ["post-deploy verification", "landing page check", "badge resolution", "translation spot-check"],
    excludeWhen: ["not yet deployed"],
  },
  {
    name: "Release Engineer", pack: "treatment", phase: 5,
    keywords: ["release", "version", "changelog", "tag", "publish", "package", "bump", "npm publish", "staging"],
    triggers: ["version bump", "changelog update", "publish readiness", "release execution"],
    excludeWhen: ["not releasing"],
  },

  // ── GROWTH ──
  {
    name: "Launch Strategist", pack: "growth", phase: 6,
    keywords: ["launch", "go-to-market", "channel", "timing", "proof", "success criteria", "announcement"],
    triggers: ["launch planning", "proof packaging", "channel selection", "success criteria"],
    excludeWhen: ["internal tool", "not launching"],
  },
  {
    name: "Content Strategist", pack: "growth", phase: 6,
    keywords: ["content", "article", "blog", "case study", "tutorial", "marketing content", "content calendar"],
    triggers: ["content planning", "technical article", "case study angle", "docs-to-marketing bridge"],
    excludeWhen: ["no content needed"],
  },
  {
    name: "Community Manager", pack: "growth", phase: 6,
    keywords: ["community", "issue triage", "discussion", "contribution", "contributor", "feedback loop", "open source"],
    triggers: ["community response", "contribution guidance", "community health"],
    excludeWhen: ["private repo", "no community"],
  },
  {
    name: "Support Triage Lead", pack: "growth", phase: 6,
    keywords: ["support", "triage", "bug report", "user error", "recurring", "priority assignment"],
    triggers: ["support classification", "bug vs user error", "recurring pattern"],
    excludeWhen: ["no support surface"],
  },

  // ── MARKETING ──
  {
    name: "Launch Copywriter", pack: "marketing", phase: 6,
    keywords: ["copy", "messaging", "positioning", "release notes", "announcement", "conversion"],
    triggers: ["launch messaging", "release notes", "positioning copy"],
    excludeWhen: ["internal tool", "not launching"],
    deliverableAffinity: ["Copy"],
  },

  // ── PRODUCT ──
  {
    name: "Feedback Synthesizer", pack: "product", phase: 1,
    keywords: ["feedback", "signal", "cluster", "theme", "complaint", "user signal", "sentiment"],
    triggers: ["signal clustering", "theme extraction", "complaint-to-action"],
    excludeWhen: ["no user feedback available"],
  },
  {
    name: "Roadmap Prioritizer", pack: "product", phase: 1,
    keywords: ["roadmap", "prioritize", "backlog", "sequence", "leverage", "dependency", "stop doing"],
    triggers: ["work sequencing", "backlog ordering", "dependency mapping", "stop doing"],
    excludeWhen: ["single task", "no prioritization needed"],
  },
  {
    name: "Spec Writer", pack: "product", phase: 2,
    keywords: ["spec", "specification", "acceptance criteria", "edge case", "requirements", "nfr", "non-functional"],
    triggers: ["execution-grade spec", "acceptance criteria", "edge case enumeration"],
    excludeWhen: ["spec already exists"],
    deliverableAffinity: ["Plan"],
  },
  {
    name: "Information Architect", pack: "product", phase: 2,
    keywords: ["information architecture", "content inventory", "navigation hierarchy", "findability", "site taxonomy"],
    triggers: ["information architecture", "content inventory", "navigation hierarchy", "site taxonomy"],
    excludeWhen: ["no navigation or information hierarchy concern"],
    deliverableAffinity: ["Plan"],
  },

  // ── RESEARCH ──
  {
    name: "UX Researcher", pack: "research", phase: 1,
    keywords: ["usability", "friction", "heuristic", "user flow", "ux", "user experience", "pain point"],
    triggers: ["user flow friction", "heuristic evaluation", "usability issue"],
    excludeWhen: ["no user interface", "cli only"],
  },
  {
    name: "Competitive Analyst", pack: "research", phase: 1,
    keywords: ["competitive", "competitor", "differentiation", "positioning", "landscape", "alternative"],
    triggers: ["competitive landscape", "differentiation assessment", "positioning gap"],
    excludeWhen: ["no competitors"],
  },
  {
    name: "Trend Researcher", pack: "research", phase: 1,
    keywords: ["trend", "ecosystem", "adoption", "market", "emerging", "signal"],
    triggers: ["technology trend", "ecosystem signal", "adoption timing"],
    excludeWhen: ["no trend relevance"],
  },
  {
    name: "User Interview Synthesizer", pack: "research", phase: 1,
    keywords: ["interview", "mental model", "unmet need", "user research", "synthesis", "qualitative"],
    triggers: ["interview theme", "mental model mapping", "unmet needs ranking"],
    excludeWhen: ["no interview data"],
  },

  // ── BRAINSTORM ──
  {
    name: "Context Scout", pack: "brainstorm", phase: 1,
    keywords: ["landscape", "terminology", "adjacent", "prior art", "domain", "context"],
    triggers: ["domain landscape", "adjacent space mapping", "terminology mapping"],
    excludeWhen: ["no exploration needed"],
  },
  {
    name: "User Value Scout", pack: "brainstorm", phase: 1,
    keywords: ["pain", "desire", "behavior", "unmet need", "user segment", "user value"],
    triggers: ["user pain mapping", "unmet need discovery", "desire mapping"],
    excludeWhen: ["no user concern"],
  },
  {
    name: "Creative Leap Scout", pack: "brainstorm", phase: 1,
    keywords: ["novel", "unexpected", "combination", "analogy", "bold", "creative", "divergent"],
    triggers: ["cross-domain analogy", "unexpected combination", "bold bet"],
    excludeWhen: ["conservative approach required"],
  },
  {
    name: "Normalizer", pack: "brainstorm", phase: 2,
    keywords: ["dedup", "normalize", "cluster", "conflict", "calibrate", "finding"],
    triggers: ["finding normalization", "conflict detection", "evidence calibration"],
    excludeWhen: [],
  },
  {
    name: "Synthesizer", pack: "brainstorm", phase: 3,
    keywords: ["synthesize", "theme", "direction", "pattern", "tension", "consensus"],
    triggers: ["direction selection", "theme extraction", "tension preservation"],
    excludeWhen: [],
  },
  {
    name: "Product Expander", pack: "brainstorm", phase: 4,
    keywords: ["expand", "features", "core loop", "proof", "target user", "product shape"],
    triggers: ["concept expansion", "product shape", "smallest proof version"],
    excludeWhen: [],
    deliverableAffinity: ["Plan"],
  },
  {
    name: "Judge", pack: "brainstorm", phase: 5,
    keywords: ["judge", "gate", "disposition", "quality", "accept", "revise", "reject"],
    triggers: ["quality gate", "disposition routing", "revision targeting"],
    excludeWhen: [],
  },

  // ── BRAINSTORM (v1.0 optional roles) ──
  {
    name: "Mechanics Scout", pack: "brainstorm", phase: 1,
    keywords: ["structural", "operational", "mechanism", "how it works", "feasibility"],
    triggers: ["structural feasibility", "operational mechanism"],
    excludeWhen: [],
  },
  {
    name: "Market Scout", pack: "brainstorm", phase: 1,
    keywords: ["market", "existing", "whitespace", "sameness", "positioning"],
    triggers: ["market whitespace", "existing solutions", "sameness trap"],
    excludeWhen: [],
  },
  {
    name: "Contrarian Scout", pack: "brainstorm", phase: 2,
    keywords: ["challenge", "contrarian", "counter", "weakness", "overgeneralization"],
    triggers: ["evidence challenge", "finding challenge", "false novelty"],
    excludeWhen: [],
  },
  {
    name: "Feasibility Scout", pack: "brainstorm", phase: 1,
    keywords: ["feasible", "provable", "buildable", "timeline", "complexity"],
    triggers: ["feasibility assessment", "proof timeline"],
    excludeWhen: [],
  },
  {
    name: "Quality Bar Scout", pack: "brainstorm", phase: 1,
    keywords: ["excellence", "quality", "adequate", "bar", "standard"],
    triggers: ["quality threshold", "excellence criteria"],
    excludeWhen: [],
  },
  {
    name: "Scenario Expander", pack: "brainstorm", phase: 4,
    keywords: ["scenario", "user situation", "edge case", "failure mode", "context"],
    triggers: ["concrete scenario", "user situation", "failure mode analysis"],
    excludeWhen: [],
  },
  {
    name: "Moat Expander", pack: "brainstorm", phase: 4,
    keywords: ["moat", "defensibility", "stickiness", "competitive", "differentiation"],
    triggers: ["defensibility analysis", "competitive moat", "phase planning"],
    excludeWhen: [],
  },

  // ── BRAINSTORM v0.3 (specialized analysts with hard boundaries) ──
  {
    name: "Context Analyst", pack: "brainstorm", phase: 1,
    keywords: ["terminology", "genealogy", "adjacency", "category", "boundary", "lineage"],
    triggers: ["terminology genealogy", "category boundary mapping", "adjacency analysis"],
    excludeWhen: [],
  },
  {
    name: "User Value Analyst", pack: "brainstorm", phase: 1,
    keywords: ["jobs", "friction", "willingness", "avoidance", "desire", "pain"],
    triggers: ["jobs-to-be-done analysis", "friction mapping", "willingness signal detection"],
    excludeWhen: [],
  },
  {
    name: "Mechanics Analyst", pack: "brainstorm", phase: 1,
    keywords: ["loop", "dependency", "constraint", "failure mode", "irreducible"],
    triggers: ["loop decomposition", "dependency chain analysis", "failure mode identification"],
    excludeWhen: [],
  },
  {
    name: "Positioning Analyst", pack: "brainstorm", phase: 1,
    keywords: ["substitute", "wedge", "timing", "category frame", "claim"],
    triggers: ["wedge identification", "substitute comparison", "claim timing analysis"],
    excludeWhen: [],
  },
  {
    name: "Contrarian Analyst", pack: "brainstorm", phase: 2,
    keywords: ["challenge", "overstated", "premature", "contradiction", "false"],
    triggers: ["targeted challenge", "claim attack", "contradiction exposure"],
    excludeWhen: [],
  },

  // ── DEEP AUDIT ──
  {
    name: "Component Auditor", pack: "deep-audit", phase: 3,
    keywords: ["audit", "component", "correctness", "dead code", "error handling", "state management"],
    triggers: ["deep audit", "component audit", "code audit", "line-by-line audit"],
    excludeWhen: ["test audit only", "boundary audit only"],
    deliverableAffinity: ["Review"],
  },
  {
    name: "Seam Auditor", pack: "deep-audit", phase: 4,
    keywords: ["boundary", "seam", "interface", "contract", "integration", "dependency direction"],
    triggers: ["boundary audit", "seam inspection", "interface mismatch", "cross-component"],
    excludeWhen: ["single component only", "test audit only"],
    deliverableAffinity: ["Review"],
  },
  {
    name: "Test Truth Auditor", pack: "deep-audit", phase: 3,
    keywords: ["test coverage", "test truth", "ceremonial test", "test gap", "mock fidelity"],
    triggers: ["test truth audit", "coverage reality", "test quality assessment"],
    excludeWhen: ["no tests exist", "implementation audit only"],
    deliverableAffinity: ["Review"],
  },
  {
    name: "Audit Synthesizer", pack: "deep-audit", phase: 5,
    keywords: ["synthesis", "verdict", "action plan", "reconcile", "cross-cutting"],
    triggers: ["audit synthesis", "repo verdict", "finding reconciliation"],
    excludeWhen: ["component audit still running", "no findings to synthesize"],
    deliverableAffinity: ["Review"],
  },

  // ── Dogfood Swarm (Multi-Pass Health + Feature Convergence) ─────────────────
  {
    name: "Swarm Coordinator", pack: "swarm", phase: 0,
    keywords: ["swarm", "wave", "gate", "convergence", "health pass", "dogfood"],
    triggers: ["dogfood swarm", "swarm coordinator", "wave orchestration", "health gate"],
    excludeWhen: ["single bug fix", "brainstorm only", "docs only"],
    deliverableAffinity: ["Review"],
  },
  {
    name: "Swarm Backend Agent", pack: "swarm", phase: 3,
    keywords: ["backend", "server", "core logic", "api", "database", "service"],
    triggers: ["swarm backend", "backend audit and fix", "server health"],
    excludeWhen: ["frontend only", "docs only", "test only"],
    deliverableAffinity: ["Code", "Review"],
  },
  {
    name: "Swarm Bridge Agent", pack: "swarm", phase: 3,
    keywords: ["bridge", "integration", "websocket", "middleware", "adapter", "protocol"],
    triggers: ["swarm bridge", "bridge audit and fix", "integration health"],
    excludeWhen: ["no secondary services", "single module repo"],
    deliverableAffinity: ["Code", "Review"],
  },
  {
    name: "Swarm Tests Agent", pack: "swarm", phase: 3,
    keywords: ["test", "coverage", "fixture", "mock", "assertion", "spec"],
    triggers: ["swarm tests", "test audit and fix", "test health"],
    excludeWhen: ["no test suite", "implementation only"],
    deliverableAffinity: ["Test", "Review"],
  },
  {
    name: "Swarm Infra Agent", pack: "swarm", phase: 3,
    keywords: ["ci", "workflow", "config", "docs", "readme", "changelog", "infrastructure"],
    triggers: ["swarm infra", "infra audit and fix", "ci health", "docs health"],
    excludeWhen: ["code only", "no ci"],
    deliverableAffinity: ["Review"],
  },
  {
    name: "Swarm Frontend Agent", pack: "swarm", phase: 3,
    keywords: ["frontend", "ui", "component", "css", "html", "react", "view"],
    triggers: ["swarm frontend", "frontend audit and fix", "ui health"],
    excludeWhen: ["no frontend", "cli only", "backend only"],
    deliverableAffinity: ["Code", "Review"],
  },
  {
    name: "Swarm Synthesizer", pack: "swarm", phase: 5,
    keywords: ["synthesis", "final report", "verification", "summary", "recommendation"],
    triggers: ["swarm synthesis", "swarm final report", "swarm verification"],
    excludeWhen: ["swarm still running", "no wave results"],
    deliverableAffinity: ["Review"],
  },
];

// ── Deliverable type → role affinity ──────────────────────────────────────────

const DELIVERABLE_TYPES = ["Plan", "Design", "Code", "Test", "Copy", "Review"];

// ── Packet type → role score bias ─────────────────────────────────────────────
// These boost relevant roles by packet type, but don't lock the chain.

const TYPE_BIAS = {
  feature: ["Product Strategist", "UI Designer", "Backend Engineer", "Frontend Developer", "Test Engineer"],
  integration: ["Backend Engineer", "Frontend Developer", "Test Engineer", "Refactor Engineer"],
  identity: ["Brand Guardian", "Metadata Curator", "UI Designer", "Frontend Developer"],
};

// ── Phase ordering (for chain assembly) ───────────────────────────────────────
// Lower phase = earlier in chain. Same phase = sorted by pack then name.

function phaseOf(role) {
  return role.phase ?? 3;
}

// ── Scoring ───────────────────────────────────────────────────────────────────

const MIN_SCORE_THRESHOLD = 2; // Minimum score to be included in chain

function scoreRole(role, content, packetType, deliverableType) {
  if (role.alwaysInclude) return { score: Infinity, reasons: ["always included"], matched: [] };

  const lower = content.toLowerCase();
  let score = 0;
  const matched = [];

  // Keyword hits (1 point each)
  for (const kw of role.keywords) {
    if (lower.includes(kw)) {
      score += 1;
      matched.push(kw);
    }
  }

  // Trigger phrase bonus (2 points each — strong signals)
  for (const trigger of role.triggers) {
    if (lower.includes(trigger)) {
      score += 2;
      if (!matched.includes(trigger)) matched.push(`[trigger] ${trigger}`);
    }
  }

  // Packet type bias (+1 if role is in the type's preferred set)
  const biased = (typeof packetType === "string" && Object.hasOwn(TYPE_BIAS, packetType))
    ? TYPE_BIAS[packetType]
    : [];
  if (biased.includes(role.name)) {
    score += 1;
    matched.push(`[type-bias] ${packetType}`);
  }

  // Deliverable type affinity (+1)
  if (deliverableType && role.deliverableAffinity?.includes(deliverableType)) {
    score += 1;
    matched.push(`[deliverable] ${deliverableType}`);
  }

  // excludeWhen enforcement — suppress role if exclusion patterns match
  if (score > 0 && role.excludeWhen) {
    for (const exclusion of role.excludeWhen) {
      if (lower.includes(exclusion)) {
        return { score: 0, reasons: [`excluded: "${exclusion}"`], matched: [] };
      }
    }
  }

  return { score, reasons: matched.length > 0 ? matched : [], matched };
}

// ── Type detection ────────────────────────────────────────────────────────────

function detectType(content) {
  const typeMatch = content.match(/## Packet Type\r?\n(\w+)/);
  if (typeMatch && ["feature", "integration", "identity"].includes(typeMatch[1])) {
    return typeMatch[1];
  }

  const lower = content.toLowerCase();
  if (lower.includes("contamination") || lower.includes("residue") || lower.includes("purge")) {
    return "identity";
  }
  // Use word-boundary-aware matching to avoid false positives like "integration testing"
  if (lower.includes("wiring") || lower.includes("bridge") || /\bintegration\b(?!\s+test)/.test(lower) || lower.includes("seam")) {
    return "integration";
  }
  return "feature";
}

// ── Deliverable type extraction ───────────────────────────────────────────────

function extractDeliverableType(content) {
  const match = content.match(/## Deliverable Type\r?\n(\w+)/);
  if (match && DELIVERABLE_TYPES.includes(match[1])) return match[1];
  return null;
}

// ── Chain assembly ────────────────────────────────────────────────────────────
// Scored roles → ordered chain. Phase-sorted, not template-locked.

function assembleChain(scoredRoles) {
  // Sort by phase, then pack, then name
  const chain = scoredRoles.sort((a, b) => {
    const pa = phaseOf(a.role);
    const pb = phaseOf(b.role);
    if (pa !== pb) return pa - pb;
    if (a.role.pack !== b.role.pack) return a.role.pack.localeCompare(b.role.pack);
    return a.role.name.localeCompare(b.role.name);
  });

  return chain;
}

// ── Confidence assessment ─────────────────────────────────────────────────────

function assessConfidence(scoredRoles) {
  const strongRoles = scoredRoles.filter(r => !r.role.alwaysInclude && r.score >= MIN_SCORE_THRESHOLD);
  if (strongRoles.length >= 3) return "high";
  if (strongRoles.length >= 1) return "medium";
  return "low";
}

// ── File reference extraction ─────────────────────────────────────────────────

/**
 * Find the base directory file refs should resolve against: the nearest
 * ancestor of the packet that contains .claude/ (the repo root), falling
 * back to the current working directory for packets outside any repo.
 */
function repoBaseFor(packetFile) {
  let dir = dirname(packetFile);
  for (let i = 0; i < 20; i++) {
    if (existsSync(join(dir, ".claude"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

function extractFileRefs(content, packetFile) {
  const refs = [];
  const inputsMatch = content.match(/## Inputs\r?\n([\s\S]*?)(?=\r?\n## |\r?\n---)/);
  if (!inputsMatch) return refs;

  const base = repoBaseFor(packetFile);
  const inputsSection = inputsMatch[1];
  const pathPattern = /(?:^|\s|`)((?:\.\/|\.\.\/|[a-zA-Z][\w-]*\/)[^\s`\n,)]+\.\w+)/gm;
  let match;
  while ((match = pathPattern.exec(inputsSection)) !== null) {
    const ref = match[1];
    const resolved = resolve(base, ref);
    refs.push({ ref, resolved, exists: existsSync(resolved) });
  }

  return refs;
}

// ── Handoff hints ─────────────────────────────────────────────────────────────

const HANDOFF_HINTS = {
  "Orchestrator": "decomposes into role-owned packets with verified dependencies",
  "Product Strategist": "hands off: scope doc, prioritized requirements, tradeoff decisions",
  "UI Designer": "hands off: screen structure, interaction flow, visual direction",
  "Brand Guardian": "hands off: terminology audit, contamination report, replacement rules",
  "Backend Engineer": "hands off: implemented APIs, data contracts, migration scripts",
  "Frontend Developer": "hands off: implemented UI, client state, integration wiring",
  "Test Engineer": "hands off: test results, coverage report, edge case findings",
  "Performance Engineer": "hands off: profiling results, identified hot paths, optimization plan",
  "Refactor Engineer": "hands off: restructured code, boundary changes, diff summary",
  "Security Reviewer": "hands off: threat model, flagged patterns, recommended mitigations",
  "Dependency Auditor": "hands off: audit report, vulnerability triage, update recommendations",
  "Repo Researcher": "hands off: repo map, entrypoints, build/test commands, seam inventory",
  "Repo Translator": "hands off: translated files, verification notes, degenerate output flags",
  "Docs Architect": "hands off: docs structure, handbook setup, navigation hierarchy",
  "Metadata Curator": "hands off: updated manifests, badge status, registry alignment report",
  "Coverage Auditor": "hands off: coverage report, false confidence inventory, missing defenses",
  "Deployment Verifier": "hands off: verification checklist, live artifact status, broken links",
  "Release Engineer": "hands off: versioned package, changelog, tag, publish confirmation",
  "Launch Strategist": "hands off: launch plan, channel selection, success criteria, timing",
  "Content Strategist": "hands off: content plan, article outlines, calendar",
  "Community Manager": "hands off: triage report, response drafts, health assessment",
  "Support Triage Lead": "hands off: classified tickets, priority assignments, recurring patterns",
  "Launch Copywriter": "hands off: release notes, positioning copy, announcement drafts",
  "Feedback Synthesizer": "hands off: signal clusters, themes, actionable insights",
  "Roadmap Prioritizer": "hands off: sequenced backlog, dependency map, stop-doing list",
  "Spec Writer": "hands off: execution-grade spec, acceptance criteria, edge cases, NFRs",
  "UX Researcher": "hands off: friction inventory, heuristic findings, design input",
  "Competitive Analyst": "hands off: landscape map, differentiation analysis, positioning gaps",
  "Trend Researcher": "hands off: trend report, impact assessment, timing recommendations",
  "User Interview Synthesizer": "hands off: theme report, mental models, unmet needs ranking",
  "Critic Reviewer": "accepts, rejects, or blocks based on contract and evidence",
};

// ── Main route command ────────────────────────────────────────────────────────

export async function routeCommand(args) {
  const verbose = args.includes("--verbose");

  // A bare --pack would be silently swallowed as a flag and the pack name
  // treated as the packet file — reject loudly instead of mis-routing.
  if (args.includes("--pack")) {
    const err = new Error("The --pack flag requires a value: use --pack=<name> (e.g. --pack=feature)");
    err.exitCode = 1;
    err.hint = "Run 'roleos packs list' for available pack names.";
    throw err;
  }

  const knownFlag = a => a === "--verbose" || a === "--debug" || a.startsWith("--pack=");
  const unknownFlags = args.filter(a => a.startsWith("--") && !knownFlag(a));
  if (unknownFlags.length > 0) {
    console.log(`! Ignoring unrecognized flag(s): ${unknownFlags.join(", ")}`);
  }

  const packFlag = args.find(a => a.startsWith("--pack="));
  const requestedPack = packFlag ? packFlag.split("=")[1] : null;
  const packetFile = args.find(a => !a.startsWith("--"));

  if (!packetFile) {
    const err = new Error("Usage: roleos route <packet-file>");
    err.exitCode = 1;
    err.hint = "Provide the path to a packet file.";
    throw err;
  }

  const content = readFileSafe(packetFile);
  if (content === null) {
    const err = new Error(`Packet not found: ${packetFile}`);
    err.exitCode = 1;
    err.hint = "Check the file path and try again.";
    throw err;
  }

  const type = detectType(content);
  const deliverableType = extractDeliverableType(content);

  // Score every role in the catalog
  const allScored = ROLE_CATALOG.map(role => ({
    role,
    ...scoreRole(role, content, type, deliverableType),
  }));

  // Partition: always-include + above-threshold + considered + not-triggered
  const alwaysInclude = allScored.filter(r => r.role.alwaysInclude);
  const recommended = allScored.filter(r => !r.role.alwaysInclude && r.score >= MIN_SCORE_THRESHOLD);
  const considered = allScored.filter(r => !r.role.alwaysInclude && r.score > 0 && r.score < MIN_SCORE_THRESHOLD);
  const notTriggered = allScored.filter(r => !r.role.alwaysInclude && r.score === 0);

  // Assemble chain from always-include + recommended
  const chainRoles = assembleChain([...alwaysInclude, ...recommended]);
  const confidence = assessConfidence(allScored);
  const fileRefs = extractFileRefs(content, resolve(packetFile));

  // Chain size warning
  const chainWarning = chainRoles.length > 7
    ? "\n  ⚠ Large chain (>7 roles). Consider splitting into sub-packets."
    : "";

  // ── Output ──

  console.log(`\nroleos route — ${packetFile}\n`);
  console.log(`Detected type: ${type}`);
  if (deliverableType) console.log(`Deliverable type: ${deliverableType}`);

  // ── Pack suggestion / selection ──
  const packSuggestion = suggestPack(content, { cwd: process.cwd() });
  if (verbose) {
    const line = packSuggestion
      ? packSuggestion.calibrationText
      : calibrationSnapshot({ cwd: process.cwd() }).text;
    console.log(`\n${line}`);
  }
  if (requestedPack) {
    const pack = getPack(requestedPack);
    if (!pack) {
      console.log(`\n⚠ Unknown pack: "${requestedPack}". Falling back to free routing.`);
    } else {
      const mismatch = checkPackMismatch(requestedPack, content);
      if (mismatch) {
        console.log(`\n⚠ Pack mismatch detected: ${mismatch.reason}`);
        console.log(`  → Suggested alternative: roleos route --pack=${mismatch.suggestInstead} ${packetFile}`);
        console.log(`  Falling back to free routing for this task.`);
      } else {
        const packRoles = getPackRoles(requestedPack);
        console.log(`\nUsing pack: ${pack.name} (${packRoles.length} roles)`);
        console.log(`Chain: ${pack.chainOrder}`);
        console.log(`Roles: ${packRoles.join(" → ")}`);
        console.log(`\nPack artifacts: ${pack.requiredArtifacts.join(", ")}`);
        console.log(`Stop conditions:`);
        for (const sc of pack.stopConditions) {
          console.log(`  • ${sc}`);
        }
        console.log(`\nNext: assign roles and begin execution.`);
        return; // Pack selected — skip free routing output
      }
    }
  } else if (packSuggestion && packSuggestion.confidence !== "low") {
    console.log(`\nSuggested pack: ${packSuggestion.pack} (${packSuggestion.confidence} confidence)`);
    console.log(`  → Use: roleos route --pack=${packSuggestion.pack} ${packetFile}`);
  }

  console.log(`\nRouting confidence: ${confidence}`);

  if (confidence === "low") {
    console.log(`  ↳ Few strong role signals detected. Consider reviewing the packet for missing context.`);
  }

  console.log(`\nRecommended chain (${chainRoles.length} roles):${chainWarning}`);
  chainRoles.forEach((r, i) => {
    const hint = Object.hasOwn(HANDOFF_HINTS, r.role.name) ? HANDOFF_HINTS[r.role.name] : "";
    const reason = r.role.alwaysInclude
      ? "always included"
      : `${r.matched.join(", ")} (score: ${r.score})`;
    console.log(`  ${i + 1}. ${r.role.name}`);
    console.log(`     why: ${reason}`);
    if (hint) console.log(`     handoff: ${hint}`);
  });

  if (considered.length > 0) {
    console.log(`\nAlso considered (scored but below threshold of ${MIN_SCORE_THRESHOLD}):`);
    for (const r of considered.sort((a, b) => b.score - a.score)) {
      console.log(`  - ${r.role.name}: ${r.matched.join(", ")} (score: ${r.score})`);
    }
  }

  if (verbose) {
    console.log(`\nNot triggered: ${notTriggered.length} roles with 0 keyword signals`);
  }

  // ── Conflict detection + escalation routing ──
  const conflicts = detectConflicts(chainRoles);
  if (conflicts.length > 0) {
    console.log(`\nConflict detection (${conflicts.length} finding${conflicts.length > 1 ? "s" : ""}):`);
    for (const f of conflicts) {
      const icon = f.severity === "error" ? "✗" : "!";
      console.log(`  ${icon} [${f.type}] ${f.message}`);
      console.log(`    repair: ${f.repair}`);
      const escalation = resolveConflict(f);
      console.log(`    escalation: ${escalation.targetRole} (${escalation.recovery}) → ${escalation.requiredArtifact}`);
    }
  } else {
    console.log(`\nConflict detection: clean — no conflicts found.`);
  }

  if (fileRefs.length > 0) {
    console.log(`\nDependency verification:`);
    let hasIssues = false;
    for (const ref of fileRefs) {
      const status = ref.exists ? "OK" : "MISSING";
      const marker = ref.exists ? "+" : "!";
      console.log(`  ${marker} ${ref.ref} — ${status}`);
      if (!ref.exists) hasIssues = true;
    }
    if (hasIssues) {
      console.log(`\n  WARNING: Some referenced files are missing. Verify before proceeding.`);
    }
  }

  // Stop conditions with escalation routing
  console.log(`\nStop conditions (auto-routed):`);
  console.log(`  • blocked verdict → auto-routes based on block reason (missing info → Product Strategist, dependency → Orchestrator, etc.)`);
  console.log(`  • rejected verdict → routes back to producing role or Orchestrator based on rejection type`);
  if (chainRoles.length > 7) {
    const splitEsc = resolveSplit(chainRoles.length);
    console.log(`  • split needed:`);
    console.log(formatEscalation(splitEsc));
  }

  console.log(`\nNext: assign roles and begin execution, or adjust the chain.`);
}

// ── Exports for testing ───────────────────────────────────────────────────────

export { scoreRole, detectType, assembleChain, assessConfidence, extractFileRefs, extractDeliverableType, MIN_SCORE_THRESHOLD };
