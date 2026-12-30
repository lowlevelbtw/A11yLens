<p align="center">
  <img src="assets/a11ylens-hero.webp" alt="An optical lens bringing a sequence of interface elements into focus" width="760">
</p>

<h1 align="center">A11yLens</h1>

<p align="center"><strong>Find accessibility regressions before they reach users.</strong></p>

<p align="center">A local CLI for web accessibility and AI-agent usability checks.</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#agent-usability">Agent usability</a> ·
  <a href="#regression-testing">CI and baselines</a> ·
  <a href="https://github.com/lowlevelbtw/A11yLens/actions">CI</a>
</p>

---

A missing label or an ambiguous control can slip through a visual review.
A11yLens scans local pages with axe-core and Playwright, reports HTML and JSON
findings, and compares later scans against a reviewed baseline. SARIF and
screenshots are optional. No external AI calls or telemetry.

Automated checks complement human accessibility testing. A page that needs
manual review is not a clean page.

<a id="overview"></a>
<a id="catch-regressions-before-merging"></a>

## Quick start

Use Node.js 22 or 26 on Linux x64.

```bash
git clone https://github.com/lowlevelbtw/A11yLens.git
cd A11yLens
npm ci
npx --no-install playwright install chromium --only-shell
npm run build
npm run scan -- --dir ./fixtures
```

Open `a11ylens-report/report.html`. The sample pages have intentional violations, so a blocking result is expected.

To scan your own local app:

```bash
npm run scan -- --origin http://localhost:3000
```

> Build from this repository. The public npm package called `a11ylens` is unrelated.

## Agent usability

The scan checks four things that help agents interact with pages:

- **Read:** headings, landmarks and page titles
- **Inspect:** element locators
- **Gather:** links, tables and metadata
- **Use:** labels and control names

These are heuristics; the scan does not execute an agent.

## Regression testing

Save a reviewed baseline, then compare later scans to detect new findings.

Use [the baseline guide](https://github.com/lowlevelbtw/A11yLens/blob/main/docs/USAGE.md#regression-testing) to set it up in CI.

A11yLens checks trusted local pages. It cannot prove WCAG compliance or replace manual testing.

## Learn more

- [Usage, CLI and CI](https://github.com/lowlevelbtw/A11yLens/blob/main/docs/USAGE.md)
- [Architecture](https://github.com/lowlevelbtw/A11yLens/blob/main/docs/ARCHITECTURE.md)
- [Security](SECURITY.md)

[MIT License](LICENSE)
