/**
 * Fallback policy for degraded retrieval scenarios.
 *
 * Explicit governance — no silent garbage.
 * Every degraded state has a named action and a message.
 */

/**
 * Evaluate the fallback state for a retrieval bundle.
 *
 * @param {Object} bundle - RetrievalBundle
 * @param {Object|null} overlay - RoleOverlay or null
 * @returns {{ state: string, action: string, message: string }}
 */
export function applyFallbackPolicy(bundle, overlay) {
  // Malformed bundle from a buggy/version-skewed retrieve() → named degraded
  // state instead of a TypeError that callers would swallow silently.
  if (!bundle || typeof bundle !== "object" || !Array.isArray(bundle.selected)) {
    return {
      state: "malformed_bundle",
      action: "warn",
      message: "Retrieval bundle is malformed (missing or invalid selected[]) — knowledge degraded",
    };
  }

  const summary = bundle.summary ?? {};

  // No overlay → shared corpus only
  if (!overlay) {
    return {
      state: "no_overlay",
      action: "continue",
      message: `No overlay for role ${bundle.role_id ?? "unknown"} — using shared corpus only`,
    };
  }

  // No selected chunks at all
  if (bundle.selected.length === 0) {
    return {
      state: "no_strong_match",
      action: "warn",
      message: "No chunks selected — bundle is empty",
    };
  }

  const forbiddenHits = summary.forbidden_hits ?? 0;
  const forbiddenNote = forbiddenHits > 0
    ? ` (${forbiddenHits} forbidden source(s) also removed)`
    : "";

  // Check for stale-dominant results BEFORE forbidden_hit so forbidden removals
  // cannot mask stale evidence. Use per-chunk freshness metadata when available
  // so stale selected chunks are never double-counted in the denominator.
  const staleWarning = bundle.warnings?.find((w) => w.code === "STALE_DOMINANT");
  const chunksWithFreshness = bundle.selected.filter(
    (c) => typeof c?.metadata?.freshness?.status === "string"
  );
  let staleDominant = bundle.provenance?.freshness_posture === "stale" || Boolean(staleWarning);
  let staleMessage = "";

  if (chunksWithFreshness.length > 0) {
    const staleSelected = chunksWithFreshness.filter(
      (c) => c.metadata.freshness.status === "stale"
    ).length;
    if (staleSelected / chunksWithFreshness.length > 0.5) {
      staleDominant = true;
      staleMessage = `${staleSelected} of ${chunksWithFreshness.length} selected chunks are stale`;
    }
  } else {
    const selectedCount = summary.selected_count ?? bundle.selected.length;
    const staleCount = summary.stale_count ?? 0;
    if (selectedCount > 0 && staleCount / selectedCount > 0.5) {
      staleDominant = true;
      staleMessage = `${staleCount} stale hit(s) across ${selectedCount} selected chunk(s)`;
    }
  }

  if (staleDominant) {
    return {
      state: "stale_dominant",
      action: "warn",
      message: `${staleMessage || staleWarning?.message || "Majority of selected evidence is stale"}${forbiddenNote}`,
    };
  }

  // Check for conflicting evidence
  const conflictWarning = bundle.warnings?.find((w) => w.code === "CONFLICTING_EVIDENCE");
  if (conflictWarning) {
    return {
      state: "conflicting",
      action: "warn",
      message: `${conflictWarning.message}${forbiddenNote}`,
    };
  }

  // Check for weak trust posture BEFORE forbidden_hit so low-trust bundles
  // cannot be promoted to strong merely because forbidden sources were filtered.
  if ((bundle.provenance?.trust_posture ?? "weak") === "weak") {
    return {
      state: "no_strong_match",
      action: "warn",
      message: `All selected chunks are low-trust — bundle marked weak${forbiddenNote}`,
    };
  }

  // Check for forbidden source hits (only after verifying surviving evidence is healthy)
  if (forbiddenHits > 0) {
    return {
      state: "forbidden_hit",
      action: "continue",
      message: `${forbiddenHits} forbidden source(s) removed from results`,
    };
  }

  // Healthy
  return {
    state: "healthy",
    action: "continue",
    message: "Retrieval healthy",
  };
}
