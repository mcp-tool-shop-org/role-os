import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";

import { extractCitations, gateCitations } from "../src/verify-citations.mjs";
import { normalizeClaims, gateClaims } from "../src/verify-claims.mjs";
import { checkSufficiency, getRequirements, validateEvidenceItem, formatSufficiency } from "../src/evidence.mjs";
import { validateArtifact, getArtifactContract, getHandoffContract, validatePackChain } from "../src/artifacts.mjs";
import { detectConflicts } from "../src/conflicts.mjs";
import { computeCalibration } from "../src/calibration.mjs";
import { scoreRole, detectType, extractDeliverableType, assembleChain, assessConfidence, ROLE_CATALOG } from "../src/route.mjs";
import { suggestPack, checkPackMismatch, getPackRoles, getPack } from "../src/packs.mjs";
import { decideEntry } from "../src/entry.mjs";
import { isValidStepTransition, isValidRunTransition } from "../src/state-machine.mjs";
import { chiSquareSf, gTest, parseNumber, ksTwoSample, eceEqualMass, atcPredictedAccuracy, assessDrift } from "../src/specialist/drift.mjs";
import { gate, defaultScoreFn, defaultOodFn, cosineSimilarity } from "../src/specialist/gate.mjs";
import { isClaudeFamily, validateRegistry } from "../src/specialist/registry.mjs";
import { capabilityGate } from "../src/specialist/capability-gate.mjs";
import { generateSwarmManifest, validateSwarmManifest } from "../src/swarm/domain-detect.mjs";
import { parseWaveReportFindings, openBlockingFindings, parseExitConditionRequirements } from "../src/swarm/exit-condition.mjs";
import { validateEvidencePair, validateRequest } from "../src/brainstorm.mjs";

const PROTO_KEY_ARB = fc.constantFrom(
  "toString",
  "valueOf",
  "constructor",
  "hasOwnProperty",
  "__proto__",
  "prototype",
  "isPrototypeOf"
);

const ROLE_OR_PROTO_ARB = fc.oneof(
  PROTO_KEY_ARB,
  fc.string({ maxLength: 40 }),
  fc.constantFrom("Critic Reviewer", "Test Engineer", "Backend Engineer", "Product Strategist", "Spec Writer")
);

describe("property-based fuzzing (fast-check)", () => {
  it("verify-citations: extractCitations handles arbitrary markdown and ReDoS-like strings within budget", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 500 }),
          fc.constant("arxiv:" + "a".repeat(20000)),
          fc.constant("10.1234/" + "x".repeat(20000)),
          fc.constant("**" + "word ".repeat(5000))
        ),
        (md) => {
          const start = Date.now();
          const res = extractCitations(md);
          assert.ok(Date.now() - start < 500, "extractCitations took too long");
          assert.ok(Array.isArray(res.citations));
          assert.ok(Array.isArray(res.unparsed));
          for (const c of res.citations) {
            assert.equal(typeof c.identifier, "string");
            assert.equal(typeof c.claim, "string");
            assert.ok(c.claim.length > 0);
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it("verify-citations: gateCitations never throws on malformed verifier payloads", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.anything(),
          fc.record({
            verdict: fc.oneof(fc.string(), fc.constant("accept"), fc.constant("revise")),
            citation_results: fc.oneof(
              fc.constant(null),
              fc.string(),
              fc.array(fc.oneof(fc.constant(null), fc.dictionary(fc.string(), fc.anything())), { maxLength: 10 })
            ),
          })
        ),
        (payload) => {
          const res = gateCitations(payload);
          assert.equal(typeof res.verdict, "string");
          assert.equal(typeof res.pass, "boolean");
          assert.equal(typeof res.blocking, "boolean");
          assert.ok(Array.isArray(res.citations));
        }
      ),
      { numRuns: 100 }
    );
  });

  it("verify-claims: normalizeClaims & gateClaims handle arbitrary and malformed inputs", () => {
    const normEdge = normalizeClaims([undefined, (() => { const o = {}; o.self = o; return o; })()]);
    assert.equal(normEdge.claims.length, 0);
    assert.equal(normEdge.invalid.length, 2);

    fc.assert(
      fc.property(
        fc.oneof(
          fc.anything(),
          fc.array(
            fc.oneof(
              fc.constant(undefined),
              fc.constant(null),
              fc.string(),
              fc.record({
                id: fc.oneof(fc.constant(undefined), PROTO_KEY_ARB, fc.string()),
                statement: fc.oneof(fc.constant(undefined), fc.constant(null), fc.string()),
              })
            ),
            { maxLength: 25 }
          )
        ),
        (raw) => {
          const norm = normalizeClaims(raw);
          assert.ok(Array.isArray(norm.claims));
          assert.ok(Array.isArray(norm.invalid));
        }
      ),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.anything(),
          fc.record({
            weak: fc.boolean(),
            claims: fc.oneof(
              fc.constant(null),
              fc.string(),
              fc.array(fc.oneof(fc.constant(null), fc.dictionary(fc.string(), fc.anything())), { maxLength: 10 })
            ),
          })
        ),
        fc.boolean(),
        (verifyResult, strictRefuted) => {
          const res = gateClaims(verifyResult, { strictRefuted });
          assert.equal(typeof res.verdict, "string");
          assert.equal(typeof res.pass, "boolean");
          assert.equal(typeof res.blocking, "boolean");
          assert.ok(Array.isArray(res.claims));
        }
      ),
      { numRuns: 100 }
    );
  });

  it("evidence: checkSufficiency, getRequirements, validateEvidenceItem resist prototype keys & malformed shapes", () => {
    fc.assert(
      fc.property(ROLE_OR_PROTO_ARB, fc.anything(), (role, verdictLike) => {
        const reqs = getRequirements(role);
        assert.ok(Array.isArray(reqs.required));
        assert.ok(Array.isArray(reqs.recommended));

        const res = checkSufficiency(
          verdictLike && typeof verdictLike === "object"
            ? { ...verdictLike, reviewerRole: role }
            : verdictLike
        );
        assert.equal(typeof res.sufficient, "boolean");
        assert.ok(Array.isArray(res.missingRequired));
        assert.ok(Array.isArray(res.warnings));
        assert.equal(typeof formatSufficiency(res, role), "string");
      }),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(fc.anything(), (item) => {
        const errs = validateEvidenceItem(item);
        assert.ok(Array.isArray(errs));
      }),
      { numRuns: 100 }
    );
  });

  it("artifacts: validateArtifact & getArtifactContract handle prototype keys and non-string content", () => {
    fc.assert(
      fc.property(
        ROLE_OR_PROTO_ARB,
        fc.oneof(fc.string({ maxLength: 400 }), fc.constant(null), fc.constant(undefined), fc.integer()),
        (role, content) => {
          const contract = getArtifactContract(role);
          assert.ok(contract === null || (typeof contract === "object" && Array.isArray(contract.requiredSections)));
          const res = validateArtifact(role, content);
          assert.equal(typeof res.valid, "boolean");
          assert.ok(Array.isArray(res.missing));
          assert.ok(Array.isArray(res.warnings));
        }
      ),
      { numRuns: 100 }
    );

    assert.equal(getHandoffContract("toString"), null);
    assert.equal(validatePackChain("constructor", {}).valid, false);
  });

  it("conflicts: detectConflicts handles prototype pack names and arbitrary role chains", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            role: fc.record({
              name: ROLE_OR_PROTO_ARB,
              pack: fc.oneof(PROTO_KEY_ARB, fc.string({ maxLength: 20 })),
              phase: fc.integer({ min: -10, max: 100 }),
            }),
          }),
          { maxLength: 15 }
        ),
        (chain) => {
          const findings = detectConflicts(chain);
          assert.ok(Array.isArray(findings));
        }
      ),
      { numRuns: 100 }
    );

    // Explicitly verify 4 roles in a prototype-named pack triggers redundancy instead of string-concat
    const protoChain = Array.from({ length: 4 }, (_, i) => ({
      role: { name: `Role-${i}`, pack: "toString", phase: 3 },
    }));
    const findings = detectConflicts(protoChain);
    assert.ok(findings.some((f) => f.type === "redundancy"));
  });

  it("calibration: computeCalibration resists prototype pack keys and non-finite numbers", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            selectedPack: fc.oneof(fc.constant(null), PROTO_KEY_ARB, fc.string({ maxLength: 20 })),
            suggestedPack: fc.oneof(fc.constant(null), fc.string({ maxLength: 20 })),
            suggestedConfidence: fc.constantFrom("high", "medium", "low", null),
            operatorOverride: fc.boolean(),
            mismatchRedirect: fc.boolean(),
            completionStatus: fc.constantFrom("completed", "partial", "failed"),
            escalations: fc.oneof(fc.nat(20), fc.double()),
            corrections: fc.oneof(fc.nat(20), fc.double()),
            chainLength: fc.oneof(fc.nat(20), fc.double()),
          }),
          { maxLength: 15 }
        ),
        (outcomes) => {
          const report = computeCalibration(outcomes);
          assert.equal(typeof report.totalRuns, "number");
          assert.ok(Number.isFinite(report.avgEscalations));
          assert.ok(Number.isFinite(report.avgCorrections));
          assert.ok(Number.isFinite(report.completionRate));
          for (const p of Object.values(report.packPerformance)) {
            assert.ok(Number.isFinite(p.avgChainLength));
            assert.ok(Number.isFinite(p.completionRate));
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it("route & packs & entry & state-machine: resist prototype keys and arbitrary strings", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 400 }),
        fc.oneof(PROTO_KEY_ARB, fc.string({ maxLength: 20 })),
        fc.oneof(PROTO_KEY_ARB, fc.string({ maxLength: 20 }), fc.constant(null)),
        (content, packetType, delivType) => {
          const detected = detectType(content);
          assert.ok(["feature", "integration", "identity"].includes(detected));
          const deliv = extractDeliverableType(content);
          assert.ok(deliv === null || typeof deliv === "string");
          const role = ROLE_CATALOG[3];
          const scored = scoreRole(role, content, packetType, delivType);
          assert.equal(typeof scored.score, "number");
          const chain = assembleChain([{ role, score: scored.score, matched: scored.matched }]);
          assert.ok(Array.isArray(chain));
          assert.ok(["high", "medium", "low"].includes(assessConfidence(chain)));
        }
      ),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(
        fc.oneof(PROTO_KEY_ARB, fc.string({ maxLength: 20 })),
        fc.string({ maxLength: 300 }),
        (packName, content) => {
          assert.equal(getPack(packName) === null || typeof getPack(packName) === "object", true);
          const roles = getPackRoles(packName);
          assert.ok(roles === null || Array.isArray(roles));
          const mm = checkPackMismatch(packName, content);
          assert.ok(mm === null || typeof mm === "object");
          const sug = suggestPack(content, { outcomes: [] });
          assert.ok(sug === null || typeof sug === "object");
        }
      ),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(
        fc.oneof(fc.string({ maxLength: 300 }), fc.constant(null), fc.constant(undefined), fc.integer()),
        (task) => {
          const decision = decideEntry(task, { outcomes: [] });
          assert.ok(["mission", "pack", "free-routing"].includes(decision.level));
        }
      ),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(ROLE_OR_PROTO_ARB, ROLE_OR_PROTO_ARB, (from, to) => {
        assert.equal(typeof isValidStepTransition(from, to), "boolean");
        assert.equal(typeof isValidRunTransition(from, to), "boolean");
      }),
      { numRuns: 100 }
    );
  });

  it("specialist/drift: numeric & statistical helpers never hang or emit NaN on arbitrary inputs", () => {
    fc.assert(
      fc.property(fc.double(), fc.double(), (stat, df) => {
        const p = chiSquareSf(stat, df);
        assert.ok(Number.isFinite(p) && p >= 0 && p <= 1, `bad chiSquareSf(${stat}, ${df}) = ${p}`);
      }),
      { numRuns: 200 }
    );

    fc.assert(
      fc.property(
        fc.array(fc.double(), { maxLength: 30 }),
        fc.array(fc.double(), { maxLength: 30 }),
        (a, b) => {
          const ks = ksTwoSample(a, b);
          assert.ok(Number.isFinite(ks.D) && ks.D >= 0 && ks.D <= 1);
          assert.ok(Number.isFinite(ks.p) && ks.p >= 0 && ks.p <= 1);
        }
      ),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(
        fc.array(PROTO_KEY_ARB, { maxLength: 5 }),
        fc.dictionary(fc.string({ maxLength: 12 }), fc.nat(50)),
        fc.dictionary(fc.string({ maxLength: 12 }), fc.nat(50)),
        (classes, examCounts, fieldCounts) => {
          const gt = gTest(examCounts, fieldCounts, classes);
          assert.ok(Number.isFinite(gt.G) && gt.G >= 0);
          assert.ok(Number.isFinite(gt.p) && gt.p >= 0 && gt.p <= 1);
          assert.ok(Number.isFinite(gt.tv_distance));
        }
      ),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(fc.anything(), (v) => {
        const n = parseNumber(v);
        assert.ok(n === null || Number.isFinite(n));
      }),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(
        fc.array(fc.double(), { maxLength: 20 }),
        fc.double(),
        (scores, thresh) => {
          const acc = atcPredictedAccuracy(scores, thresh);
          assert.ok(acc === null || (Number.isFinite(acc) && acc >= 0 && acc <= 1));
        }
      ),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(
        fc.array(fc.record({ conf: fc.double({ min: 0, max: 1, noNaN: true }), correct: fc.boolean() }), { maxLength: 30 }),
        fc.integer({ min: -2, max: 15 }),
        fc.integer({ min: -2, max: 10 }),
        (pairs, nbins, minPerBin) => {
          const ece = eceEqualMass(pairs, nbins, minPerBin);
          assert.ok(ece === null || (Number.isFinite(ece) && ece >= 0));
        }
      ),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            source: fc.constant("specialist"),
            verdict: PROTO_KEY_ARB,
            score: fc.double({ min: 0, max: 1, noNaN: true }),
          }),
          { minLength: 100, maxLength: 110 }
        ),
        (fieldRows) => {
          const res = assessDrift({
            fieldRows,
            reference: {
              reducer: "categorical",
              classes: ["toString", "constructor"],
              label_marginal: { toString: 0.5, constructor: 0.5 },
              n_exam: 100,
            },
          });
          assert.equal(typeof res.status, "string");
          assert.ok(Number.isFinite(res.drift.G));
        }
      ),
      { numRuns: 20 }
    );
  });

  it("specialist/gate & registry & capability-gate: handle non-finite, malformed, and prototype inputs", () => {
    fc.assert(
      fc.property(
        fc.array(fc.double(), { maxLength: 8 }),
        fc.array(fc.double(), { maxLength: 8 }),
        (a, b) => {
          const len = Math.min(a.length, b.length);
          const sim = cosineSimilarity(a.slice(0, len), b.slice(0, len));
          assert.ok(Number.isFinite(sim) && sim >= -1 - 1e-9 && sim <= 1 + 1e-9, `bad cosineSimilarity: ${sim}`);
          const score = defaultScoreFn({ embedding: a.slice(0, len) }, { exam_centroid: b.slice(0, len) });
          assert.ok(Number.isFinite(score) && score >= 0 && score <= 1);
          assert.equal(typeof defaultOodFn({ embedding: a.slice(0, len) }, { exam_centroid: b.slice(0, len) }), "boolean");
        }
      ),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(
        fc.record({ used: fc.double(), window: fc.double() }),
        fc.double({ min: 0.01, max: 1, noNaN: true }),
        (quotaState, workloadQuota) => {
          const dec = gate({
            role: "test-role",
            input: { embedding: [1, 0] },
            registryEntry: {
              role: "test-role",
              workload_quota: workloadQuota,
              active_version: "v1",
              versions: [{ id: "v1", certified_level: "L1", gate_threshold: 0.5, exam_centroid: [1, 0] }],
            },
            quotaState,
            haltState: { halted: false },
          });
          assert.ok(dec.route === "specialist" || dec.route === "claude");
          if (!Number.isFinite(quotaState.used) || !Number.isFinite(quotaState.window) || quotaState.window <= 0) {
            assert.equal(dec.route, "claude");
          }
        }
      ),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(fc.anything(), (raw) => {
        const res = validateRegistry(raw);
        assert.equal(typeof res.ok, "boolean");
        assert.ok(Array.isArray(res.errors));
      }),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(fc.anything(), (m) => {
        assert.equal(typeof isClaudeFamily(m), "boolean");
      }),
      { numRuns: 100 }
    );

    const regInf = validateRegistry({
      schema: "roleos-specialist-registry/v1",
      specialists: [{
        role: "r1",
        backend_url: "http://localhost:1",
        fallback: "claude",
        workload_quota: 0.5,
        active_version: null,
        versions: [{
          id: "v1",
          adapter_id: "a1",
          base_model: "qwen2.5",
          gate_threshold: 0.5,
          certified_level: "L1",
          exam_hash: "abc",
          field_audit_window: Infinity,
          created_at: "2026-01-01T00:00:00Z",
        }],
      }],
    });
    assert.equal(regInf.ok, false);

    fc.assert(
      fc.property(
        fc.string(),
        fc.record({ command: fc.string() }),
        fc.oneof(fc.constant({}), fc.dictionary(PROTO_KEY_ARB, fc.anything())),
        fc.double(),
        (toolName, toolInput, capabilities, now) => {
          const res = capabilityGate(".", toolName, toolInput, { force: true, capabilities, now });
          assert.equal(typeof res.denied, "boolean");
        }
      ),
      { numRuns: 100 }
    );
  });

  it("swarm & brainstorm: resist prototype keys, malformed payloads, and empty inputs", () => {
    fc.assert(
      fc.property(fc.oneof(PROTO_KEY_ARB, fc.string({ maxLength: 20 })), (repoType) => {
        const m = generateSwarmManifest(".", { repoType });
        assert.ok(Array.isArray(m.domains) && m.domains.length > 0);
        const v = validateSwarmManifest(m);
        assert.equal(typeof v.valid, "boolean");
      }),
      { numRuns: 50 }
    );

    fc.assert(
      fc.property(fc.anything(), (manifest) => {
        const v = validateSwarmManifest(manifest);
        assert.equal(typeof v.valid, "boolean");
        assert.ok(Array.isArray(v.issues));
      }),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(fc.string({ maxLength: 500 }), (body) => {
        const findings = parseWaveReportFindings(body);
        assert.ok(Array.isArray(findings));
        const blocking = openBlockingFindings(findings);
        assert.ok(Array.isArray(blocking));
        const reqs = parseExitConditionRequirements(body);
        assert.equal(typeof reqs.wantsZeroCritical, "boolean");
      }),
      { numRuns: 100 }
    );

    assert.equal(parseWaveReportFindings('{"findings":[null, 42, {"severity":"HIGH"}]}').length, 1);
    assert.equal(parseWaveReportFindings('{"report":{"findings":[null]}}').length, 0);
    assert.equal(parseWaveReportFindings('{"output":{"findings":[null]}}').length, 0);
    assert.equal(validateRequest({ topic: "t", objective: "o", novelty_bias: "", evidence_mode: "" }).valid, false);

    fc.assert(
      fc.property(ROLE_OR_PROTO_ARB, ROLE_OR_PROTO_ARB, ROLE_OR_PROTO_ARB, (mode, grade, conf) => {
        const res = validateEvidencePair(mode, grade, conf);
        assert.equal(typeof res.valid, "boolean");
      }),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.record({
            topic: fc.oneof(fc.string(), fc.constant("")),
            objective: fc.oneof(fc.string(), fc.constant("")),
            output_mode: fc.oneof(fc.constant(""), fc.constant("concepts"), fc.string()),
            breadth: fc.oneof(fc.integer(), fc.double(), fc.constant(undefined)),
            depth: fc.oneof(fc.integer(), fc.double(), fc.constant(undefined)),
            novelty_bias: fc.oneof(fc.constant(""), fc.string(), fc.constant(undefined)),
            evidence_mode: fc.oneof(fc.constant(""), fc.string(), fc.constant(undefined)),
          })
        ),
        (req) => {
          const res = validateRequest(req);
          assert.equal(typeof res.valid, "boolean");
          assert.ok(Array.isArray(res.issues));
          if (req && req.output_mode === "") {
            assert.equal(res.valid, false);
          }
        }
      ),
      { numRuns: 100 }
    );
  });
});
