/**
 * Retrieve knowledge for a dispatch step.
 *
 * This is the integration seam between Role OS dispatch and knowledge-core.
 * Phase 2: wired to the real retrieval pipeline.
 *
 * When a corpus store is available, runs the full pipeline:
 *   task + overlay + corpus → candidates → filter → rerank → bundle
 *
 * When no corpus is available, returns a governed stub (graceful degradation).
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveOverlay } from "./resolve-overlay.mjs";
import { applyFallbackPolicy } from "./fallback-policy.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Corpus Store Singleton ──────────────────────────────────────────
// Lazy-loaded. Role OS sets this via configureKnowledge() or autoConfigureKnowledge().
let _store = null;
let _retrieveFn = null;

/**
 * Configure the knowledge subsystem with a live corpus store.
 * Call once at startup (e.g., in session init or dispatch init).
 *
 * @param {Object} options
 * @param {Object} options.store - CorpusStore instance from knowledge-core
 * @param {Function} options.retrieve - retrieve() function from knowledge-core
 */
export function configureKnowledge({ store, retrieve }) {
  _store = store;
  _retrieveFn = retrieve;
}

/**
 * Clear the active knowledge configuration (primarily for test isolation).
 */
export function resetKnowledgeConfiguration() {
  _store = null;
  _retrieveFn = null;
}

/**
 * Check if knowledge subsystem is configured with a live corpus.
 */
export function isKnowledgeConfigured() {
  return _store !== null && _retrieveFn !== null;
}

/**
 * Discover and wire a live knowledge-core corpus for CLI and run entrypoints.
 *
 * Checks (in priority order):
 *   1. Explicit options (`dbPath`, `corpusPath`)
 *   2. Environment variables (`ROLEOS_KNOWLEDGE_DB`, `ROLEOS_KNOWLEDGE_CORPUS`)
 *   3. Project-local `.claude/knowledge/corpus.db` or `.claude/knowledge/corpus.json`
 *
 * Loads `knowledge-core` from `opts.coreModule`, `opts.corePath`, `ROLEOS_KNOWLEDGE_CORE`,
 * `@mcptoolshop/knowledge-core`, sibling `../knowledge-core/dist/index.js`, or nested
 * `./knowledge-core/dist/index.js`. Degrades cleanly when no corpus or engine is present.
 *
 * @param {Object} [opts]
 * @param {string} [opts.cwd]
 * @param {string} [opts.dbPath]
 * @param {string} [opts.corpusPath]
 * @param {string} [opts.corePath]
 * @param {Object} [opts.coreModule]
 * @param {boolean} [opts.force]
 * @returns {Promise<{ configured: boolean, source: string, corpusPath?: string }>}
 */
export async function autoConfigureKnowledge(opts = {}) {
  if (isKnowledgeConfigured() && !opts.force) {
    return { configured: true, source: "already-configured" };
  }

  const cwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
  const dbCandidate = opts.dbPath || process.env.ROLEOS_KNOWLEDGE_DB || join(cwd, ".claude", "knowledge", "corpus.db");
  const corpusCandidate = opts.corpusPath || process.env.ROLEOS_KNOWLEDGE_CORPUS || join(cwd, ".claude", "knowledge", "corpus.json");

  const resolvedDb = dbCandidate && existsSync(dbCandidate) ? resolve(dbCandidate) : null;
  const resolvedCorpus = !resolvedDb && corpusCandidate && existsSync(corpusCandidate)
    ? resolve(corpusCandidate)
    : null;

  if (!resolvedDb && !resolvedCorpus) {
    return { configured: false, source: "no-corpus" };
  }

  let coreMod = opts.coreModule || null;
  if (!coreMod) {
    const moduleCandidates = [];
    if (opts.corePath) moduleCandidates.push(resolve(opts.corePath));
    if (process.env.ROLEOS_KNOWLEDGE_CORE) moduleCandidates.push(resolve(process.env.ROLEOS_KNOWLEDGE_CORE));
    moduleCandidates.push(
      "@mcptoolshop/knowledge-core",
      join(resolve(__dirname, "..", "..", ".."), "knowledge-core", "dist", "index.js"),
      join(resolve(__dirname, "..", ".."), "knowledge-core", "dist", "index.js"),
    );

    for (const candidate of moduleCandidates) {
      if (candidate !== "@mcptoolshop/knowledge-core" && !existsSync(candidate)) continue;
      try {
        const spec = candidate === "@mcptoolshop/knowledge-core"
          ? candidate
          : pathToFileURL(candidate).href;
        const loaded = await import(spec);
        if (loaded && typeof loaded.CorpusStore === "function" && typeof loaded.retrieve === "function") {
          coreMod = loaded;
          break;
        }
      } catch {
        // Try next candidate
      }
    }
  }

  if (!coreMod || typeof coreMod.CorpusStore !== "function" || typeof coreMod.retrieve !== "function") {
    return { configured: false, source: "no-engine" };
  }

  if (resolvedDb) {
    try {
      const store = new coreMod.CorpusStore(resolvedDb);
      configureKnowledge({ store, retrieve: coreMod.retrieve });
      return { configured: true, source: "db", corpusPath: resolvedDb };
    } catch (err) {
      return {
        configured: false,
        source: "corrupt-corpus",
        corpusPath: resolvedDb,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (typeof coreMod.ingestFixtureCorpus !== "function") {
    return { configured: false, source: "no-ingester" };
  }
  try {
    const store = new coreMod.CorpusStore(":memory:");
    coreMod.ingestFixtureCorpus(store, resolvedCorpus);
    configureKnowledge({ store, retrieve: coreMod.retrieve });
    return { configured: true, source: "fixture", corpusPath: resolvedCorpus };
  } catch (err) {
    return {
      configured: false,
      source: "corrupt-corpus",
      corpusPath: resolvedCorpus,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * @typedef {Object} RetrieveOptions
 * @property {string} roleId - Role identifier
 * @property {string} taskText - Task description from packet
 * @property {string} [packetContextSummary] - Optional packet context
 * @property {Object} [routeSignals] - Route scoring signals
 */

/**
 * Retrieve knowledge for a role's dispatch step.
 *
 * @param {RetrieveOptions} options
 * @returns {Promise<{ bundle: object, status: string, fallback: object }>}
 */
export async function retrieveForDispatch({ roleId, taskText, packetContextSummary, routeSignals: _routeSignals }) {
  const overlayResult = resolveOverlay(roleId);
  const overlay = overlayResult?.overlay ?? null;
  const overlayPolicy = overlay
    ? {
        ...(Number.isInteger(overlay.retrieval_policy?.max_selected_chunks) &&
        overlay.retrieval_policy.max_selected_chunks > 0
          ? { max_selected_chunks: overlay.retrieval_policy.max_selected_chunks }
          : {}),
        ...(overlay.synthesis_policy && typeof overlay.synthesis_policy === "object"
          ? { synthesis_policy: overlay.synthesis_policy }
          : {}),
      }
    : null;
  const hasOverlayPolicy = overlayPolicy && Object.keys(overlayPolicy).length > 0;

  // ── Live retrieval (Phase 2) ────────────────────────────────────
  if (_store && _retrieveFn) {
    const bundle = await _retrieveFn({
      store: _store,
      roleId,
      taskText,
      overlay,
      packetContextSummary,
      lexicalOnly: true, // Phase 2: lexical-only until embeddings are populated
    });

    const fallback = applyFallbackPolicy(bundle, overlay);

    return {
      bundle,
      status: deriveStatus(fallback, bundle),
      fallback,
      ...(hasOverlayPolicy ? { overlay_policy: overlayPolicy } : {}),
    };
  }

  // ── Stub fallback (no corpus configured) ────────────────────────
  const bundle = buildStubBundle(roleId, taskText, overlayResult);
  const fallback = applyFallbackPolicy(bundle, overlay);

  return {
    bundle,
    status: deriveStatus(fallback, bundle),
    fallback,
    ...(hasOverlayPolicy ? { overlay_policy: overlayPolicy } : {}),
  };
}

/**
 * Derive packet knowledge status from fallback state.
 *
 * no_overlay with selected chunks maps to "weak" (shared-corpus-only evidence),
 * matching fallback-policy's "continue — using shared corpus only" action.
 * "none" is reserved for genuinely empty retrievals, since renderKnowledgeBlock()
 * drops the knowledge block entirely for status "none".
 */
function deriveStatus(fallback, bundle) {
  switch (fallback.state) {
    case "healthy": return "strong";
    case "no_overlay": return (bundle?.selected?.length ?? 0) > 0 ? "weak" : "none";
    case "no_strong_match": return "weak";
    case "stale_dominant": return "stale";
    case "conflicting": return "conflicted";
    case "forbidden_hit": {
      if (bundle?.provenance?.freshness_posture === "stale") return "stale";
      if ((bundle?.provenance?.trust_posture ?? "weak") === "weak") return "weak";
      return "strong";
    }
    default: return "weak";
  }
}

/**
 * Build a stub retrieval bundle when no corpus is available.
 */
function buildStubBundle(roleId, taskText, overlayResult) {
  const hasOverlayData = overlayResult !== null;

  return {
    version: "1.0",
    role_id: roleId,
    query: {
      task_text: taskText,
      lexical_query: [],
      semantic_query: [],
      applied_overlay_rules: hasOverlayData ? [`overlay:${roleId}`] : [],
      applied_filters: [],
      generated_at: new Date().toISOString(),
    },
    summary: {
      total_candidates: 0,
      selected_count: 0,
      stale_count: 0,
      forbidden_hits: 0,
      trust_tier_breakdown: { authoritative: 0, preferred: 0, general: 0, untrusted: 0 },
      source_breakdown: {},
      rerank_strategy: "stub-no-corpus",
    },
    selected: [],
    rejected: [],
    provenance: {
      source_ids: [],
      document_ids: [],
      trust_posture: "weak",
      freshness_posture: "stale",
    },
    warnings: [
      { code: "ONLY_SHARED_CORPUS", message: "No corpus configured — stub bundle returned" },
    ],
    diagnostics: {
      latency_ms: 0,
      candidate_pool_size: 0,
      deduped_count: 0,
      dropped_forbidden_count: 0,
      dropped_stale_count: 0,
    },
  };
}
