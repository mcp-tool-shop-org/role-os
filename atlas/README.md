# role-os: how it works

Mapped at 2026-12-30 from commit 1216949 by Atlas 1.28.0.

## What this is

15 parts, mostly JavaScript (182 files), Python (30), TypeScript (3), Astro (2), CSS (2) and HTML (2). Work enters through 5 doors; the busiest is CI, which reaches 5 parts. It publishes to npm. It deploys a site to GitHub Pages. People run roleos.

## What changed since 2026-12-29 (b41c45e)

- CI's push trigger now also names `eslint.config.js`, `main`, `site/**` and `tsconfig.json` and no longer names `site/astro.config.mjs`, `site/package-lock.json` and `site/package.json`.
- CI now also runs site/astro.config.mjs, site/src/, test/cli-args.test.mjs and 5 more.
- CI now also checks bin/, src/ and test/.
- And 2 more changes to doors.
- .claude/hooks*.warned is now written by src/hook-utils.mjs.
- .claude/hooks/session-state.json is now written by src/hook-utils.mjs.
- .claude/ is now also read by eslint.config.js.
- And 18 more new writers and readers of places.
- In src/specialist-cmd.mjs, `specialistCommand` gained a step, `parseCliArgs`, before `loadRegistry`.
- In src/specialist-cmd.mjs, `specialistCommand` gained a step, `validateBackendUrl`, before `saveRegistry`.
- In src/specialist-cmd.mjs, `specialistCommand` lost a step, `loadRegistry`.
- And 4 more changes to the order of work.
- 10 files added and 79 changed content, across 8 parts.

## What comes in

1. **CI.** On a pull request; on a push to main touching 14 paths; or by hand. Runs bin/roleos.mjs, tools/conformance-dataset/test_certify_ship_stamp.py, tools/conformance-dataset/test_empty_write_gate.py and 87 more; checks bin/, src/ and test/.
2. **Release.** When a release is published; or by hand. Runs bin/roleos.mjs, test/artifacts-cmd.test.mjs, test/artifacts.test.mjs and 80 more; checks bin/, src/ and test/.
3. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
4. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`47 17 * * 3`), Wednesday at 17:47 UTC; or by hand. Runs no file this map can see.
5. **roleos** (a command people run). Runs bin/roleos.mjs.

## What happens through CI

1. The workflow runs bin/roleos.mjs in bin, site/astro.config.mjs and site/src/ in the site, 82 files in test, and 4 files in tools; it checks bin/ in bin, src/ in src and test/ in test.
2. It writes to .claude/calibration and .claude/hooks/session-state.json, which are not tracked.
3. It uploads coverage to Codecov.

## Who reads the results

CI writes only to .claude/calibration and .claude/hooks/session-state.json, which are not tracked.

## The other doors

**Release** runs bin/roleos.mjs, test/artifacts-cmd.test.mjs, test/artifacts.test.mjs and 80 more, checks bin/, src/ and test/, writes to .claude/calibration and .claude/hooks/session-state.json, which are not tracked, and publishes to npm on a release event.

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**roleos** (a command people run) runs bin/roleos.mjs, reaches src, and writes to .claude/calibration and .claude/hooks/session-state.json, which are not tracked.

## What breaks what

- **src** is imported by 4 parts (.claude, bin, dossier, tools), and by 1 more only from tests; it sits on the path of 3 doors.
- **bin** is imported by no other part and sits on the path of 3 doors.
- **the site** is imported by no other part and sits on the path of 2 doors.
- **test** is imported by no other part and sits on the path of 2 doors.
- **dossier/aptitude-tuned.json** is written by dossier and read by dossier; a hand edit reaches every reader.
- **dossier/portraits/briefs/** is written by dossier and read by dossier; a hand edit reaches every reader.

## What tends to change together

No two source files changed together often enough to name.

Window: 180 days; a pair counts from 3 shared commits, since 0 source files reach 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

- **dossier** is imported by no test.

bin is touched by tests only through a spawn: a test runs its files as a child process.

## Written but never read

Every written place has a reader.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

- **.claude/role-os/tool-contracts.json** is written by tools/conformance-dataset/live-tools/build_live_contracts.mjs.
- **dossier/aptitude-tuned.json** is written by dossier/apply-tuning-fixes.mjs and dossier/tune-aptitudes.mjs.
- **dossier/data.js** is written by dossier/build-gallery.mjs.
- **dossier/portraits/briefs/** is written by dossier/portraits/write-prompt.mjs.
- **dossier/portraits/web/** is written by dossier/optimize-portraits.py.
- **tools/conformance-dataset/** holds files written by tools/conformance-dataset/build_conformance_dataset.py and tools/conformance-dataset/build_tool_constraints.mjs.
- **tools/conformance-dataset/corpus_l4.json** is written by tools/conformance-dataset/author_l4.py.
- **tools/conformance-dataset/corpus_tools.json** has a block written by tools/conformance-dataset/merge_corpus.py.
- **tools/conformance-dataset/live-tools/corpus.json** is written by tools/conformance-dataset/live-tools/prep_inputs.mjs.
- **tools/conformance-dataset/live-tools/raw.json** is written by tools/conformance-dataset/live-tools/prep_inputs.mjs.

## Hand-authored

People write .github/, design/, examples/, the repository root, site/, specs/ and starter-pack/. The data in .role-os/ and assets/ is written by no code this map names; 17 writes with paths built at run time may land here.

## Where to start

.github/workflows/ci.yml → bin/roleos.mjs → src/swarm-cmd.mjs → src/run.mjs → src/entry.mjs → src/mission.mjs → src/packs.mjs → src/calibration.mjs

Read those in order to follow one pull request end to end.

Beside the path, src/swarm-cmd.mjs also calls src/swarm/domain-detect.mjs, src/artifacts.mjs, src/swarm/exit-condition.mjs and src/swarm/build-gate.mjs.

## What this map cannot see

- 3 imports could not be resolved: `test/knowledge-integration.test.mjs` imports a path built at run time, 3 times.
- 17 writes and 18 reads use paths built at run time and are not named here.
- 5 writes go to places this repository does not track, so they are not listed as generated.
- 54 writes and 111 reads go to a path their caller passes, not to this repository.
- 21 writes and 73 reads go to the directory the command is run in, not to this repository.
- 20 writes and 29 reads go to the directory the command is run in or a path their caller passes, not to this repository.
- 8 writes and 1 read go to a temporary directory, not to this repository.
- 13 commands are built at run time and not followed, 5 of them in tests.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
