# Provenance & Originality Report

## Development Mode
- **Mode B (Existing First-Party Project Extension)** + **Mode D (Original Product with Approved Dependencies)**.
- All first-party TypeScript source files (`src/*.ts`), unit/integration tests (`test/*.ts`), HTML fixtures (`fixtures/*.html`), CI workflow (`.github/workflows/a11ylens.yml`), and documentation were independently authored for A11yLens.

## Independently Authored Components
- `src/cli.ts`, `src/config.ts`, `src/scan.ts`, `src/agent.ts`, `src/normalize.ts`, `src/baseline.ts`, `src/guidance.ts`, `src/report.ts`, `src/sarif.ts`, `src/version.ts`
- `test/unit.test.ts` (67 unit tests), `test/integration.test.ts` (13 real-Chromium integration tests)
- `fixtures/{accessible,agent-good,agent-issues,violations}.html`

## Approved External Dependencies (Not First-Party)
- Runtime: `axe-core@4.14.1` (MPL-2.0), `playwright@1.65.2` (Apache-2.0), `playwright-core@1.65.2` (Apache-2.0).
- Development: `typescript@7.0.2` (Apache-2.0), `@typescript/typescript-*` platform variants at `7.0.2` (Apache-2.0; optional development binaries, all 20 listed in the lockfile and SBOM), `@types/node@26.6.11` (MIT), `undici-types@8.9.0` (MIT).
- Complete machine-readable inventory: `SBOM.spdx.json` (SPDX 2.3) and `THIRD_PARTY_NOTICES.md`.
- Zero vendored third-party source code or bundled proprietary binaries are committed in the repository.

## Public Technical Standards Referenced
- W3C WCAG 2.x & WAI-ARIA roles/attributes (accessibility semantics)
- W3C CSSOM `CSS.escape` specification (identifier escaping in `src/agent.ts`)
- OASIS SARIF 2.1.0 specification (static analysis exchange format in `src/sarif.ts`)
- CommonMark specification (table-cell escaping for `GITHUB_STEP_SUMMARY`)

## Review Limitations
- This report documents engineering provenance and dependency inventory based on repository inspection and manifest verification. It is an engineering provenance record, **not** a formal legal opinion or intellectual-property clearance certificate.

## Platform & Lockfile Scope

- The pinned `package-lock.json` and `SBOM.spdx.json` include all 20 optional native TypeScript platform variants. The lockfile was regenerated and clean-installed on a Linux x64 Node.js 26 / npm 11 GitHub runner without changing existing dependency versions or integrity values. Native macOS and Windows execution is not yet verified. The CI matrix provides separate Node.js 22 and 26 results.
