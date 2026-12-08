# Contributing to Role OS

Thank you for your interest in contributing to Role OS.

## Development Setup

Prerequisites:
- **Node.js** `>=18.0.0` (tested on Node 18 and Node 22 in CI)
- **Python 3.12** (standard library only; required for `tools/token-budget-dataset` and `tools/conformance-dataset` test suites)

Install dependencies and run the full verification suite:

```bash
npm ci
npm test
npm run verify
```

To run the Python self-tests:

```bash
python tools/token-budget-dataset/test_harvester.py
python tools/conformance-dataset/test_certify_ship_stamp.py
python tools/conformance-dataset/test_empty_write_gate.py
```

To verify repository boundary mappings:

```bash
npx --yes @dogfood-lab/atlas@1.28.0 check
```

To preview or build the documentation site in `site/`:

```bash
cd site
npm ci
npm run build
```

## Engineering Standards

- **Zero runtime dependencies:** The published CLI (`bin/`, `src/`, `starter-pack/`) has no third-party runtime dependencies; keep external packages in `devDependencies` only when needed for testing.
- **Boundary safety:** Validate inputs at module and CLI boundaries, avoid prototype-key collisions on dynamic lookups, guard against non-finite numbers, and fail closed on security gates.
- **Tests and coverage:** Include unit or property-based (`fast-check`) tests covering new behavior, edge cases, and failure modes. CI enforces >= 90% project and patch line coverage via Codecov.
- **Boundary map:** If you add or move top-level directories or modules, update `atlas/` (`atlas make`) so `atlas check` stays green.
- **No secrets or personal paths:** Never commit credentials, tokens, home directory paths, or unredacted operational transcripts.

## Pull Request Process

1. Open an issue or discuss substantial architectural changes before implementing them.
2. Create a focused branch from `main` with clear, atomic commits.
3. Ensure `npm test`, `npm run verify`, Python tests, and `atlas check` pass cleanly.
4. Submit a pull request describing the change, invariants preserved, and verification performed.

## Security Issues

Do **not** open a public issue for security vulnerabilities. Please report them privately as described in [SECURITY.md](SECURITY.md).
