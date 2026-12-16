# A11yLens Architecture & Decision Records

## Module Overview

A11yLens uses a minimal, flat TypeScript/ESM architecture (`src/`, 10 modules, zero internal framework wrappers):

| Module | Responsibility |
| :--- | :--- |
| `src/cli.ts` | Argument parsing, `init`/`scan`/`baseline` commands, `--watch` loop, exit codes (`0`/`1`/`2`), and `GITHUB_STEP_SUMMARY` output. |
| `src/config.ts` | Config validation, loopback origin & page path validation, canonical containment, `assertNoSymlinkAncestors`, and `writeFileAtomic`. |
| `src/scan.ts` | Local static server (with dotfile/symlink denial), Playwright Chromium lifecycle, network/WebSocket/Worker isolation, CDP isolated `axe-core` execution, and DOM extraction. |
| `src/agent.ts` | Four-pillar AI-agent usability heuristics (`READ`, `INSPECT`, `GATHER`, `USE`), W3C CSSOM-escaped locator hints, and UTF-8 JSON-LD validation. |
| `src/normalize.ts` | Deterministic report normalization, `scanScope` preservation, and stable JSON serialization. |
| `src/baseline.ts` | Hybrid baseline schema validation (`hybrid-v1`), conservative regression/escalation matching, and unified baseline file writing. |
| `src/guidance.ts` | Curated remediation guidance for high-frequency WCAG/axe rules with `Object.hasOwn` lookup safety. |
| `src/report.ts` | Zero-JS, strict-CSP interactive HTML report renderer with CSS-only impact filtering and escaped/sanitized output. |
| `src/sarif.ts` | OASIS SARIF 2.1.0 serializer with traversal-safe artifact URIs and sanitized `helpUri` links. |
| `src/version.ts` | Application version constant synchronized with `package.json`. |

## Data Flow

`CLI args / .a11ylens.json` → `config.ts (validate & contain)` → `scan.ts (local server + isolated Chromium + CDP axe-core + DOM extraction)` → `agent.ts & normalize.ts` → `baseline.ts (optional conservative diff)` → `report.ts / sarif.ts / cli.ts (unified writeFileAtomic)`.

## Architecture Decision Records (ADRs)

### ADR-001: Local-Only Loopback & Worker Isolation
- **Context:** Local accessibility scans must not exfiltrate page data or fail nondeterministically on external CDNs.
- **Selected Approach:** Restrict origins to loopback (`localhost`, `127.0.0.1`, `::1`), abort external HTTP/HTTPS routes, enforce scheme-coupled WebSocket routing, apply Chromium `--host-resolver-rules`, and wrap `Worker`/`SharedWorker` (including `.prototype.constructor`) via non-configurable `addInitScript` guards.
- **Trade-offs & Risks:** Blocks external subresources by design; does not attempt to isolate WebRTC, WebTransport, or browser-engine zero-days (documented in `SECURITY.md`).
- **Verification:** Real-Chromium integration tests #9 and #10 + 12-vector adversarial red-team matrix (`0` HTTP / `0` WS upgrades).

### ADR-002: CDP Isolated World for `axe-core` Execution
- **Context:** Hostile or unusual pages can freeze `window.axe` or override `window.Function`, breaking main-world script injection or spoofing clean results.
- **Selected Approach:** Execute `axe-core` in a V8 CDP Isolated World (`Page.createIsolatedWorld` + `Runtime.evaluate`), and run DOM-only `agentReadiness` extraction with `skipAxe = true` so `axe-core` runs once and never relies on main-world `window.Function`.
- **Trade-offs & Risks:** Falls back gracefully to main-world evaluation if a custom mock `Page` lacks `newCDPSession`.
- **Verification:** Integration tests #9 and #10 verify real `image-alt` detection and intact `agentReadiness` under frozen `window.axe` + overridden `window.Function`.

### ADR-003: Unified Atomic File Writer with Ancestor-Symlink Validation
- **Context:** Direct file writes risk partial/corrupt files on crash and symlink escapes through nested parent directories.
- **Selected Approach:** Route all report, baseline, and `init` writers through `writeFileAtomic()` (`src/config.ts`), walking every ancestor via `lstatSync` (`assertNoSymlinkAncestors`) before `mkdir`, after `mkdir`, and before atomic `rename`.
- **Trade-offs & Risks:** Skips macOS OS-level root symlinks (`/tmp`, `/var`, `/etc`) on `darwin` to preserve `os.tmpdir()` compatibility.
- **Verification:** Unit tests #51, #55, #56 and 15-case filesystem challenger audit.

### ADR-004: Conservative Hybrid Baseline Matching
- **Context:** Naive count-only baselines hide severity escalations and falsely mark removed pages or disabled rules as "fixed."
- **Selected Approach:** Match findings via stable attributes + DOM shape keys (`hybrid-v1`), surface unscanned pages as `not-scanned`, and mark scope/path/rule-enablement changes as `REVIEW_INDETERMINATE`.
- **Trade-offs & Risks:** Produces `REVIEW` prompts when scan scope changes rather than silently clearing regressions.
- **Verification:** Unit tests #6–#8, #14–#16, #22, #31–#33, #38, #44.
