# A11yLens

Local-first web accessibility and AI-agent usability regression CLI built with TypeScript, Node.js, Playwright Chromium, and `axe-core`.

## Workflow

`Configure → Scan → Understand → Fix → Verify → Compare → Prevent regressions`

- **Local loopback only:** Scans `localhost`, `127.0.0.1`, `::1`, or a local static directory (`dir`). External subresources are blocked by default and reported as warnings.
- **No telemetry, no external AI calls:** Deterministic local execution only.
- **Four-pillar AI Agent Usability & Inspection (`agentReadiness`):** Evaluates `READ`, `INSPECT`, `GATHER`, and `USE` signals using documented DOM heuristics alongside `axe-core` accessibility findings.
- **Honest scope:** Automated checks detect only a subset of accessibility issues and do not establish WCAG conformance or replace human testing.

## Quick Start (Node.js 22+ or 26 LTS)

```bash
npm ci
npx playwright install chromium --only-shell
npm run build
npm test
```

### CLI Commands

After running `npm run build`, invoke the CLI from this checkout with `node dist/src/cli.js <command>` (or install a local tarball via `npm pack && npm install ./a11ylens-1.0.0.tgz` and invoke `npx --no-install a11ylens <command>`).

> **npm namespace notice:** Do **not** run bare `npx a11ylens` from the public npm registry — the unscoped `a11ylens` package name on npm is owned by an unrelated project. Always run from a local checkout, local tarball, or an approved scoped package once published.

```bash
# Create a starter .a11ylens.json
node dist/src/cli.js init

# Scan using a config file
node dist/src/cli.js scan --config .a11ylens.example.json

# Zero-config directory or loopback origin scan
node dist/src/cli.js scan --dir ./fixtures --json
node dist/src/cli.js scan --origin http://localhost:3000 --viewport=375x812 --color-scheme=dark

# Emit SARIF 2.1.0 and opt-in failure screenshots
node dist/src/cli.js scan --config .a11ylens.example.json --sarif a11ylens-report/report.sarif --screenshots

# Local watch mode (static dir only; observes nested directories)
node dist/src/cli.js scan --dir ./fixtures --watch

# Explicitly create or update a reviewed baseline (never run automatically in PR CI)
node dist/src/cli.js baseline --config .a11ylens.ci.json
node dist/src/cli.js baseline --config .a11ylens.ci.json --force

# Print application version
node dist/src/cli.js --version
```

### Configuration Options

- `origin` or `dir` (exactly one required)
- `pages`: `{ id, path, label?, waitForSelector?, viewport?, colorScheme? }[]`
- `maxPages` (`1..100`), `concurrency` (`1..16`), `navigationTimeoutMs`, `scanTimeoutMs`
- `baselinePath`, `reportJsonPath`, `reportHtmlPath`, `reportSarifPath?` (contained within project directory; collisions rejected)
- `failOnImpact`: subset of `["critical", "serious", "moderate", "minor"]`
- `viewport` (`"1280x800"` or `{ width, height }`), `colorScheme` (`"light"` | `"dark"`), `screenshots` (`boolean`)
- `axe`: `{ tags?, include?, exclude?, disableRules? }`

### Exit Codes

- `0`: Gate clear or review-only (`CLEAR` / `REVIEW`)
- `1`: Threshold violations or baseline regressions detected (`BLOCKED`)
- `2`: Configuration, browser, scan, or output error

### Security Boundaries & Known Limitations

- **Network isolation & threat model:** Local-only mode blocks external HTTP/HTTPS subresources via Playwright routing, enforces origin and scheme-coupled (`http→ws` / `https→wss`) WebSocket filtering, disables non-loopback DNS resolution via Chromium `--host-resolver-rules`, intercepts cross-origin HTTP redirect responses (`301`/`302`/`303`/`307`/`308`) at the CDP `Fetch` response stage before Chromium connects to the redirect target, and unconditionally disables `Worker` and `SharedWorker` (with non-writable/non-configurable `.prototype.constructor`). Playwright launches Chromium with `chromiumSandbox: false` by default; A11yLens does not claim isolation against WebRTC, WebTransport, or browser-engine zero-day exploits and is strictly for **trusted local development and CI pages**, not untrusted malware sandboxing.
- **Static server isolation:** Loopback binding alone is not sufficient isolation; the local static server enforces canonical root containment, rejects symlink escapes, and denies dotfiles/dot-directories (`.env*`, `.npmrc`, `.git/*`, `.a11ylens*`) and private key/certificate files (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`, `id_ed25519`).
- **Conservative baseline comparison:** Unscanned baseline pages, disabled/unevaluated rules, and same-ID/different-path route drifts are never auto-resolved; they are surfaced as `REVIEW_INDETERMINATE` or `not-scanned`.
- **AI Agent Usability scope (`dom-heuristic-v1`):** Evaluates light-DOM structure, W3C CSSOM-escaped unique locators, structured metadata, and form-label heuristics (flagging placeholder-only and title-only inputs as unlabeled). It does not replace full W3C ACCName computation or human accessibility evaluation.
- **Artifact sensitivity & SARIF paths:** Generated JSON, HTML, SARIF, and failure screenshots can contain DOM excerpts, accessible names, and local paths—avoid uploading reports from sensitive pages as public CI artifacts. SARIF `artifactLocation.uri` values represent normalized HTTP route paths, not repository source-file paths.
- **Verified platform scope:** The pinned `package-lock.json` and `SBOM.spdx.json` include all optional native TypeScript platform variants. CI exercises Linux x64 on Node.js 22 and 26; native macOS and Windows execution is not yet verified.
- **Security reporting:** See `SECURITY.md` for vulnerability reporting instructions.
