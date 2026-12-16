# Security Policy

## Threat Model & Local-Only Isolation

A11yLens is designed to scan **local development and CI web pages** (`localhost`, `127.0.0.1`, `::1`, or a local static directory) without sending telemetry or making external network calls.

### Enforced Controls

1. **Loopback-Only Origin & Static Server Containment**
   - Rejects non-loopback origins, embedded credentials, non-HTTP(S) protocols, and `data:` document redirects.
   - Local static server enforces canonical root containment, rejects symlink escapes, and denies dotfiles/dot-directories (`.env*`, `.npmrc`, `.git/*`, `.a11ylens*`) and private key/certificate files (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`, `id_ed25519`).
2. **Network & Worker Isolation**
   - Playwright route interception blocks external HTTP/HTTPS subresources, and CDP `Fetch.enable` (Response stage) aborts cross-origin HTTP redirect hops (`301`/`302`/`303`/`307`/`308`) before Chromium connects to the `Location` target.
   - `context.routeWebSocket` enforces origin and scheme-coupled (`http→ws` / `https→wss`) WebSocket isolation.
   - Chromium launches with `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1`.
   - Non-configurable init-script guards unconditionally disable `Worker` and `SharedWorker` during local-only scans (including non-writable/non-configurable `Worker.prototype.constructor` and `SharedWorker.prototype.constructor`) to prevent same-origin worker scripts from opening cross-port loopback sockets or bypassing Playwright route interception.
3. **Tamper-Resistant `axe-core` Execution**
   - Runs `axe-core` inside a V8 CDP Isolated World (`Page.createIsolatedWorld` + `Runtime.evaluate`), protecting rule execution from page-side `window.axe` freezing and `window.Function` overrides, with strict-CSP fallback and payload validation.
4. **Filesystem & Report Output Hardening**
   - All JSON, HTML, SARIF, baseline, and `init` writers route through a unified `writeFileAtomic()` helper (temp file + atomic `rename` + cleanup on failure) that walks every ancestor directory via `lstatSync` (`assertNoSymlinkAncestors`) before `mkdir`, after `mkdir`, and before `rename`.
   - Failure screenshots apply the same ancestor-symlink check.
   - HTML reports enforce strict CSP, HTML escaping, impact CSS class allowlisting, `sanitizeExternalHref`, and `sanitizeRelativeAssetHref` on screenshot links (blocking `javascript:`, `data:`, `file:`, `//`, and `..`); SARIF output sanitizes `helpUri`, performs multi-pass percent-decoding to strip `..` traversal segments, and RFC 3986 percent-encodes artifact URI segments; `GITHUB_STEP_SUMMARY` sanitizes Markdown/HTML table cells and refuses symlinks (`lstatSync` + `O_NOFOLLOW`).
5. **Resource & Prototype Hardening**
   - Explicit caps on blocked-origin maps (`200` + overflow), interactive controls (`5,000`), headings (`1,000`), JSON-LD scripts (`50` scripts, max `262,144` UTF-8 bytes each), and root HTML parsing (`16,384` chars).
   - `Object.hasOwn` guards prevent `Object.prototype` key collisions in guidance and impact-rank lookups.

### Explicit Non-Goals & Residual Risks

- A11yLens does **not** claim isolation against WebRTC, WebTransport, or browser-engine zero-day exploits.
- Playwright launches Chromium with `chromiumSandbox: false` by default; A11yLens is strictly for **trusted local development and CI pages**, not an untrusted malware sandbox. Do not run it against actively hostile remote sites.
- Generated JSON, HTML, SARIF, and screenshot outputs can contain DOM snippets, accessible names, and route paths; treat them as sensitive when publishing CI artifacts.

## Reporting a Vulnerability

Please report security issues privately to the repository maintainers via GitHub Security Advisories (or direct private contact) with reproduction steps, affected file/line, and expected impact. Do not open public issues for unpatched security vulnerabilities.
