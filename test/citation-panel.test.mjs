import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildEvidence, runOffloadPanel, runOffloadPanelAsync, applyLocalPanel } from "../src/citation-panel.mjs";
import { runCitationGate } from "../src/verify-citations.mjs";
import { exitCodeFor } from "../src/verify-citations-cmd.mjs";

// ── Fixtures ───────────────────────────────────────────────────────────────────────────────────

const ONE = "1. **Autoregressive LLMs cannot self-verify.** Kambhampati et al. 2024 (arXiv:2402.01817).";

/** A prism response with one resolved+supported citation that carries title + span (evidence). */
function prismSupported(over = {}) {
  return {
    verdict: "accept",
    confidence: 1.0,
    retryable: false,
    lens_results: [],
    pairwise_rho: {},
    citation_results: [
      {
        citation_id: "c1",
        identifier: "arXiv:2402.01817",
        existence: "resolved",
        finding_match: "supported",
        verdict: "accept",
        action: "OK",
        detail: "source supports the claim",
        source_title: "LLMs Can't Plan, But Can Help Planning in LLM-Modulo Frameworks",
        source_abstract:
          "We argue that autoregressive LLMs cannot self-verify; the LLM-Modulo framework pairs the LLM with external sound critics to close the loop.",
        supporting_span: "We argue LLMs cannot self-verify their own outputs and need an external sound verifier.",
      },
    ],
    receipt: { id: "prism-abc", signature: "deadbeef", retrieval_pins: [] },
    ...over,
  };
}

const prismExec = (response, status = 0) => () => ({ status, stdout: JSON.stringify(response), stderr: "" });

/** An injectable offload exec that returns a fixed panel verdict + the three real seat models. */
function offloadExecReturning(verdict, seatVerdicts) {
  const seats = (seatVerdicts || ["qwen3-4b", "qwen3-14b", "mistral-nemo-12b"].map((m) => [m, verdict])).map(
    ([model, v]) => ({ model, verdict: v, confidence: 0.9, rationale: "x" }),
  );
  return () => ({ status: 0, stdout: JSON.stringify({ verdict, mode: "panel", seats }), stderr: "" });
}

// ── buildEvidence ────────────────────────────────────────────────────────────────────────────

describe("buildEvidence", () => {
  it("joins title + span", () => {
    assert.equal(buildEvidence({ source_title: "T", span: "S" }), "Title: T\n\nS");
  });
  it("title only / span only", () => {
    assert.equal(buildEvidence({ source_title: "T", span: "" }), "Title: T");
    assert.equal(buildEvidence({ source_title: null, span: "S" }), "S");
  });
  it("prefers the FULL abstract over the span when prism surfaces it (v1.0+)", () => {
    assert.equal(buildEvidence({ source_title: "T", source_abstract: "A", span: "S" }), "Title: T\n\nA");
    assert.equal(buildEvidence({ source_abstract: "A", span: "S" }), "A");
  });
  it("falls back to the span when no abstract (older prism builds — backward compatible)", () => {
    assert.equal(buildEvidence({ source_title: "T", source_abstract: "", span: "S" }), "Title: T\n\nS");
    assert.equal(buildEvidence({ source_title: "T", span: "S" }), "Title: T\n\nS");
  });
  it("nothing -> empty (cannot judge)", () => {
    assert.equal(buildEvidence({ source_title: "", span: null }), "");
    assert.equal(buildEvidence({}), "");
  });
});

// ── runOffloadPanel ──────────────────────────────────────────────────────────────────────────

const SUP = [{ id: "c1", identifier: "arXiv:2402.01817", claim: "X", evidence: "Title: T\n\nS" }];

describe("runOffloadPanel", () => {
  it("panel agrees (supported) -> no disagreement, reachable, records seat models", () => {
    const p = runOffloadPanel(SUP, { exec: offloadExecReturning("supported") });
    assert.equal(p.reachable, true);
    assert.equal(p.disagreements.length, 0);
    assert.deepEqual(p.seats, ["qwen3-4b", "qwen3-14b", "mistral-nemo-12b"]);
    assert.equal(p.perCitation[0].panel_verdict, "supported");
  });

  it("panel says refuted -> disagreement recorded", () => {
    const p = runOffloadPanel(SUP, { exec: offloadExecReturning("refuted") });
    assert.equal(p.disagreements.length, 1);
    assert.equal(p.disagreements[0].panel, "refuted");
    assert.equal(p.disagreements[0].prism, "supported");
  });

  it("panel says insufficient -> disagreement (the dominant real failure: real paper, claim unsupported)", () => {
    const p = runOffloadPanel(SUP, { exec: offloadExecReturning("insufficient") });
    assert.equal(p.disagreements.length, 1);
    assert.equal(p.disagreements[0].panel, "insufficient");
  });

  it("no evidence -> 'no_evidence' (noted, NOT a disagreement — absence is not contradiction)", () => {
    const p = runOffloadPanel([{ id: "c1", identifier: "x", claim: "X", evidence: "" }], {
      exec: offloadExecReturning("supported"),
    });
    assert.equal(p.disagreements.length, 0);
    assert.equal(p.perCitation[0].panel_verdict, "no_evidence");
  });

  it("missing offload binary (ENOENT) -> unreachable", () => {
    const enoent = () => {
      const e = new Error("spawn python ENOENT");
      e.code = "ENOENT";
      throw e;
    };
    const p = runOffloadPanel(SUP, { exec: enoent });
    assert.equal(p.reachable, false);
    assert.equal(p.unreachable, true);
  });

  it("garbage stdout -> error verdict, unreachable when nothing parsed", () => {
    const p = runOffloadPanel(SUP, { exec: () => ({ status: 1, stdout: "not json", stderr: "boom" }) });
    assert.equal(p.reachable, false);
    assert.equal(p.unreachable, true);
    assert.equal(p.perCitation[0].panel_verdict, "error");
  });
});

// ── runOffloadPanelAsync (2dfb7e4c) ──────────────────────────────────────────────────────────

describe("runOffloadPanelAsync", () => {
  it("runs with bounded concurrency, preserves citation order, and matches PanelResult shape", async () => {
    const items = Array.from({ length: 5 }, (_, i) => ({
      id: `c${i}`,
      identifier: `arXiv:2402.0000${i}`,
      claim: `claim ${i}`,
      evidence: i === 2 ? "" : `Title: T${i}\n\nAbstract ${i}`,
    }));
    let inFlight = 0;
    let maxInFlight = 0;
    const asyncExec = async (_cmd, args) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 20));
      inFlight -= 1;
      const claim = args[args.indexOf("--claim") + 1];
      const verdict = claim === "claim 3" ? "refuted" : "supported";
      return {
        status: 0,
        stdout: JSON.stringify({
          verdict,
          mode: "panel",
          seats: [{ model: "qwen3-14b", verdict }, { model: "mistral-nemo-12b", verdict }],
        }),
        stderr: "",
      };
    };

    const p = await runOffloadPanelAsync(items, { exec: asyncExec, concurrency: 2 });
    assert.equal(maxInFlight, 2);
    assert.equal(p.reachable, true);
    assert.equal(p.checked, 4);
    assert.deepEqual(p.perCitation.map((x) => x.id), ["c0", "c1", "c2", "c3", "c4"]);
    assert.equal(p.perCitation[2].panel_verdict, "no_evidence");
    assert.equal(p.disagreements.length, 1);
    assert.equal(p.disagreements[0].id, "c3");
    assert.deepEqual(p.seats, ["qwen3-14b", "mistral-nemo-12b"]);

    const gated = applyLocalPanel({ verdict: "accept", pass: true, blocking: false, advisory: false, citations: [] }, p);
    assert.equal(gated.pass, false);
    assert.equal(gated.verdict, "escalate");
    assert.equal(gated.reason, "local_panel_disagreement");
  });

  it("short-circuits remaining citations on ENOENT and marks unreachable", async () => {
    const items = Array.from({ length: 4 }, (_, i) => ({
      id: `c${i}`, identifier: `id-${i}`, claim: `x${i}`, evidence: "E",
    }));
    let calls = 0;
    const enoentExec = async () => {
      calls += 1;
      const err = new Error("spawn python ENOENT");
      err.code = "ENOENT";
      throw err;
    };
    const p = await runOffloadPanelAsync(items, { exec: enoentExec, concurrency: 1 });
    assert.equal(calls, 1, "ENOENT must short-circuit remaining citations");
    assert.equal(p.reachable, false);
    assert.equal(p.unreachable, true);
  });

  it("returns unconfigured unreachable result when no script is set and default exec is used", async () => {
    const prev = process.env.OFFLOAD_SCRIPT;
    try {
      delete process.env.OFFLOAD_SCRIPT;
      const p = await runOffloadPanelAsync(SUP, { script: "" });
      assert.equal(p.reachable, false);
      assert.equal(p.unreachable, true);
      assert.match(p.detail, /panel not configured/);
    } finally {
      if (prev !== undefined) process.env.OFFLOAD_SCRIPT = prev;
    }
  });

  it("marks garbage stdout as error verdict and unreachable when nothing parsed", async () => {
    const p = await runOffloadPanelAsync(SUP, {
      exec: async () => ({ status: 1, stdout: "not json", stderr: "boom" }),
    });
    assert.equal(p.reachable, false);
    assert.equal(p.unreachable, true);
    assert.equal(p.perCitation[0].panel_verdict, "error");
  });
});

// ── applyLocalPanel (MONOTONE-TIGHTENING) ──────────────────────────────────────────────────────

const passing = () => ({ verdict: "accept", pass: true, blocking: false, advisory: false, citations: [] });

describe("applyLocalPanel — monotone", () => {
  it("passing gate + panel agrees -> stays accept", () => {
    const g = applyLocalPanel(passing(), runOffloadPanel(SUP, { exec: offloadExecReturning("supported") }));
    assert.equal(g.pass, true);
    assert.equal(g.verdict, "accept");
    assert.ok(g.local_panel);
  });

  it("passing gate + disagreement -> escalate with a CONTRASTIVE message", () => {
    const g = applyLocalPanel(passing(), runOffloadPanel(SUP, { exec: offloadExecReturning("refuted") }));
    assert.equal(g.pass, false);
    assert.equal(g.verdict, "escalate");
    assert.equal(g.reason, "local_panel_disagreement");
    assert.match(g.detail, /prism read the source as SUPPORTING/);
    assert.match(g.detail, /panel found "refuted"/);
  });

  it("passing gate + unreachable panel -> escalate (a closed gate), never silent-accept", () => {
    const enoent = () => {
      const e = new Error("ENOENT");
      e.code = "ENOENT";
      throw e;
    };
    const g = applyLocalPanel(passing(), runOffloadPanel(SUP, { exec: enoent }));
    assert.equal(g.pass, false);
    assert.equal(g.verdict, "escalate");
    assert.equal(g.reason, "local_panel_unreachable");
  });

  it("blocking gate + panel disagrees -> STILL blocking (floor dominates; panel cannot override)", () => {
    const blocked = { verdict: "refuse", pass: false, blocking: true, advisory: false, citations: [] };
    const g = applyLocalPanel(blocked, runOffloadPanel(SUP, { exec: offloadExecReturning("supported") }));
    assert.equal(g.blocking, true);
    assert.equal(g.verdict, "refuse");
  });

  it("never loosens: panel cannot turn a non-pass into a pass", () => {
    const advisory = { verdict: "revise", pass: false, blocking: false, advisory: true, citations: [] };
    const g = applyLocalPanel(advisory, runOffloadPanel(SUP, { exec: offloadExecReturning("supported") }));
    assert.equal(g.pass, false);
    assert.equal(g.verdict, "revise");
  });
});

// ── runCitationGate end-to-end (both prism + offload execs injected) ────────────────────────────

describe("runCitationGate with --local-panel", () => {
  it("prism accept + panel supported -> still accept; receipt records the seat models (PIN_PER_STEP)", () => {
    const r = runCitationGate(ONE, {
      exec: prismExec(prismSupported()),
      localPanel: true,
      offloadExec: offloadExecReturning("supported"),
    });
    assert.equal(r.pass, true);
    assert.equal(r.verdict, "accept");
    assert.deepEqual(r.receipt.local_panel.seats, ["qwen3-4b", "qwen3-14b", "mistral-nemo-12b"]);
    assert.equal(r.receipt.local_panel.disagreements.length, 0);
    assert.equal(exitCodeFor(r), 0);
  });

  it("panel judges against prism's FULL abstract, not just the span (Move #2 wiring)", () => {
    let seenEvidence = "";
    const capture = (_cmd, args) => {
      const i = args.indexOf("--evidence");
      seenEvidence = i >= 0 ? args[i + 1] : "";
      return { status: 0, stdout: JSON.stringify({ verdict: "supported", mode: "panel", seats: [] }), stderr: "" };
    };
    const r = runCitationGate(ONE, {
      exec: prismExec(prismSupported()),
      localPanel: true,
      offloadExec: capture,
    });
    assert.equal(r.pass, true);
    // The evidence the panel saw carries prism's full retrieved abstract — a phrase that appears in
    // source_abstract but NOT in supporting_span proves the abstract (not the span) was used.
    assert.match(seenEvidence, /pairs the LLM with external sound critics/);
  });

  it("prism accept + panel refuted -> gate DOWNGRADED to escalate (exit 30)", () => {
    const r = runCitationGate(ONE, {
      exec: prismExec(prismSupported()),
      localPanel: true,
      offloadExec: offloadExecReturning("refuted"),
    });
    assert.equal(r.pass, false);
    assert.equal(r.verdict, "escalate");
    assert.equal(r.reason, "local_panel_disagreement");
    assert.equal(r.receipt.local_panel.disagreements.length, 1);
    assert.equal(exitCodeFor(r), 30);
  });

  it("localPanel off -> panel never runs (offload exec not called), receipt.local_panel is null", () => {
    let called = false;
    const r = runCitationGate(ONE, {
      exec: prismExec(prismSupported()),
      localPanel: false,
      offloadExec: () => {
        called = true;
        return { status: 0, stdout: "{}", stderr: "" };
      },
    });
    assert.equal(called, false);
    assert.equal(r.pass, true);
    assert.equal(r.receipt.local_panel, null);
  });

  it("prism BLOCKING + localPanel on -> panel skipped (dispatch already rejected), floor stands", () => {
    let called = false;
    const r = runCitationGate(ONE, {
      exec: prismExec(
        prismSupported({
          verdict: "refuse",
          citation_results: [{ citation_id: "c1", identifier: "arXiv:2401.99999", existence: "fabricated", verdict: "refuse", action: "DROP", detail: "no record" }],
        }),
      ),
      localPanel: true,
      offloadExec: () => {
        called = true;
        return { status: 0, stdout: "{}", stderr: "" };
      },
    });
    assert.equal(called, false); // a fabricated citation rejects the dispatch wholesale — no second seat
    assert.equal(r.blocking, true);
    assert.equal(r.receipt.local_panel, null);
  });

  // Regression for the "local_panel always null on real dispatches" bug: a realistic dispatch mixes
  // supported + not_addressed citations, so the OVERALL verdict is `escalate` (not a clean accept).
  // The second seat must STILL run on the supported subset — that is the whole point of
  // EXTERNAL_VERIFIER — and record its seats in the receipt. Before the fix it was gated on
  // `gate.pass`, so it never ran here and `receipt.local_panel` was null.
  it("prism ESCALATE (mixed supported + not_addressed) -> panel STILL runs on the supported subset", () => {
    const TWO =
      "1. **Autoregressive LLMs cannot self-verify.** Kambhampati et al. 2024 (arXiv:2402.01817).\n\n" +
      "2. **Task arithmetic edits a model by adding task vectors.** Ilharco et al. 2022 (arXiv:2212.04089).";
    const mixed = {
      verdict: "escalate",
      confidence: 1.0,
      retryable: false,
      lens_results: [],
      pairwise_rho: {},
      citation_results: [
        {
          citation_id: "c1",
          identifier: "arXiv:2402.01817",
          existence: "resolved",
          finding_match: "supported",
          verdict: "accept",
          action: "OK",
          detail: "source supports the claim",
          source_title: "LLMs Can't Plan, But Can Help Planning in LLM-Modulo Frameworks",
          source_abstract: "We argue that autoregressive LLMs cannot self-verify; the LLM-Modulo framework pairs the LLM with external sound critics.",
          supporting_span: "We argue LLMs cannot self-verify their own outputs.",
        },
        {
          citation_id: "c2",
          identifier: "arXiv:2212.04089",
          existence: "resolved",
          finding_match: "not_addressed",
          verdict: "escalate",
          action: "RETRIEVE FULL TEXT",
          detail: "claim is not addressed in the title+abstract",
          source_title: "Editing Models with Task Arithmetic",
          source_abstract: "We present a paradigm for steering neural network behavior via task vectors.",
        },
      ],
      receipt: { id: "prism-mixed", signature: "deadbeef", retrieval_pins: [] },
    };
    let called = 0;
    const offload = (cmd, args, opts) => {
      called += 1;
      return offloadExecReturning("supported")(cmd, args, opts);
    };
    const r = runCitationGate(TWO, { exec: prismExec(mixed), localPanel: true, offloadExec: offload });

    // Overall verdict stays escalate (never loosened by the panel)...
    assert.equal(r.pass, false);
    assert.equal(r.verdict, "escalate");
    assert.equal(exitCodeFor(r), 30);
    // ...but the second seat RAN — once, on the single supported citation — and is in the receipt.
    assert.equal(called, 1);
    assert.notEqual(r.receipt.local_panel, null);
    assert.equal(r.receipt.local_panel.checked, 1);
    assert.deepEqual(r.receipt.local_panel.seats, ["qwen3-4b", "qwen3-14b", "mistral-nemo-12b"]);
    assert.equal(r.receipt.local_panel.disagreements.length, 0);
  });

  it("prism ESCALATE + panel DISAGREES on a supported citation -> disagreement recorded (verdict stays escalate)", () => {
    const TWO =
      "1. **Autoregressive LLMs cannot self-verify.** Kambhampati et al. 2024 (arXiv:2402.01817).\n\n" +
      "2. **Task arithmetic edits a model by adding task vectors.** Ilharco et al. 2022 (arXiv:2212.04089).";
    const mixed = {
      verdict: "escalate",
      confidence: 1.0,
      retryable: false,
      lens_results: [],
      pairwise_rho: {},
      citation_results: [
        {
          citation_id: "c1",
          identifier: "arXiv:2402.01817",
          existence: "resolved",
          finding_match: "supported",
          verdict: "accept",
          action: "OK",
          detail: "source supports the claim",
          source_title: "T",
          source_abstract: "A real abstract that the panel will judge against.",
          supporting_span: "span",
        },
        {
          citation_id: "c2",
          identifier: "arXiv:2212.04089",
          existence: "resolved",
          finding_match: "not_addressed",
          verdict: "escalate",
          action: "RETRIEVE FULL TEXT",
          detail: "claim is not addressed in the title+abstract",
          source_title: "T2",
          source_abstract: "Another abstract.",
        },
      ],
      receipt: { id: "prism-mixed2", signature: "deadbeef", retrieval_pins: [] },
    };
    const r = runCitationGate(TWO, {
      exec: prismExec(mixed),
      localPanel: true,
      offloadExec: offloadExecReturning("refuted"),
    });
    assert.equal(r.verdict, "escalate"); // already escalate; panel never loosens, doesn't double-escalate
    assert.equal(r.receipt.local_panel.disagreements.length, 1);
    assert.equal(r.receipt.local_panel.disagreements[0].panel, "refuted");
  });
});
