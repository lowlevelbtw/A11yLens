# Changelog

## [1.0.0] - 2026-12-15

### Added
- Local-first accessibility and four-pillar AI-agent usability (`READ`, `INSPECT`, `GATHER`, `USE`) regression CLI for Node.js 22+ / 26 LTS.
- Deterministic JSON, zero-JS strict-CSP HTML, and OASIS SARIF 2.1.0 report emitters, plus opt-in failure screenshots and recursive `--watch` mode.
- Conservative hybrid baseline matcher (`hybrid-v1`) detecting regressions, severity escalations, scope changes, and route drift without silently auto-resolving unscanned pages or disabled rules.
- Governance & release artifacts: `SBOM.spdx.json`, `THIRD_PARTY_NOTICES.md`, `SECURITY.md`, `docs/ARCHITECTURE.md`, `docs/PROVENANCE_AND_ORIGINALITY.md`, `.gitignore`, and `prepack` npm build hook.

### Security
- Hardened local-only isolation (HTTP/HTTPS routing, scheme-coupled WebSocket isolation, Chromium `--host-resolver-rules`, and non-configurable `Worker`/`SharedWorker` + `.prototype.constructor` guards).
- Isolated `axe-core` execution via CDP Isolated World (`Page.createIsolatedWorld` + `Runtime.evaluate`) resistant to `window.axe` and `window.Function` tampering.
- Unified atomic file writer (`writeFileAtomic`) with full ancestor-symlink validation (`assertNoSymlinkAncestors`) across JSON, HTML, SARIF, baseline, `init`, and screenshot paths.
- Enforced UTF-8 byte-length JSON-LD caps (`262,144` bytes), DOM/origin DoS bounds, `Object.hasOwn` prototype guards, `data:` redirect rejection, and `GITHUB_STEP_SUMMARY` Markdown cell sanitization.

### Remediation Candidate 2 (LOOP-16–LOOP-23)
- **Baseline accuracy (`LOOP-16`):** Baseline violations that transition to `incomplete` in a subsequent scan are now marked `ambiguous` (`moved-to-incomplete-requires-manual-review`, `REVIEW_INDETERMINATE`) instead of falsely resolved, without masking confirmed new or escalated regressions.
- **Redirect isolation (`LOOP-17`):** Added CDP `Fetch.enable` Response-stage interception in `src/scan.ts` to abort cross-origin HTTP redirect hops (`301`/`302`/`303`/`307`/`308`) before Chromium connects to the `Location` target, while preserving same-origin redirects and cookies.
- **CLI & config strictness (`LOOP-18`, `LOOP-19`):** Shared `validateOutputPathCollisions` between config parsing and CLI `--sarif` overrides (including `screenshots` directory collisions); rejected numeric strings in viewport objects, non-string page `id`/`label`, explicit `null` output paths, and non-string `origin`/`dir`.
- **SARIF filename identity (`LOOP-20`):** Separated multi-pass traversal detection from single-pass canonical emission in `normalizeSarifArtifactUri` so distinct filenames (`/%2520.html` vs `/%20.html`) remain distinguishable while preserving traversal defense.
- **Docs & hygiene (`LOOP-22`, `LOOP-23`):** Aligned `README.md`, `SECURITY.md`, `.gitignore`, and `docs/PROVENANCE_AND_ORIGINALITY.md` (removed unsafe bare `npx a11ylens` public-registry advice, documented Chromium sandbox default, artifact sensitivity, SARIF route-path semantics, and Linux x64 lockfile verification scope).

### Release Candidate 3 (Residual LOOP-17 Fail-Closed Closure)
- **Fail-closed redirect protection (`LOOP-17`):** `src/scan.ts` now requires successful CDP `newCDPSession()` and `Fetch.enable` initialization before `page.goto()` in production scans (and any injected context exposing `newCDPSession()`), failing closed with `ScanError('BROWSER_LAUNCH_FAILED')` and cleaning up resources if initialization fails or unexpected CDP response-handling errors occur.
- **Regression coverage:** Added unit regression tests asserting `page.goto()` is never invoked on `newCDPSession()` or `Fetch.enable` failure, and extended the live Chromium redirect integration test to cover `301`, `302`, `303`, `307`, `308`, multi-hop `301→308` chains, and same-origin `Set-Cookie` preservation (`79/79` tests total).

### Release Candidate 4 (Residual LOOP-17 Late CDP Command Failure Closure)
- **Lifecycle-wide terminal CDP failure handling (`LOOP-17`):** Unexpected `Fetch.failRequest` and `Fetch.continueResponse` rejections in `src/scan.ts` are now terminal across the entire page scan lifecycle (navigation, selector wait, `axe-core` evaluation, normalization, and screenshots), promptly closing the affected context, draining in-flight CDP command handlers before scan completion so pending handlers cannot race a successful result, and distinguishing expected teardown cancellation from mid-scan security failures.
- **Regression coverage:** Added deterministic unit regression tests for late `Fetch.failRequest` and `Fetch.continueResponse` failures during `axe-core` execution, delayed pending CDP command rejection racing scan completion, and expected teardown cancellation (`80/80` tests total).

### Release packaging verification (LOOP-22)
- Regenerated the complete optional TypeScript platform inventory using npm 11 in isolated hosted CI; retained existing dependency versions and integrity values, and aligned the SPDX SBOM and third-party notices.
- CI matrix jobs now report independently (`fail-fast: false`). Native macOS and Windows execution remains unverified.
