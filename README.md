<h1 align="center">A11yLens</h1>

<p align="center"><strong>Build accessible interfaces. Make regressions visible.</strong></p>

<p align="center">Local-first accessibility and AI-agent usability testing for the web.</p>

<p align="center">
  <a href="https://github.com/lowlevelbtw/A11yLens/actions/workflows/a11ylens.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/lowlevelbtw/A11yLens/a11ylens.yml?branch=main&style=flat-square&label=CI"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square"></a>
  <img alt="Node.js 22 and 26 tested in CI" src="https://img.shields.io/badge/Node.js-22%20%7C%2026-339933?style=flat-square">
  <img alt="Source version 1.0.0" src="https://img.shields.io/badge/version-1.0.0-555?style=flat-square">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#agent-usability">Agent usability</a> ·
  <a href="#regression-testing">Regression testing</a> ·
  <a href="#security-and-limitations">Security</a>
</p>

---

## Overview

A small frontend change can remove a form label, introduce an ambiguous button name or break the heading structure without anyone noticing in a visual review.

A11yLens helps you find those problems before deployment. It is an open-source command-line tool that scans local web interfaces, produces findings you can inspect, and compares them with a **reviewed baseline** so new issues are easier to spot.

- **Accessibility:** Find issues with [axe-core](https://github.com/dequelabs/axe-core) and review affected elements, impact levels and remediation guidance.
- **Agent usability:** Identify structural, naming and locator problems that can make interfaces difficult for automated agents to use.
- **Regression testing:** Compare scans with a reviewed baseline to detect new or worsened findings.
- **Reporting:** Generate HTML and JSON reports, optional SARIF output and failure screenshots.

Scans run locally using Playwright Chromium. No external AI calls or telemetry are used.

A typical use case is a pull request that changes a form. Run the same scan before and after the change, and inspect any new missing-label or ambiguous-control findings before merging. The scan helps you investigate a regression; it does not replace manual accessibility testing.

## Quick start

**Requirements:** Git, npm and Node.js 22 or 26. Linux x64 is the currently verified platform.

**Distribution:** Install from source or a local tarball. The public npm package named `a11ylens` is unrelated to this repository.

### Build

```bash
git clone https://github.com/lowlevelbtw/A11yLens.git
cd A11yLens
npm ci
npx --no-install playwright install \
  chromium --only-shell
npm run build
```

For missing browser system dependencies, see [Playwright's installation guide](https://playwright.dev/docs/browsers).

### Run your first scan

```bash
npm run scan -- --dir ./fixtures
```

Open `a11ylens-report/report.html` in your browser. The included fixtures contain intentional accessibility violations, so exit code 1 is expected when blocking issues are found.

### Scan a local application

Start your development server, then run:

```bash
npm run scan -- \
  --origin http://localhost:3000
```

Replace the port with your application's port. Only loopback HTTP(S) origins and local directories are supported.

<details>
<summary>Install the CLI in another project</summary>

Build the package from this checkout:

```bash
npm pack
```

In your application directory, install the generated tarball using its actual filesystem path:

```bash
npm install /path/to/a11ylens-1.0.0.tgz
npx --no-install playwright install \
  chromium --only-shell
```

Run the installed binary locally (Linux):

```bash
./node_modules/.bin/a11ylens scan --dir ./dist
```

Replace `./dist` with your static output directory. Do not install the unrelated registry package or use bare `npx a11ylens`.

</details>

## How it works

```mermaid
flowchart TD
    A[Local web page] --> B[Validate and scan]
    B --> C[Accessibility checks]
    B --> D[Agent usability checks]
    C --> E[Normalize findings]
    D --> E
    E --> F[Compare baseline if present]
    F --> G[Reports and CI gate]
```

Review the findings, fix the underlying issues in your application and scan again. A11yLens does not modify application source code.

## Agent usability

Four diagnostic pillars complement the accessibility scan:

| Pillar | What it examines |
| --- | --- |
| **READ** | Page title, language, landmarks and headings. |
| **INSPECT** | Unique element locators and ambiguous selectors. |
| **GATHER** | Structured metadata, table headers and descriptive links. |
| **USE** | Control names, form labels and duplicate names. |

These light-DOM heuristics (`dom-heuristic-v1`) help identify potential interaction barriers. They do not execute agents, implement the full accessible-name algorithm or guarantee successful agent interactions.

## Regression testing

Create a configuration in your checkout:

```bash
node dist/src/cli.js init
```

Edit `.a11ylens.json` to select your pages and review the initial scan before saving a baseline.

```bash
npm run scan
node dist/src/cli.js baseline
npm run scan
```

The baseline records known findings. Subsequent scans detect new violations and severity escalations. Incomplete findings and changes to scan scope are handled conservatively rather than silently counted as fixes. Each new baseline also records the effective viewport and color scheme for each page. A changed or unknown context prevents findings from being counted as resolved and requires REVIEW unless a blocking regression takes precedence. Legacy baselines without this metadata remain readable and retain their existing regression failure checks. Review and explicitly regenerate with `baseline --force` only when the intended context is confirmed.

Baseline updates require explicit `--force` when a baseline already exists. Do not regenerate baselines automatically in pull-request CI.

| Exit code | Meaning |
| --- | --- |
| `0` | Clear or review-only outcome. |
| `1` | Blocking violations or regressions. |
| `2` | Configuration, browser, scan or output error. |

An exit code of 0 is not proof of accessibility. A scan with incomplete findings reports REVIEW unless a blocking issue takes precedence. Review those findings manually.

## Configuration and CLI

Use [the example configuration](.a11ylens.example.json) as a starting point.

```bash
node dist/src/cli.js --help
```

<details>
<summary>Configuration reference</summary>

| Option | Purpose |
| --- | --- |
| `dir` / `origin` | Exactly one local scan input. |
| `pages` | IDs, paths, labels and optional selector waits, viewports or color schemes. |
| `failOnImpact` | Impact threshold selection: critical, serious, moderate, minor. |
| `viewport` | Width and height, as a string or numeric object. |
| `colorScheme` | Light or dark browser preference. |
| `maxPages` / `concurrency` | Page limit (1–100) and parallelism (1–16). |
| `navigationTimeoutMs` / `scanTimeoutMs` | Navigation and scan time limits. |
| `baselinePath` | Baseline file location. |
| `reportJsonPath` / `reportHtmlPath` / `reportSarifPath` | Report locations within the project. |
| `screenshots` | Opt-in screenshots of pages with violations. |
| `axe` | Rule tags, include/exclude selectors and disabled rules. |

Output path collisions are rejected.

</details>

<details>
<summary>Additional command examples</summary>

```bash
# Run a specific configuration
npm run scan -- \
  --config .a11ylens.example.json

# Change browser preferences
npm run scan -- --dir ./fixtures \
  --viewport=375x812 --color-scheme=dark

# Write SARIF and capture screenshots
npm run scan -- --dir ./fixtures \
  --sarif a11ylens-report/report.sarif \
  --screenshots

# Watch a static directory
npm run scan -- --dir ./fixtures --watch

# Print the installed source version
node dist/src/cli.js --version
```

</details>

## Reports and CI

| Output | Purpose |
| --- | --- |
| HTML | Inspect findings and remediation guidance. |
| JSON | Process structured scan results. |
| SARIF 2.1.0 | Exchange results with compatible analysis tools. |
| Screenshots | Review visual context for failing pages. |
| GitHub step summary | Read scan results in Actions. |

JSON and HTML reports are written by default. SARIF and screenshots are opt-in. SARIF artifact URIs identify normalized HTTP routes, not necessarily repository source files.

The included [GitHub Actions workflow](.github/workflows/a11ylens.yml) builds the project, runs tests and checks the fixture baseline. Adapt it to your application rather than copying the fixture configuration unchanged.

## Security and limitations

A11yLens is designed for **trusted local development and CI pages**.

- Local static server containment, secret-file denial, guarded output writes and report sanitization.
- HTTP(S) and WebSocket restrictions, cross-origin redirect interception, and disabled Worker and SharedWorker execution.
- External page resources are blocked during local-only scanning; this may affect rendering.

A11yLens is not a security sandbox. Chromium's sandbox is disabled by default in Playwright, and the isolation model does not cover WebRTC, WebTransport or browser-engine exploits. Do not scan hostile content.

Automated checks cannot establish WCAG conformance or replace keyboard, screen reader and human accessibility testing. Generated reports may contain sensitive page information.

See [SECURITY.md](SECURITY.md) for the complete threat model and private vulnerability reporting instructions.

## Verification

The v1.0.0 implementation includes **80 automated tests**: 67 unit tests and 13 real-Chromium integration tests.

| Environment | Hosted CI |
| --- | --- |
| Linux x64 / Node.js 22 | Passed |
| Linux x64 / Node.js 26 | Passed |
| Native macOS / Windows | Not yet verified |

Run the checks from the source checkout after installing dependencies and Chromium:

```bash
npm run build
npm test
npm run scan -- --config .a11ylens.ci.json
```

See the [live Actions history](https://github.com/lowlevelbtw/A11yLens/actions) for the latest results.

## Project resources

| Resource | Description |
| --- | --- |
| [Architecture](docs/ARCHITECTURE.md) | Design decisions and module responsibilities. |
| [Example configuration](.a11ylens.example.json) | Working fixture scan setup. |
| [Changelog](CHANGELOG.md) | Implementation and release history. |
| [Provenance](docs/PROVENANCE_AND_ORIGINALITY.md) | Source and dependency attribution. |
| [Security policy](SECURITY.md) | Threat model and vulnerability reporting. |
| [SBOM](SBOM.spdx.json) | Machine-readable dependency inventory. |

## Contributing

Focused pull requests and reproducible bug reports are welcome. Include your environment, minimal reproduction, expected behavior and actual test results.

Use [GitHub Issues](https://github.com/lowlevelbtw/A11yLens/issues) for ordinary bugs. Report vulnerabilities privately as described in the security policy. Never attach credentials or sensitive scan results.

## License

[MIT License](LICENSE). Third-party dependencies retain their respective licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
