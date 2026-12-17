<h1 align="center">A11yLens</h1>

<p align="center">
  <strong>See accessibility issues. Understand agent usability. Prevent regressions.</strong>
</p>

<p align="center">
  A local-first testing CLI for web interfaces used by people and AI agents.
</p>

<p align="center">
  <a href="https://github.com/lowlevelbtw/A11yLens/actions/workflows/a11ylens.yml"><img src="https://github.com/lowlevelbtw/A11yLens/actions/workflows/a11ylens.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/Node.js-22%20%7C%2026-339933?style=flat-square" alt="Node.js 22 and 26 CI matrix">
  <img src="https://img.shields.io/badge/local--first-no%20telemetry-555?style=flat-square" alt="Local-first, no telemetry">
  <img src="https://img.shields.io/badge/source-v1.0.0-555?style=flat-square" alt="Source version 1.0.0">
</p>

---

## What is A11yLens?

A11yLens scans local web pages, identifies automated accessibility findings, examines DOM signals that affect AI-agent usability, and compares results against a reviewed baseline.

It is designed for frontend developers and teams who want actionable feedback before deployment, without sending page content to an external scanning service or language model.

Built with TypeScript, Node.js, Playwright Chromium and [axe-core](https://github.com/dequelabs/axe-core), it runs against static HTML directories or loopback development servers.

**A11yLens is a CLI, not an agent runtime or a WCAG certification tool.**

## What it does

| Capability | What you get |
| --- | --- |
| Accessibility scanning | Automated axe-core findings, impact levels, affected elements and remediation guidance for supported rules. |
| Agent usability | Four-pillar DOM inspection covering structure, locators, information and controls. |
| Regression detection | Conservative comparison against a saved baseline, including new findings and severity escalations. |
| Reporting | JSON, self-contained zero-JavaScript HTML reports, optional SARIF 2.1.0 and failure screenshots. |
| Development workflow | Configured page scans, viewport and color-scheme selection, and static-directory watch mode. |
| CI integration | Configurable impact thresholds, predictable exit codes and GitHub step summaries. |

## Quick start

The source is available on GitHub. The currently verified environment is **Linux x64 with Node.js 22 or 26**.

> [!IMPORTANT]
> The unscoped `a11ylens` name on npm belongs to an unrelated project. Do not run bare `npx a11ylens` or install that registry package. Use the checkout or a locally built tarball until an official package namespace is announced.

### 1. Build from source

```bash
git clone https://github.com/lowlevelbtw/A11yLens.git
cd A11yLens
npm ci
npx --no-install playwright install chromium --only-shell
npm run build
```

If Chromium requires additional operating-system libraries, consult the [Playwright browser installation guide](https://playwright.dev/docs/browsers).

### 2. Scan the included examples

```bash
node dist/src/cli.js scan --config .a11ylens.example.json
```

The example includes a page with intentional violations. A nonzero accessibility-gate exit code is expected for failing examples.

Open the generated `a11ylens-report/report.html` in a browser to explore the findings, or inspect `a11ylens-report/report.json` for structured results.

### 3. Scan your own project

For a static directory or a running local development server:

```bash
node dist/src/cli.js scan --dir ./fixtures --json
node dist/src/cli.js scan --origin http://localhost:3000 --viewport=375x812 --color-scheme=dark
```

Replace the example directory or origin with your own. Origins must be local loopback HTTP(S) addresses.

To use the CLI in another checkout, build a local package with `npm pack`, install the resulting tarball using its filesystem path, and invoke the installed binary with `npx --no-install a11ylens`. Install Chromium in that environment as required.

## How it works

```mermaid
flowchart TD
    A[Static directory or loopback server] --> B[Validate configuration and paths]
    B --> C[Scan with Playwright Chromium]
    C --> D[axe-core accessibility checks]
    C --> E[Four-pillar DOM inspection]
    D --> F[Normalize findings]
    E --> F
    F --> G[Compare reviewed baseline if present]
    G --> H[Reports and CI gate]
    H --> I[Review, fix and rescan]
    I --> A
```

A11yLens separates automated accessibility findings from agent-readiness heuristics. A clean result in either does not establish that a real user or agent can complete every task.

## Four pillars of agent usability

A11yLens examines the rendered light DOM using its documented `dom-heuristic-v1` naming and inspection method.

| Pillar | Question | Example signals |
| --- | --- | --- |
| **READ** | Can the primary content be understood? | Document title, language, main landmark and heading hierarchy. |
| **INSPECT** | Can interactive elements be identified reliably? | Unique attribute locators and ambiguous selectors. |
| **GATHER** | Can useful information be extracted? | Structured metadata, JSON-LD, table headers and descriptive links. |
| **USE** | Can controls be understood and distinguished? | Accessible-name heuristics, input labels and duplicate control names. |

These signals are diagnostic. They do not execute an autonomous agent, calculate full W3C accessible names or prove successful real-world interaction.

## Configure and run

Create a starter configuration:

```bash
node dist/src/cli.js init
```

See [the example configuration](.a11ylens.example.json) for a working setup. Common settings:

| Setting | Purpose |
| --- | --- |
| `dir` or `origin` | Exactly one input: local static directory or loopback HTTP(S) origin. |
| `pages` | Page IDs, paths, optional labels, selector waits, viewport and color scheme. |
| `failOnImpact` | Select critical, serious, moderate or minor accessibility impacts for gating. |
| `viewport`, `colorScheme` | Global viewport and light/dark browser preference. |
| `maxPages`, `concurrency` | Bound page count (1–100) and concurrent scanning (1–16). |
| `navigationTimeoutMs`, `scanTimeoutMs` | Bound navigation and scan time. |
| `baselinePath`, `reportJsonPath`, `reportHtmlPath`, `reportSarifPath` | Contained output paths; conflicting paths are rejected. |
| `screenshots` | Enable optional failure screenshots. |
| `axe` | Configure rule tags, include/exclude selectors and disabled rules. |

Additional commands:

```bash
# Emit SARIF and opt into failure screenshots
node dist/src/cli.js scan --config .a11ylens.example.json --sarif a11ylens-report/report.sarif --screenshots

# Watch a static directory, including nested directories
node dist/src/cli.js scan --dir ./fixtures --watch

# Show CLI help or version
node dist/src/cli.js --help
node dist/src/cli.js --version
```

## Prevent regressions

A baseline records known findings so subsequent scans can identify meaningful changes rather than simply comparing violation counts.

Create a baseline only after reviewing the current findings:

```bash
node dist/src/cli.js baseline --config .a11ylens.json
node dist/src/cli.js scan --config .a11ylens.json
```

An existing baseline requires explicit `--force` to overwrite. Do not regenerate baselines automatically in pull-request CI; doing so can hide regressions.

The conservative `hybrid-v1` matcher distinguishes new and escalated findings from known findings, confident resolutions and uncertain comparisons. Removed pages, changed scan scope, disabled rules and findings that move to incomplete/manual review are not silently treated as fixed.

| Exit code | Meaning |
| --- | --- |
| `0` | Gate clear or review-only outcome (`CLEAR` / `REVIEW`). |
| `1` | Blocking threshold violations or baseline regressions (`BLOCKED`). |
| `2` | Configuration, browser, scanning or output error. |

**Exit code 0 does not mean the site is accessible.** Review-only outcomes still require human attention.

## Reports and CI

| Output | Use |
| --- | --- |
| HTML | Human-readable inspection, impact filtering and remediation review. |
| JSON | Structured findings for local tooling and automation. |
| SARIF 2.1.0 | Machine-readable interchange with compatible analysis tooling. |
| Failure screenshots | Optional visual context for failures. |
| GitHub step summary | Concise results in GitHub Actions. |

SARIF artifact URIs represent normalized HTTP route paths, not necessarily source-code file locations.

The repository includes a [GitHub Actions workflow](.github/workflows/a11ylens.yml) that installs pinned dependencies, builds the project, runs tests and checks the [CI fixture baseline](.a11ylens.ci.json). Adapt these checks to your project and keep baseline updates subject to review.

Generated reports and screenshots may contain DOM excerpts, accessible names and local paths. Treat them as potentially sensitive before publishing CI artifacts.

## Security and scope

A11yLens runs without telemetry or external AI calls. Its scan security model is designed for **trusted local development and CI pages**:

- Loopback-only origins and a contained local static server with symlink-escape and secret-file denial.
- HTTP(S) and WebSocket request restrictions, cross-origin redirect interception, and disabled Worker and SharedWorker execution.
- Isolated-world axe-core execution, sanitized report output and guarded file writes.

External resources are blocked during local-only scans. Pages that rely on remote fonts, scripts or styles may consequently render differently.

A11yLens is not a malware sandbox. Playwright launches Chromium with its sandbox disabled by default; WebRTC, WebTransport and browser-engine vulnerabilities are outside the claimed isolation boundary.

Automated scanning detects only a subset of accessibility issues. Use manual keyboard, screen reader and other appropriate human testing to assess accessibility and WCAG conformance.

Read the complete [security policy and threat model](SECURITY.md) before using the scanner.

## Tests and compatibility

The v1.0.0 source includes **67 unit tests and 13 real-Chromium integration tests**.

The hosted release verification passed on Linux x64 with both Node.js 22 and 26, including clean installation, TypeScript compilation, the complete test suite and the accessibility CI scan. See the [Actions history](https://github.com/lowlevelbtw/A11yLens/actions) for current results.

Native macOS and Windows execution remains unverified. A successful CI run is evidence for the tested environment, not a guarantee of compatibility on every host.

To run the checks locally after installing dependencies and Chromium:

```bash
npm run build
npm test
node dist/src/cli.js scan --config .a11ylens.ci.json
```

## Repository layout

```text
A11yLens/
├── src/                       CLI, scanner, heuristics and reporting
├── test/                      Unit and real-Chromium integration tests
├── fixtures/                  Local example pages
├── docs/                      Architecture and provenance
├── .github/workflows/         Automated verification
├── .a11ylens.example.json      Example scan configuration
├── .a11ylens.ci.json           CI scan configuration
├── SBOM.spdx.json              Dependency inventory
├── SECURITY.md                Threat model and reporting policy
└── README.md
```

Further reading: [Architecture](docs/ARCHITECTURE.md) · [Provenance](docs/PROVENANCE_AND_ORIGINALITY.md) · [Changelog](CHANGELOG.md) · [Third-party notices](THIRD_PARTY_NOTICES.md).

## Contributing

Focused bug reports and pull requests are welcome. Include the operating system, Node.js version, configuration, minimal reproduction and actual test results. Preserve regression coverage and avoid unrelated changes.

Use [GitHub Issues](https://github.com/lowlevelbtw/A11yLens/issues) for ordinary defects. Report vulnerabilities privately according to [SECURITY.md](SECURITY.md). Do not post credentials, private pages or sensitive scan outputs.

## License

A11yLens is licensed under the [MIT License](LICENSE). Dependencies retain their respective licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the [SPDX software bill of materials](SBOM.spdx.json).
