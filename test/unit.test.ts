import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import {
  compareAgainstBaseline,
  createBaselineFromReport,
  validateBaselineDocument,
  writeBaselineFile,
  type BaselineDocument,
} from '../src/baseline.js';
import {
  buildLocatorHint,
  escapeCssAttrValue,
  escapeCssIdent,
  evaluateAgentReadiness,
  type RawAgentDomData,
} from '../src/agent.js';
import { collectWatchIgnorePaths, determineBaselineExitCode, discoverHtmlPages, formatUsage, parseCliArgs, runInit, sanitizeMarkdownTableCell, watchDirectoryRecursive } from '../src/cli.js';
import { ConfigError, loadConfigFile, parseConfig, resolveContainedOutputPath, validateOutputPathCollisions, validateLoopbackOrigin, validatePagePath, writeFileAtomic } from '../src/config.js';
import { getGuidanceForRule } from '../src/guidance.js';
import {
  AUTOMATED_ONLY_DISCLAIMER,
  SCHEMA_VERSION,
  classifyPageFindings,
  evaluateGateStatus,
  normalizePageResult,
  serializeReport,
  type RawAxeResult,
  type ScanReportOutput,
} from '../src/normalize.js';
import { APP_VERSION } from '../src/version.js';
import { escapeHtml, renderHtmlReport, sanitizeExternalHref } from '../src/report.js';
import { normalizeSarifArtifactUri, renderSarifReport } from '../src/sarif.js';
import {
  ScanError,
  buildExternalRoutePattern,
  isAllowedDocumentUrl,
  isAllowedRequestUrl,
  isAllowedWebSocketUrl,
  resolveSafeStaticFile,
  runAxeWithTimeout,
  runScan,
} from '../src/scan.js';

function makeFakeBrowser(opts: {
  gotoError?: Error;
  gotoStatus?: number;
  newContextError?: Error;
  routeError?: Error;
  newPageError?: Error;
}): Browser {
  const fakePage = {
    on: () => undefined,
    url: () => 'http://127.0.0.1:4173/index.html',
    goto: async () => {
      if (opts.gotoError) throw opts.gotoError;
      const status = opts.gotoStatus ?? 200;
      return { ok: () => status >= 200 && status < 300, status: () => status };
    },
    addScriptTag: async () => undefined,
    evaluate: async () => ({ violations: [], incomplete: [], passes: [], inapplicable: [] }),
  } as unknown as Page;

  const fakeContext = {
    route: async () => {
      if (opts.routeError) throw opts.routeError;
    },
    newPage: async () => {
      if (opts.newPageError) throw opts.newPageError;
      return fakePage;
    },
    close: async () => undefined,
  } as unknown as BrowserContext;

  return {
    version: () => 'unit-test-chromium',
    newContext: async () => {
      if (opts.newContextError) throw opts.newContextError;
      return fakeContext;
    },
    close: async () => undefined,
  } as unknown as Browser;
}

test('unit: CLI argument parser supports --config=, --version, and rejects unknown flags', () => {
  assert.deepEqual(parseCliArgs(['node', 'cli.js', 'scan', '--config=custom.json']), {
    command: 'scan',
    configPath: 'custom.json',
    help: false,
    version: false,
  });
  assert.equal(parseCliArgs(['node', 'cli.js', '--version']).version, true);
  assert.throws(() => parseCliArgs(['node', 'cli.js', '--unknown']), ConfigError);
  assert.throws(() => parseCliArgs(['node', 'cli.js', '--config']), ConfigError);
});

test('unit: config rejects remote origins, credentials, and duplicate page IDs', () => {
  assert.equal(validateLoopbackOrigin('http://127.0.0.1:4173'), 'http://127.0.0.1:4173');
  assert.equal(validateLoopbackOrigin('http://localhost:3000'), 'http://localhost:3000');
  assert.throws(() => validateLoopbackOrigin('https://example.com'), ConfigError);
  assert.throws(() => validateLoopbackOrigin('http://user:pass@localhost:3000'), ConfigError);
  assert.throws(() => validateLoopbackOrigin('file:///etc/passwd'), ConfigError);

  assert.throws(
    () =>
      parseConfig(
        {
          configVersion: 1,
          dir: './fixtures',
          pages: [
            { id: 'dup', path: '/a.html' },
            { id: 'dup', path: '/b.html' },
          ],
        },
        '/tmp'
      ),
    ConfigError
  );
});

test('unit: isAllowedRequestUrl enforces exact origin match and blocks prefix-spoofed ports', () => {
  const origin = 'http://127.0.0.1:8080';
  assert.equal(isAllowedRequestUrl('http://127.0.0.1:8080/index.html', origin), true);
  assert.equal(isAllowedRequestUrl('data:image/gif;base64,R0lGODlhAQAB', origin), true);
  assert.equal(isAllowedRequestUrl('http://127.0.0.1:80800/evil.js', origin), false);
  assert.equal(isAllowedRequestUrl('https://cdn.example.com/app.css', origin), false);
  assert.equal(isAllowedRequestUrl('not-a-url', origin), false);
});

test('unit: static directory indexes redirect safely to slash-terminated local routes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'a11ylens-directory-index-'));
  try {
    await mkdir(join(root, 'nested folder'));
    await mkdir(join(root, 'empty'));
    await writeFile(join(root, 'index.html'), '<title>Root</title>');
    const indexPath = join(root, 'nested folder', 'index.html');
    await writeFile(indexPath, '<title>Nested</title>');
    const canonicalRoot = await realpath(root);
    const location = '/nested%20folder/?theme=dark%20mode&next=%2F';
    for (const route of ['/nested%20folder', '//nested%20folder']) {
      assert.deepEqual(
        await resolveSafeStaticFile(canonicalRoot, route + '?theme=dark%20mode&next=%2F'),
        { status: 308, location }
      );
    }
    for (const route of ['/nested%20folder/', '/nested%20folder/index.html?theme=dark']) {
      assert.deepEqual(await resolveSafeStaticFile(canonicalRoot, route), {
        status: 200, filePath: await realpath(indexPath),
      });
    }
    assert.equal((await resolveSafeStaticFile(canonicalRoot, '/?theme=dark')).status, 200);
    assert.equal((await resolveSafeStaticFile(canonicalRoot, '/empty')).status, 404);
    assert.equal((await resolveSafeStaticFile(canonicalRoot, '/../outside')).status, 403);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unit: static server rejects symlinks escaping configured root directory (P2 regression)', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'a11ylens-symlink-'));
  const rootDir = join(parent, 'site');
  const outsideFile = join(parent, 'secret.txt');
  try {
    await writeFile(outsideFile, 'outside-secret', 'utf8');
    await mkdir(rootDir, { recursive: true });
    const canonicalRoot = await realpath(rootDir);
    await writeFile(join(rootDir, 'index.html'), '<h1>ok</h1>', 'utf8');
    await symlink(outsideFile, join(rootDir, 'escape.html'));

    const okRes = await resolveSafeStaticFile(canonicalRoot, '/index.html');
    assert.equal(okRes.status, 200);

    const escapeRes = await resolveSafeStaticFile(canonicalRoot, '/escape.html');
    assert.equal(escapeRes.status, 403);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('unit: normalizePageResult preserves all fields, inapplicable details, and deterministic JSON with baselineComparison', () => {
  const raw: RawAxeResult = {
    violations: [
      {
        id: 'image-alt',
        impact: 'critical',
        description: 'Images must have alternate text',
        help: 'Images must have alternate text',
        helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/image-alt',
        tags: ['wcag2a', 'wcag111'],
        nodes: [
          {
            target: ['img#hero'],
            failureSummary: 'Element does not have an alt attribute',
            html: '<img id="hero" src="hero.png">',
          },
        ],
      },
    ],
    incomplete: [],
    passes: [{ id: 'html-has-lang', nodes: [] }],
    inapplicable: [
      {
        id: 'video-caption',
        impact: null,
        description: 'Ensures <video> elements have captions',
        help: '<video> elements must have captions',
        helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/video-caption',
        nodes: [],
      },
    ],
  };

  const page = normalizePageResult(
    { id: 'home', path: '/index.html', label: 'Home' },
    raw,
    [{ origin: 'https://fonts.googleapis.com', resourceType: 'stylesheet', count: 1 }]
  );

  assert.equal(page.violationNodeCount, 1);
  assert.equal(page.inapplicableRuleCount, 1);
  assert.equal(page.inapplicable[0]?.ruleId, 'video-caption');
  assert.equal(page.blockedResources[0]?.origin, 'https://fonts.googleapis.com');

  const report: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: {
      nodeVersion: 'v26.0.0',
      playwrightVersion: '1.65.2',
      chromiumVersion: 'unit',
      axeCoreVersion: '4.14.1',
    },
    pages: [page],
  };
  const baseline = createBaselineFromReport(report);
  const diff = compareAgainstBaseline(baseline, report.pages, ['critical', 'serious']);

  const json = serializeReport(report, diff);
  const parsed = JSON.parse(json) as ScanReportOutput;
  assert.equal(parsed.schemaVersion, SCHEMA_VERSION);
  assert.match(parsed.disclaimer, /do not establish WCAG conformance/i);
  assert.equal(parsed.baselineComparison?.summary.failCount, 0);
});

test('unit: hybrid baseline matcher detects severity escalation and allows severity decrease (P1 regression)', () => {
  const baseReport: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [
      normalizePageResult(
        { id: 'home', path: '/index.html' },
        {
          violations: [
            {
              id: 'button-name',
              impact: 'minor',
              description: 'Buttons must have discernible text',
              help: 'Buttons must have discernible text',
              helpUrl: '',
              nodes: [{ target: ['button#cta'], impact: 'minor', html: '<button id="cta"></button>' }],
            },
            {
              id: 'link-name',
              impact: 'critical',
              description: 'Links must have discernible text',
              help: 'Links must have discernible text',
              helpUrl: '',
              nodes: [{ target: ['a#help'], impact: 'critical', html: '<a id="help" href="/help"></a>' }],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        }
      ),
    ],
  };

  const baseline = createBaselineFromReport(baseReport);

  const currentPage = normalizePageResult(
    { id: 'home', path: '/index.html' },
    {
      violations: [
        {
          id: 'button-name',
          impact: 'critical',
          description: 'Buttons must have discernible text',
          help: 'Buttons must have discernible text',
          helpUrl: '',
          nodes: [{ target: ['button#cta'], impact: 'critical', html: '<button id="cta"></button>' }],
        },
        {
          id: 'link-name',
          impact: 'minor',
          description: 'Links must have discernible text',
          help: 'Links must have discernible text',
          helpUrl: '',
          nodes: [{ target: ['a#help'], impact: 'minor', html: '<a id="help" href="/help"></a>' }],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );

  const diff = compareAgainstBaseline(baseline, [currentPage], ['critical', 'serious']);
  const btnGroup = diff.groups.find((g) => g.ruleId === 'button-name')!;
  const linkGroup = diff.groups.find((g) => g.ruleId === 'link-name')!;

  assert.equal(btnGroup.escalatedCount, 1);
  assert.equal(btnGroup.findings[0]?.status, 'escalated');
  assert.equal(btnGroup.findings[0]?.previousImpact, 'minor');
  assert.equal(btnGroup.ciSignal, 'FAIL_REGRESSION');

  assert.equal(linkGroup.escalatedCount, 0);
  assert.equal(linkGroup.unchangedCount, 1);
  assert.equal(linkGroup.findings[0]?.reason, 'matched-element-severity-decreased');
  assert.equal(linkGroup.ciSignal, 'PASS_NO_REGRESSION');
});

test('unit: removing a page from scan marks it not-scanned instead of resolving its violations (P1 regression)', () => {
  const baseReport: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [
      normalizePageResult(
        { id: 'home', path: '/index.html' },
        { violations: [], incomplete: [], passes: [], inapplicable: [] }
      ),
      normalizePageResult(
        { id: 'checkout', path: '/checkout.html' },
        {
          violations: [
            {
              id: 'image-alt',
              impact: 'critical',
              description: 'Images must have alternate text',
              help: 'Images must have alternate text',
              helpUrl: '',
              nodes: [{ target: ['img#card'], impact: 'critical', html: '<img id="card" src="c.png">' }],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        }
      ),
    ],
  };

  const baseline = createBaselineFromReport(baseReport);

  // Current scan only scans 'home' — 'checkout' was removed from config.
  const currentHome = normalizePageResult(
    { id: 'home', path: '/index.html' },
    { violations: [], incomplete: [], passes: [], inapplicable: [] }
  );

  const diff = compareAgainstBaseline(baseline, [currentHome], ['critical', 'serious']);
  assert.equal(diff.groups.length, 0, 'Unscanned page must not produce resolved diff groups');
  assert.equal(diff.summary.missingBaselinePageCount, 1);
  assert.deepEqual(diff.missingBaselinePages[0], {
    pageId: 'checkout',
    path: '/checkout.html',
    baselineViolationCount: 1,
    status: 'not-scanned',
  });
});

test('unit: hybrid baseline matcher handles stable IDs, duplicates 3->4, and unmatched-only severity', () => {
  const baseReport: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [
      normalizePageResult(
        { id: 'home', path: '/index.html' },
        {
          violations: [
            {
              id: 'button-name',
              impact: 'critical',
              description: 'Buttons must have discernible text',
              help: 'Buttons must have discernible text',
              helpUrl: '',
              nodes: [
                { target: ['button#save'], impact: 'serious', html: '<button id="save" class="old"></button>' },
                { target: ['button.icon:nth-child(1)'], impact: 'minor', html: '<button class="icon"></button>' },
                { target: ['button.icon:nth-child(2)'], impact: 'minor', html: '<button class="icon"></button>' },
              ],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        }
      ),
    ],
  };

  const baseline: BaselineDocument = createBaselineFromReport(baseReport);

  const currentPage = normalizePageResult(
    { id: 'home', path: '/index.html' },
    {
      violations: [
        {
          id: 'button-name',
          impact: 'critical',
          description: 'Buttons must have discernible text',
          help: 'Buttons must have discernible text',
          helpUrl: '',
          nodes: [
            { target: ['div > button#save'], impact: 'serious', html: '<button id="save" class="renamed"></button>' },
            { target: ['button.icon:nth-child(1)'], impact: 'minor', html: '<button class="icon"></button>' },
            { target: ['button.icon:nth-child(2)'], impact: 'minor', html: '<button class="icon"></button>' },
            { target: ['button.icon:nth-child(3)'], impact: 'minor', html: '<button class="icon"></button>' },
          ],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );

  const diff = compareAgainstBaseline(baseline, [currentPage], ['critical', 'serious']);
  const group = diff.groups[0]!;
  assert.equal(group.unchangedCount, 1);
  assert.equal(group.countDelta, 1);
  assert.equal(group.regressionHighestImpact, 'minor');
  assert.equal(group.ciSignal, 'WARN_REGRESSION_BELOW_THRESHOLD');
});

test('unit: guidance lookup returns curated guide for top rules and null fallback otherwise', () => {
  assert.ok(getGuidanceForRule('image-alt')?.fixPattern.includes('alt='));
  assert.equal(getGuidanceForRule('unknown-future-rule'), null);
});

test('unit: HTML report escapes untrusted HTML, blocks javascript: hrefs, and sanitizes heading IDs', () => {
  assert.equal(escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  assert.equal(sanitizeExternalHref('javascript:alert(1)'), null);
  assert.equal(
    sanitizeExternalHref('https://dequeuniversity.com/rules/axe/4.14/image-alt'),
    'https://dequeuniversity.com/rules/axe/4.14/image-alt'
  );

  const report: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [
      normalizePageResult(
        { id: 'bad id/with spaces', path: '/xss.html' },
        {
          violations: [
            {
              id: 'image-alt',
              impact: 'critical',
              description: 'desc',
              help: 'help',
              helpUrl: 'javascript:alert(1)',
              nodes: [{ target: ['img'], html: '<img src=x onerror="alert(1)">' }],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        },
        [{ origin: 'https://cdn.example.com', resourceType: 'stylesheet', count: 2 }]
      ),
    ],
  };

  const html = renderHtmlReport(report);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /External assets blocked/);
  assert.match(html, /id="page-bad-id-with-spaces-0"/);
  assert.equal(html.includes('javascript:alert(1)'), false);
  assert.equal(html.includes('<img src=x onerror="alert(1)">'), false);
  assert.equal(html.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'), true);
});

test('unit: scan timeout covers both addScriptTag and evaluate without unhandled rejections', async () => {
  const hangingInject = {
    addScriptTag: () =>
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error('closed')), 60)),
    evaluate: async () => ({ violations: [], incomplete: [], passes: [], inapplicable: [] }),
  } as unknown as Page;

  await assert.rejects(
    () => runAxeWithTimeout(hangingInject, 'unused.js', 15),
    (err: unknown) => err instanceof ScanError && err.code === 'SCAN_TIMEOUT'
  );
  await new Promise((r) => setTimeout(r, 80));
});

test('unit: browser setup and navigation failures map to structured ScanError codes', async () => {
  const cfg = parseConfig(
    { configVersion: 1, origin: 'http://127.0.0.1:4173', pages: [{ id: 'home', path: '/index.html' }] },
    '/tmp'
  );

  for (const opts of [
    { newContextError: new Error('ctx') },
    { routeError: new Error('route') },
    { newPageError: new Error('page') },
  ]) {
    await assert.rejects(
      () =>
        runScan(cfg, {
          launchBrowser: async () => makeFakeBrowser(opts),
          axeScriptPath: 'unused',
          axeCoreVersion: '4.14.1',
          playwrightVersion: '1.65.2',
        }),
      (err: unknown) => err instanceof ScanError && err.code === 'BROWSER_LAUNCH_FAILED'
    );
  }

  await assert.rejects(
    () =>
      runScan(cfg, {
        launchBrowser: async () => makeFakeBrowser({ gotoStatus: 404 }),
        axeScriptPath: 'unused',
        axeCoreVersion: '4.14.1',
        playwrightVersion: '1.65.2',
      }),
    (err: unknown) => err instanceof ScanError && err.code === 'NAVIGATION_FAILED'
  );
});

test('unit: config blocks output/baseline path traversal outside project directory', () => {
  for (const field of ['baselinePath', 'reportJsonPath', 'reportHtmlPath']) {
    assert.throws(
      () =>
        parseConfig(
          {
            configVersion: 1,
            dir: './fixtures',
            pages: [{ id: 'home', path: '/index.html' }],
            [field]: '../../../tmp/escape.json',
          },
          '/tmp/project'
        ),
      ConfigError
    );
  }
});

test('unit: validateBaselineDocument rejects malformed nested page/rule/node structures', () => {
  assert.throws(
    () => validateBaselineDocument({ schemaVersion: '1.0.0', pages: [{ pageId: 'home', path: '/' }] }),
    TypeError
  );
  assert.throws(
    () =>
      validateBaselineDocument({
        schemaVersion: '1.0.0',
        pages: [{ pageId: 'home', path: '/', rules: [{ ruleId: 'image-alt', nodes: [{}] }] }],
      }),
    TypeError
  );
});

test('unit: baseline handles unchanged severity, missing impact, and configured failOnImpact thresholds', () => {
  const baseReport: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [
      normalizePageResult(
        { id: 'home', path: '/index.html' },
        {
          violations: [
            {
              id: 'image-alt',
              impact: 'serious',
              description: 'desc',
              help: 'help',
              helpUrl: '',
              nodes: [{ target: ['img#same'], impact: 'serious', html: '<img id="same" src="a.png">' }],
            },
            {
              id: 'label',
              impact: null,
              description: 'desc',
              help: 'help',
              helpUrl: '',
              nodes: [
                { target: ['input#null-to-serious'], impact: null, html: '<input id="null-to-serious">' },
                { target: ['input#null-to-null'], impact: null, html: '<input id="null-to-null">' },
              ],
            },
            {
              id: 'button-name',
              impact: 'minor',
              description: 'desc',
              help: 'help',
              helpUrl: '',
              nodes: [{ target: ['button#mod'], impact: 'minor', html: '<button id="mod"></button>' }],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        }
      ),
    ],
  };

  const baseline = createBaselineFromReport(baseReport);

  const currentPage = normalizePageResult(
    { id: 'home', path: '/index.html' },
    {
      violations: [
        {
          id: 'image-alt',
          impact: 'serious',
          description: 'desc',
          help: 'help',
          helpUrl: '',
          nodes: [{ target: ['img#same'], impact: 'serious', html: '<img id="same" src="a.png">' }],
        },
        {
          id: 'label',
          impact: 'serious',
          description: 'desc',
          help: 'help',
          helpUrl: '',
          nodes: [
            { target: ['input#null-to-serious'], impact: 'serious', html: '<input id="null-to-serious">' },
            { target: ['input#null-to-null'], impact: null, html: '<input id="null-to-null">' },
          ],
        },
        {
          id: 'button-name',
          impact: 'moderate',
          description: 'desc',
          help: 'help',
          helpUrl: '',
          nodes: [{ target: ['button#mod'], impact: 'moderate', html: '<button id="mod"></button>' }],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );

  // Default threshold ['critical', 'serious']:
  // image-alt (unchanged serious) -> PASS_NO_REGRESSION
  // label (null -> serious escalated; null -> null unchanged) -> FAIL_REGRESSION
  // button-name (minor -> moderate) -> WARN_REGRESSION_BELOW_THRESHOLD
  const diffDefault = compareAgainstBaseline(baseline, [currentPage], ['critical', 'serious']);
  assert.equal(diffDefault.groups.find((g) => g.ruleId === 'image-alt')?.ciSignal, 'PASS_NO_REGRESSION');
  assert.equal(diffDefault.groups.find((g) => g.ruleId === 'label')?.ciSignal, 'FAIL_REGRESSION');
  assert.equal(diffDefault.groups.find((g) => g.ruleId === 'label')?.escalatedCount, 1);
  assert.equal(diffDefault.groups.find((g) => g.ruleId === 'label')?.unchangedCount, 1);
  assert.equal(
    diffDefault.groups.find((g) => g.ruleId === 'button-name')?.ciSignal,
    'WARN_REGRESSION_BELOW_THRESHOLD'
  );

  // Stricter threshold including 'moderate' escalates button-name to FAIL_REGRESSION
  const diffModerate = compareAgainstBaseline(baseline, [currentPage], ['critical', 'serious', 'moderate']);
  assert.equal(diffModerate.groups.find((g) => g.ruleId === 'button-name')?.ciSignal, 'FAIL_REGRESSION');
});

test('unit: removing a baseline page with violations fails CLI exit code instead of returning false clean 0', () => {
  const baseReport: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [
      normalizePageResult(
        { id: 'home', path: '/index.html' },
        { violations: [], incomplete: [], passes: [], inapplicable: [] }
      ),
      normalizePageResult(
        { id: 'checkout', path: '/checkout.html' },
        {
          violations: [
            {
              id: 'image-alt',
              impact: 'critical',
              description: 'desc',
              help: 'help',
              helpUrl: '',
              nodes: [{ target: ['img#x'], impact: 'critical', html: '<img id="x">' }],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        }
      ),
    ],
  };
  const baseline = createBaselineFromReport(baseReport);
  const currentHome = normalizePageResult(
    { id: 'home', path: '/index.html' },
    { violations: [], incomplete: [], passes: [], inapplicable: [] }
  );
  const diff = compareAgainstBaseline(baseline, [currentHome], ['critical', 'serious']);
  assert.equal(determineBaselineExitCode(diff), 1);
});

test('unit: static server blocks symlinked directories, symlinked index.html, malformed paths, and missing files', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'a11ylens-static-edge-'));
  const rootDir = join(parent, 'site');
  const outsideDir = join(parent, 'outside');
  try {
    await mkdir(rootDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(join(rootDir, 'sub'), { recursive: true });
    await writeFile(join(outsideDir, 'secret.html'), '<h1>secret</h1>', 'utf8');
    await symlink(outsideDir, join(rootDir, 'linked-dir'));
    await symlink(join(outsideDir, 'secret.html'), join(rootDir, 'sub', 'index.html'));
    const canonicalRoot = await realpath(rootDir);

    assert.equal((await resolveSafeStaticFile(canonicalRoot, '/linked-dir/secret.html')).status, 403);
    assert.equal((await resolveSafeStaticFile(canonicalRoot, '/sub')).status, 403);
    assert.equal((await resolveSafeStaticFile(canonicalRoot, '/../../etc/passwd')).status, 403);
    assert.equal((await resolveSafeStaticFile(canonicalRoot, '/%E0%A4%A')).status, 400);
    assert.equal((await resolveSafeStaticFile(canonicalRoot, '/missing.html')).status, 404);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('unit: config validates concurrency bounds (1..16)', () => {
  const valid = parseConfig(
    { configVersion: 1, dir: './fixtures', concurrency: 8, pages: [{ id: 'home', path: '/index.html' }] },
    '/tmp'
  );
  assert.equal(valid.concurrency, 8);

  for (const bad of [0, -1, 17, 2.5]) {
    assert.throws(
      () =>
        parseConfig(
          { configVersion: 1, dir: './fixtures', concurrency: bad, pages: [{ id: 'home', path: '/index.html' }] },
          '/tmp'
        ),
      ConfigError
    );
  }
});

test('unit: runScan executes pages in parallel up to concurrency while preserving deterministic page order', async () => {
  const cfg = parseConfig(
    {
      configVersion: 1,
      origin: 'http://127.0.0.1:4173',
      concurrency: 4,
      pages: [
        { id: 'p0', path: '/p0.html' },
        { id: 'p1', path: '/p1.html' },
        { id: 'p2', path: '/p2.html' },
        { id: 'p3', path: '/p3.html' },
        { id: 'p4', path: '/p4.html' },
        { id: 'p5', path: '/p5.html' },
      ],
    },
    '/tmp'
  );

  let inFlight = 0;
  let peakInFlight = 0;

  const parallelBrowser = {
    version: () => 'unit-parallel-chromium',
    newContext: async () => {
      let currentUrl = 'http://127.0.0.1:4173/p0.html';
      const fakePage = {
        on: () => undefined,
        url: () => currentUrl,
        goto: async (url: string) => {
          currentUrl = url;
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          // Reverse-order delays prove output ordering is independent of completion order.
          const idx = Number(url.match(/p(\d+)/)?.[1] ?? '0');
          await new Promise((r) => setTimeout(r, (6 - idx) * 8));
          inFlight -= 1;
          return { ok: () => true, status: () => 200 };
        },
        addScriptTag: async () => undefined,
        evaluate: async () => ({ violations: [], incomplete: [], passes: [], inapplicable: [] }),
      } as unknown as Page;
      return {
        route: async () => undefined,
        newPage: async () => fakePage,
        close: async () => undefined,
      } as unknown as BrowserContext;
    },
    close: async () => undefined,
  } as unknown as Browser;

  const report = await runScan(cfg, {
    launchBrowser: async () => parallelBrowser,
    runAxeOnPage: async () => ({ violations: [], incomplete: [], passes: [], inapplicable: [] }),
    axeScriptPath: 'unused',
    axeCoreVersion: '4.14.1',
    playwrightVersion: '1.65.2',
  });

  assert.ok(peakInFlight > 1 && peakInFlight <= 4, `Expected parallel execution 2..4, saw peak=${peakInFlight}`);
  assert.deepEqual(
    report.pages.map((p) => p.pageId),
    ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']
  );
});

test('unit: HTML report includes zero-JS impact filter controls, strict CSP, and content-visibility optimization', () => {
  const report: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [
      normalizePageResult(
        { id: 'home', path: '/index.html' },
        {
          violations: [
            {
              id: 'image-alt',
              impact: 'critical',
              description: 'desc',
              help: 'help',
              helpUrl: '',
              nodes: [{ target: ['img#a'], impact: 'critical', html: '<img id="a">' }],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        }
      ),
    ],
  };

  const html = renderHtmlReport(report);
  assert.match(html, /default-src 'none'; style-src 'unsafe-inline';/);
  assert.equal(html.includes('<script'), false);
  assert.match(html, /id="flt-all"/);
  assert.match(html, /id="flt-critical"/);
  assert.match(html, /content-visibility: auto/);
});

test('unit: config rejects symlinked output directories, filesystem root dir, and control chars in page path', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'a11ylens-cfg-symlink-'));
  const projDir = join(parent, 'project');
  const outsideDir = join(parent, 'outside');
  try {
    await mkdir(projDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, join(projDir, 'linked-out'));

    assert.throws(
      () =>
        parseConfig(
          {
            configVersion: 1,
            dir: './fixtures',
            pages: [{ id: 'home', path: '/index.html' }],
            reportJsonPath: 'linked-out/report.json',
          },
          projDir
        ),
      ConfigError
    );

    assert.throws(
      () =>
        parseConfig(
          {
            configVersion: 1,
            dir: '/',
            pages: [{ id: 'home', path: '/index.html' }],
          },
          projDir
        ),
      ConfigError
    );

    assert.throws(
      () =>
        parseConfig(
          {
            configVersion: 1,
            dir: './fixtures',
            pages: [{ id: 'home', path: '/index.html\r\nX-Inject: 1' }],
          },
          projDir
        ),
      ConfigError
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('unit: baseline missing-page count derives from nodes.length even if baseline count is tampered to 0', () => {
  const tamperedBaseline: BaselineDocument = {
    schemaVersion: '1.0.0',
    algorithmVersion: 'hybrid-v1',
    pages: [
      {
        pageId: 'checkout',
        path: '/checkout.html',
        rules: [
          {
            ruleId: 'image-alt',
            count: 0,
            nodes: [{ tokens: ['id:abc'], shapeKey: 'img', impact: 'critical' }],
          },
        ],
      },
    ],
  };

  const diff = compareAgainstBaseline(tamperedBaseline, [], ['critical', 'serious']);
  assert.equal(diff.missingBaselinePages[0]?.baselineViolationCount, 1);
  assert.equal(determineBaselineExitCode(diff), 1);
});

test('unit: HTML report allowlists impact CSS class tokens and preserves expected document title', () => {
  const report: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [
      normalizePageResult(
        { id: 'home', path: '/index.html' },
        {
          violations: [
            {
              id: 'custom-rule',
              impact: 'minor injected-class',
              description: 'desc',
              help: 'help',
              helpUrl: '',
              nodes: [{ target: ['div'], impact: 'minor injected-class', html: '<div></div>' }],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        }
      ),
    ],
  };

  const html = renderHtmlReport(report);
  assert.match(html, /<title>A11yLens Accessibility Report<\/title>/);
  assert.equal(html.includes('injected-class'), false);
  assert.match(html, /impact-unknown/);
});

test('unit: buildExternalRoutePattern skips same-origin requests while intercepting cross-origin and spoofed ports', () => {
  const pattern = buildExternalRoutePattern('http://127.0.0.1:8080');
  assert.equal(pattern.test('http://127.0.0.1:8080/index.html'), false);
  assert.equal(pattern.test('http://127.0.0.1:8080?x=1'), false);
  assert.equal(pattern.test('data:image/png;base64,AAAA'), false);
  assert.equal(pattern.test('http://127.0.0.1:80800/evil.js'), true);
  assert.equal(pattern.test('http://127.0.0.1:8080@evil.com/x'), true);
  assert.equal(pattern.test('https://cdn.example.com/app.css'), true);
});

test('unit: CLI supports zero-config --dir, --sarif, and --json agent output flags', () => {
  const parsed = parseCliArgs(['node', 'cli.js', 'scan', '--dir', './fixtures', '--sarif=out/a11y.sarif', '--json']);
  assert.equal(parsed.dir, './fixtures');
  assert.equal(parsed.sarifPath, 'out/a11y.sarif');
  assert.equal(parsed.jsonStdout, true);
});

test('unit: config validates optional axe scoping (tags, include, exclude, disableRules) and reportSarifPath', () => {
  const cfg = parseConfig(
    {
      configVersion: 1,
      dir: './fixtures',
      pages: [{ id: 'home', path: '/index.html' }],
      reportSarifPath: 'a11ylens-report/report.sarif',
      axe: {
        tags: ['wcag2a', 'wcag2aa'],
        exclude: ['#third-party-widget'],
        disableRules: ['region'],
      },
    },
    '/tmp'
  );
  assert.deepEqual(cfg.axe?.tags, ['wcag2a', 'wcag2aa']);
  assert.deepEqual(cfg.axe?.exclude, ['#third-party-widget']);
  assert.deepEqual(cfg.axe?.disableRules, ['region']);
  assert.ok(cfg.reportSarifPath?.endsWith('report.sarif'));
});

test('unit: SARIF 2.1.0 emitter and Agent-Readiness snapshot serialize cleanly into JSON and HTML', () => {
  const snapshot = evaluateAgentReadiness({
    hasMainLandmark: true,
    hasNavLandmark: true,
    hasTitle: true,
    hasLang: true,
    hasMetaDescription: true,
    hasCanonical: true,
    headings: [{ level: 1, text: 'Home', hidden: false }],
    jsonLdScripts: ['{"@context":"https://schema.org","@type":"WebPage","name":"Home"}'],
    openGraphProperties: ['og:title', 'og:type', 'og:url'],
    tableCount: 1,
    semanticTableCount: 1,
    visibleTextChars: 1200,
    markupChars: 4000,
    formCount: 1,
    controls: [
      {
        tag: 'button',
        role: 'button',
        name: null,
        nameSource: 'none',
        brokenLabelledBy: false,
        isFormField: false,
        hasExplicitOrWrappedLabel: false,
        placeholderOnly: false,
        disabled: false,
        hiddenOrInert: false,
        regionHint: 'main',
        locatorAttribute: 'id',
        locatorValue: 'go',
        locatorMatchCount: 1,
      },
      {
        tag: 'a',
        role: 'link',
        name: 'Click here',
        nameSource: 'text',
        brokenLabelledBy: false,
        isFormField: false,
        hasExplicitOrWrappedLabel: false,
        placeholderOnly: false,
        disabled: false,
        hiddenOrInert: false,
        regionHint: 'main',
        locatorAttribute: 'data-testid',
        locatorValue: 'more-link',
        locatorMatchCount: 1,
      },
      {
        tag: 'button',
        role: 'button',
        name: 'Save',
        nameSource: 'text',
        brokenLabelledBy: false,
        isFormField: false,
        hasExplicitOrWrappedLabel: false,
        placeholderOnly: false,
        disabled: false,
        hiddenOrInert: false,
        regionHint: 'main',
        locatorAttribute: 'data-test',
        locatorValue: 'save-1',
        locatorMatchCount: 1,
      },
      {
        tag: 'button',
        role: 'button',
        name: 'Save',
        nameSource: 'text',
        brokenLabelledBy: false,
        isFormField: false,
        hasExplicitOrWrappedLabel: false,
        placeholderOnly: false,
        disabled: false,
        hiddenOrInert: false,
        regionHint: 'main',
        locatorAttribute: 'data-cy',
        locatorValue: 'save-2',
        locatorMatchCount: 1,
      },
    ],
  });

  const page = normalizePageResult(
    { id: 'home', path: '/index.html', label: 'Home' },
    {
      violations: [
        {
          id: 'button-name',
          impact: 'critical',
          description: 'Buttons must have discernible text',
          help: 'Buttons must have discernible text',
          helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/button-name',
          tags: ['wcag2a'],
          nodes: [{ target: ['button#go'], impact: 'critical', html: '<button id="go"></button>' }],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
      agentReadiness: snapshot,
    }
  );

  const report: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [page],
  };

  const sarif = JSON.parse(renderSarifReport(report)) as {
    version: string;
    runs: Array<{ tool: { driver: { version: string } }; results: Array<{ ruleId: string; level: string }> }>;
  };
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs[0]?.tool.driver.version, APP_VERSION);
  assert.equal(sarif.runs[0]?.results[0]?.ruleId, 'button-name');
  assert.equal(sarif.runs[0]?.results[0]?.level, 'error');

  const html = renderHtmlReport(report);
  assert.match(html, /AI AGENT USABILITY/);
  assert.match(html, /dom-heuristic-v1/);
  assert.match(html, /USE: 3\/4 NAMED/);
  assert.match(html, /1 DUP/);
  assert.match(html, /JSON-LD/);
  assert.match(html, /no reliable accessible name/);
});

test('unit: config & CLI validate viewport, colorScheme, waitForSelector, screenshots, and --watch', () => {
  const cfg = parseConfig(
    {
      configVersion: 1,
      dir: './fixtures',
      viewport: '375x812',
      colorScheme: 'dark',
      screenshots: true,
      pages: [
        {
          id: 'app',
          path: '/index.html',
          waitForSelector: '#app-ready',
          viewport: { width: 1280, height: 800 },
          colorScheme: 'light',
        },
      ],
    },
    '/tmp'
  );
  assert.deepEqual(cfg.viewport, { width: 375, height: 812 });
  assert.equal(cfg.colorScheme, 'dark');
  assert.equal(cfg.screenshots, true);
  assert.equal(cfg.pages[0]?.waitForSelector, '#app-ready');
  assert.deepEqual(cfg.pages[0]?.viewport, { width: 1280, height: 800 });
  assert.equal(cfg.pages[0]?.colorScheme, 'light');

  const cli = parseCliArgs([
    'node',
    'cli.js',
    'scan',
    '--dir',
    './fixtures',
    '--viewport=320x640',
    '--color-scheme=dark',
    '--screenshots',
    '--watch',
  ]);
  assert.equal(cli.viewport, '320x640');
  assert.equal(cli.colorScheme, 'dark');
  assert.equal(cli.screenshots, true);
  assert.equal(cli.watch, true);
});

test('unit: buildLocatorHint preserves exact attributes and escapes CSS identifiers/strings', () => {
  assert.equal(escapeCssAttrValue('a"b\\c'), 'a\\"b\\\\c');
  assert.equal(escapeCssIdent('123:btn'), '\\31 23\\:btn');
  assert.equal(buildLocatorHint('button', 'id', '123:btn'), '#\\31 23\\:btn');
  assert.equal(buildLocatorHint('button', 'data-test', 'submit-btn'), '[data-test="submit-btn"]');
  assert.equal(buildLocatorHint('button', 'data-cy', 'save"now'), '[data-cy="save\\"now"]');
  assert.equal(
    buildLocatorHint('button', 'aria-label', 'Submit "final" form with a long descriptive accessible name'),
    'button[aria-label="Submit \\"final\\" form with a long descriptive accessible name"]'
  );
  assert.equal(buildLocatorHint('button', null, 'ignored'), null);
});

test('unit: evaluateAgentReadiness classifies 4 pillars cleanly for positive and negative controls', () => {
  const goodRaw: RawAgentDomData = {
    hasMainLandmark: true,
    hasNavLandmark: true,
    hasTitle: true,
    hasLang: true,
    hasMetaDescription: true,
    hasCanonical: true,
    headings: [
      { level: 1, text: 'Docs', hidden: false },
      { level: 2, text: 'Install', hidden: false },
    ],
    jsonLdScripts: ['{"@context":"https://schema.org","@type":"TechArticle","headline":"Docs"}'],
    openGraphProperties: ['og:title', 'og:type', 'og:url'],
    tableCount: 1,
    semanticTableCount: 1,
    visibleTextChars: 1000,
    markupChars: 2500,
    formCount: 1,
    controls: [
      {
        tag: 'input',
        role: 'textbox',
        name: 'Email',
        nameSource: 'label-for',
        brokenLabelledBy: false,
        isFormField: true,
        hasExplicitOrWrappedLabel: true,
        placeholderOnly: false,
        disabled: false,
        hiddenOrInert: false,
        regionHint: 'form',
        locatorAttribute: 'id',
        locatorValue: 'email',
        locatorMatchCount: 1,
      },
      {
        tag: 'button',
        role: 'button',
        name: 'Subscribe',
        nameSource: 'text',
        brokenLabelledBy: false,
        isFormField: false,
        hasExplicitOrWrappedLabel: false,
        placeholderOnly: false,
        disabled: false,
        hiddenOrInert: false,
        regionHint: 'form',
        locatorAttribute: 'data-testid',
        locatorValue: 'sub-btn',
        locatorMatchCount: 1,
      },
    ],
  };

  const good = evaluateAgentReadiness(goodRaw);
  assert.equal(good.namingMethod, 'dom-heuristic-v1');
  assert.deepEqual(good.pillarStatus, { read: 'pass', inspect: 'pass', gather: 'pass', use: 'pass' });
  assert.equal(good.issues.length, 0);
  assert.equal(good.interactiveWithUniqueLocator, 2);
  assert.equal(good.ambiguousLocatorCount, 0);

  const badRaw: RawAgentDomData = {
    hasMainLandmark: false,
    hasNavLandmark: false,
    hasTitle: false,
    hasLang: false,
    hasMetaDescription: false,
    hasCanonical: false,
    headings: [
      { level: 1, text: 'One', hidden: false },
      { level: 1, text: 'Two', hidden: false },
      { level: 4, text: 'Skipped', hidden: false },
      { level: 2, text: '   ', hidden: false },
    ],
    jsonLdScripts: ['{not-valid-json'],
    openGraphProperties: ['og:title'],
    tableCount: 1,
    semanticTableCount: 0,
    visibleTextChars: 50,
    markupChars: 2000,
    formCount: 1,
    controls: [
      {
        tag: 'input',
        role: 'textbox',
        name: 'Search...',
        nameSource: 'placeholder-only',
        brokenLabelledBy: true,
        isFormField: true,
        hasExplicitOrWrappedLabel: false,
        placeholderOnly: true,
        disabled: false,
        hiddenOrInert: false,
        regionHint: 'form',
        locatorAttribute: 'name',
        locatorValue: 'q',
        locatorMatchCount: 2,
      },
      {
        tag: 'button',
        role: 'button',
        name: null,
        nameSource: 'none',
        brokenLabelledBy: false,
        isFormField: false,
        hasExplicitOrWrappedLabel: false,
        placeholderOnly: false,
        disabled: true,
        hiddenOrInert: false,
        regionHint: 'main',
        locatorAttribute: null,
        locatorValue: null,
        locatorMatchCount: null,
      },
    ],
  };

  const bad = evaluateAgentReadiness(badRaw);
  assert.equal(bad.pillarStatus.read, 'missing');
  assert.equal(bad.pillarStatus.inspect, 'warn');
  assert.equal(bad.pillarStatus.gather, 'warn');
  assert.equal(bad.pillarStatus.use, 'warn');
  assert.equal(bad.jsonLdInvalidCount, 1);
  assert.equal(bad.openGraphComplete, false);
  assert.equal(bad.skippedHeadingLevelCount, 1);
  assert.equal(bad.emptyHeadingCount, 1);
  assert.equal(bad.placeholderOnlyInputCount, 1);
  assert.equal(bad.brokenLabelRefCount, 1);
  assert.equal(bad.disabledOrHiddenControlCount, 1);
  assert.equal(bad.ambiguousLocatorCount, 1);
});

test('unit: compareAgainstBaseline marks unevaluated/disabled rules REVIEW_INDETERMINATE instead of resolved', () => {
  const baseReport: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    scanScope: { tags: ['wcag2a', 'wcag2aa'] },
    pages: [
      normalizePageResult(
        { id: 'home', path: '/index.html' },
        {
          violations: [
            {
              id: 'image-alt',
              impact: 'critical',
              description: 'desc',
              help: 'help',
              helpUrl: '',
              nodes: [{ target: ['img#hero'], impact: 'critical', html: '<img id="hero" src="h.png">' }],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        }
      ),
    ],
  };

  const baseline = createBaselineFromReport(baseReport);

  // Current scan disables image-alt so image-alt is NOT in evaluatedRuleIds.
  const currentPage = normalizePageResult(
    { id: 'home', path: '/index.html' },
    {
      violations: [],
      incomplete: [],
      passes: [{ id: 'html-has-lang', nodes: [] }],
      inapplicable: [],
    }
  );

  const diff = compareAgainstBaseline(baseline, [currentPage], ['critical', 'serious'], {
    tags: ['wcag2a', 'wcag2aa'],
    disableRules: ['image-alt'],
  });
  assert.equal(diff.scopeChanged, true);
  assert.equal(diff.summary.indeterminateCount, 1);
  assert.equal(diff.groups[0]?.ciSignal, 'REVIEW_INDETERMINATE');
  assert.equal(diff.groups[0]?.findings[0]?.status, 'ambiguous');
  assert.equal(diff.groups[0]?.findings[0]?.reason, 'rule-not-evaluated-in-current-scope');
});

test('unit: empty evaluated rule metadata never resolves an unverified baseline finding', async (t) => {
  const route = { id: 'home', path: '/index.html' };
  const rule = {
    id: 'button-name',
    impact: 'critical',
    nodes: [{ target: ['#submit'], impact: 'critical', html: '<button id="submit"></button>' }],
  };
  const makeReport = (raw: RawAxeResult): ScanReportOutput => ({
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [normalizePageResult(route, raw)],
  });
  const empty = { violations: [], incomplete: [], passes: [] };
  const baseline = createBaselineFromReport(makeReport({ ...empty, violations: [rule] }));
  const cases = [
    { name: 'all result arrays empty', raw: { ...empty, inapplicable: [] }, ids: [], signal: 'REVIEW_INDETERMINATE', resolved: 0, gate: 'REVIEW' },
    { name: 'optional inapplicable omitted', raw: empty, ids: [], signal: 'REVIEW_INDETERMINATE', resolved: 0, gate: 'REVIEW' },
    { name: 'baseline rule passed', raw: { ...empty, passes: [{ id: rule.id }] }, ids: [rule.id], signal: 'PASS_NO_REGRESSION', resolved: 1, gate: 'CLEAR' },
    { name: 'baseline rule inapplicable', raw: { ...empty, inapplicable: [{ id: rule.id, nodes: [] }] }, ids: [rule.id], signal: 'PASS_NO_REGRESSION', resolved: 1, gate: 'CLEAR' },
    { name: 'other rule passed', raw: { ...empty, passes: [{ id: 'link-name' }] }, ids: ['link-name'], signal: 'REVIEW_INDETERMINATE', resolved: 0, gate: 'REVIEW' },
    { name: 'baseline violation persists', raw: { ...empty, violations: [rule] }, ids: [rule.id], signal: 'PASS_NO_REGRESSION', resolved: 0, gate: 'CLEAR' },
    { name: 'baseline node incomplete', raw: { ...empty, incomplete: [rule] }, ids: [rule.id], signal: 'REVIEW_INDETERMINATE', resolved: 0, gate: 'REVIEW' },
    { name: 'different new critical violation', raw: { ...empty, violations: [{ ...rule, nodes: [{ target: ['#other'], impact: 'critical', html: '<div id="other"></div>' }] }] }, ids: [rule.id], signal: 'FAIL_REGRESSION', resolved: 1, gate: 'BLOCKED' },
  ];
  for (const row of cases) {
    await t.test(row.name, () => {
      const report = makeReport(row.raw);
      const diff = compareAgainstBaseline(baseline, report.pages, ['critical', 'serious']);
      assert.equal(diff.groups[0]?.ciSignal, row.signal);
      assert.equal(diff.groups[0]?.confidentResolvedCount, row.resolved);
      assert.equal(evaluateGateStatus(report, ['critical', 'serious'], diff).status, row.gate);
      assert.deepEqual(report.pages[0]?.evaluatedRuleIds, row.ids);
      const parsed = JSON.parse(serializeReport(report, diff)) as ScanReportOutput;
      assert.deepEqual(parsed.pages[0]?.evaluatedRuleIds, row.ids);
    });
  }
  await t.test('legacy normalized page without metadata retains interpretation', () => {
    const report = makeReport(empty);
    delete report.pages[0]!.evaluatedRuleIds;
    const diff = compareAgainstBaseline(baseline, report.pages, ['critical', 'serious']);
    assert.equal(diff.groups[0]?.confidentResolvedCount, 1);
    assert.equal(diff.groups[0]?.ciSignal, 'PASS_NO_REGRESSION');
  });
});

test('unit: validateBaselineDocument rejects unknown algorithmVersion, duplicate IDs, and count mismatches', () => {
  assert.throws(
    () =>
      validateBaselineDocument({
        schemaVersion: '1.0.0',
        algorithmVersion: 'unknown-v9',
        pages: [],
      }),
    TypeError
  );

  assert.throws(
    () =>
      validateBaselineDocument({
        schemaVersion: '1.0.0',
        algorithmVersion: 'hybrid-v1',
        pages: [
          { pageId: 'home', path: '/', rules: [] },
          { pageId: 'home', path: '/other', rules: [] },
        ],
      }),
    TypeError
  );

  assert.throws(
    () =>
      validateBaselineDocument({
        schemaVersion: '1.0.0',
        algorithmVersion: 'hybrid-v1',
        pages: [
          {
            pageId: 'home',
            path: '/',
            rules: [
              {
                ruleId: 'image-alt',
                count: 0,
                nodes: [{ tokens: ['id:x'], shapeKey: 'img', impact: 'critical' }],
              },
            ],
          },
        ],
      }),
    TypeError
  );
});

test('unit: evaluateGateStatus and HTML report gate pill stay aligned across CLEAR, REVIEW, and BLOCKED', () => {
  const reportWithMinor: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v26', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [
      normalizePageResult(
        { id: 'home', path: '/index.html' },
        {
          violations: [
            {
              id: 'region',
              impact: 'minor',
              description: 'desc',
              help: 'help',
              helpUrl: '',
              nodes: [{ target: ['div'], impact: 'minor', html: '<div></div>' }],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        }
      ),
    ],
  };

  // Default failOnImpact ['critical', 'serious'] -> minor only is CLEAR (exitCode 0)
  const clearDecision = evaluateGateStatus(reportWithMinor, ['critical', 'serious']);
  assert.equal(clearDecision.exitCode, 0);
  assert.equal(clearDecision.status, 'CLEAR');
  const clearHtml = renderHtmlReport(reportWithMinor, undefined, ['critical', 'serious']);
  assert.match(clearHtml, /GATE: CLEAR/);

  // Stricter failOnImpact ['minor'] -> BLOCKED (exitCode 1)
  const blockedDecision = evaluateGateStatus(reportWithMinor, ['minor']);
  assert.equal(blockedDecision.exitCode, 1);
  assert.equal(blockedDecision.status, 'BLOCKED');
  const blockedHtml = renderHtmlReport(reportWithMinor, undefined, ['minor']);
  assert.match(blockedHtml, /GATE: BLOCKED/);

  const pageWithIncomplete = normalizePageResult(
    { id: 'home', path: '/index.html' },
    {
      violations: [],
      incomplete: [{
        id: 'color-contrast',
        impact: 'serious',
        description: 'Check contrast',
        help: 'Review contrast',
        helpUrl: '',
        nodes: [{ target: ['#topmost-text'] }]
      }],
      passes: [],
      inapplicable: [],
    }
  );
  const reportWithIncomplete = { ...reportWithMinor, pages: [pageWithIncomplete] };
  const reviewDecision = evaluateGateStatus(reportWithIncomplete, ['serious']);
  assert.equal(reviewDecision.exitCode, 0);
  assert.equal(reviewDecision.status, 'REVIEW');
  assert.match(reviewDecision.reason, /1 incomplete node/);
  assert.match(renderHtmlReport(reportWithIncomplete, undefined, ['serious']), /GATE: REVIEW/);

  const baseline = createBaselineFromReport({
    ...reportWithIncomplete,
    pages: [normalizePageResult({ id: 'home', path: '/index.html' }, { violations: [], incomplete: [], passes: [], inapplicable: [] })],
  });
  const noRegression = compareAgainstBaseline(baseline, reportWithIncomplete.pages, ['serious']);
  assert.equal(noRegression.summary.indeterminateCount, 0);
  assert.equal(evaluateGateStatus(reportWithIncomplete, ['serious'], noRegression).status, 'REVIEW');
  assert.match(renderHtmlReport(reportWithIncomplete, noRegression, ['serious']), /GATE: REVIEW/);
  const reportWithBlocker = { ...reportWithMinor, pages: [...reportWithMinor.pages, pageWithIncomplete] };
  assert.equal(evaluateGateStatus(reportWithBlocker, ['minor']).status, 'BLOCKED');
});

test('unit: incomplete-only pages display review rather than a clean finding badge', () => {
  const clear = normalizePageResult({ id: 'clear-page', path: '/clear.html' }, {
    violations: [], incomplete: [], passes: [], inapplicable: [],
  });
  const incomplete = normalizePageResult({ id: 'review-page', path: '/review.html' }, {
    violations: [],
    incomplete: [{
      id: 'color-contrast', impact: 'serious', help: 'Manual contrast review',
      nodes: [{ target: ['#example'] }],
    }],
    passes: [], inapplicable: [],
  });
  const affected = normalizePageResult({ id: 'affected-page', path: '/affected.html' }, {
    violations: [{ id: 'label', impact: 'serious', help: 'Label inputs', nodes: [{ target: ['#name'] }] }],
    incomplete: [], passes: [], inapplicable: [],
  });
  const mixed = { ...affected, pageId: 'mixed-page', path: '/mixed.html', incomplete: incomplete.incomplete, incompleteNodeCount: 1 };
  const report: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: process.version, playwrightVersion: 'fixture', chromiumVersion: 'fixture', axeCoreVersion: 'fixture' },
    pages: [clear, incomplete, affected, mixed],
  };
  assert.deepEqual(report.pages.map(classifyPageFindings), ['clear', 'review', 'violations', 'violations']);
  const html = renderHtmlReport(report);
  assert.deepEqual([...html.matchAll(/<span class="page-pill ([^"]+)">([^<]+)<[/]span>/g)].map((m) => m.slice(1)), [
    ['page-pill-ok', 'CLEAN'],
    ['page-pill-review', 'REVIEW'],
    ['page-pill-fail', '1 VIOLATION'],
    ['page-pill-fail', '1 VIOLATION'],
  ]);
  assert.deepEqual([...html.matchAll(/<span class="nav-count ([^"]+)">([^<]+)<[/]span>/g)].map((m) => m.slice(1)), [
    ['nav-ok', '0'],
    ['nav-review', '1 review'],
    ['nav-fail', '1'],
    ['nav-fail', '1'],
  ]);
  assert.equal(evaluateGateStatus({ ...report, pages: [clear, incomplete] }).status, 'REVIEW');
  assert.equal(evaluateGateStatus(report).status, 'BLOCKED');
});

test('unit: config rejects output path collisions and parent/child overlaps', () => {
  assert.throws(
    () =>
      parseConfig(
        {
          configVersion: 1,
          dir: './fixtures',
          pages: [{ id: 'home', path: '/index.html' }],
          reportJsonPath: 'out/report.json',
          reportHtmlPath: 'out/report.json',
        },
        '/tmp/project'
      ),
    ConfigError
  );

  assert.throws(
    () =>
      parseConfig(
        {
          configVersion: 1,
          dir: './fixtures',
          pages: [{ id: 'home', path: '/index.html' }],
          reportHtmlPath: 'a11ylens-report/index.html',
          reportSarifPath: 'a11ylens-report/screenshots/out.sarif',
          screenshots: true,
        },
        '/tmp/project'
      ),
    ConfigError
  );
});

test('unit: file config rejects manifest collisions for each output path and normalized aliases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a11ylens-config-collision-'));
  try {
    const manifest = join(dir, '.a11ylens.json');
    const valid = { configVersion: 1, dir: './fixtures', pages: [{ id: 'home', path: '/index.html' }] };
    for (const field of ['baselinePath', 'reportJsonPath', 'reportHtmlPath', 'reportSarifPath']) {
      for (const path of ['.a11ylens.json', 'nested/../.a11ylens.json']) {
        const raw = JSON.stringify({ ...valid, [field]: path });
        await writeFile(manifest, raw);
        await assert.rejects(() => loadConfigFile(manifest), /Output path collision.*configPath/);
        assert.equal(await readFile(manifest, 'utf8'), raw);
      }
    }
    await writeFile(manifest, JSON.stringify(valid));
    const cfg = await loadConfigFile(manifest);
    assert.equal(cfg.reportJsonPath, join(dir, 'a11ylens-report', 'report.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unit: file config rejects output aliasing the symlinked manifest target', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a11ylens-config-symlink-'));
  try {
    const manifest = join(dir, 'real-config.json');
    const link = join(dir, '.a11ylens.json');
    const raw = JSON.stringify({ configVersion: 1, dir: './fixtures', pages: [{ id: 'home', path: '/index.html' }], reportJsonPath: 'real-config.json' });
    await writeFile(manifest, raw);
    await symlink(manifest, link, 'file');
    await assert.rejects(() => loadConfigFile(link), /Output path collision.*configPath/);
    assert.equal(await readFile(manifest, 'utf8'), raw);
    const valid = { configVersion: 1, dir: './fixtures', pages: [{ id: 'home', path: '/index.html' }] };
    await writeFile(manifest, JSON.stringify(valid));
    assert.equal((await loadConfigFile(link)).reportJsonPath, join(dir, 'a11ylens-report', 'report.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unit: CLI validates manifest collisions after --sarif and --screenshots overrides and keeps init working', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a11ylens-cli-config-collision-'));
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const valid = { configVersion: 1, dir: './missing-site', pages: [{ id: 'home', path: '/index.html' }] };
    const raw = JSON.stringify(valid);
    const manifest = join(dir, '.a11ylens.json');
    await writeFile(manifest, raw);
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
    for (const path of ['.a11ylens.json', 'nested/../.a11ylens.json']) {
      const result = run('scan', '--config', manifest, '--sarif', path);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /\[CONFIG_ERROR\].*Output path collision.*configPath/);
      assert.equal(await readFile(manifest, 'utf8'), raw);
    }
    const linkedManifest = join(dir, 'linked-config.json');
    await symlink(manifest, linkedManifest, 'file');
    const viaSymlink = run('scan', '--config', linkedManifest, '--sarif', '.a11ylens.json');
    assert.equal(viaSymlink.status, 2, viaSymlink.stderr);
    assert.match(viaSymlink.stderr, /\[CONFIG_ERROR\].*Output path collision.*configPath/);
    assert.equal(await readFile(manifest, 'utf8'), raw);
    const screenshotManifest = join(dir, 'screenshots');
    await writeFile(screenshotManifest, JSON.stringify({ ...valid, reportHtmlPath: 'report.html' }));
    const shots = run('scan', '--config', screenshotManifest, '--screenshots');
    assert.equal(shots.status, 2, shots.stderr);
    assert.match(shots.stderr, /\[CONFIG_ERROR\].*Output path collision.*configPath/);
    const safe = run('scan', '--config', manifest, '--sarif', 'valid.sarif');
    assert.equal(safe.status, 2, safe.stderr);
    assert.match(safe.stderr, /Static directory.*does not exist/);
    const init = run('init', '--config', 'new.json');
    assert.equal(init.status, 0, init.stderr);
    assert.equal((await loadConfigFile(join(dir, 'new.json'))).configVersion, 1);
    const initAgain = run('init', '--config', 'new.json');
    assert.equal(initAgain.status, 2, initAgain.stderr);
    assert.match(initAgain.stderr, /Refusing to overwrite/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unit: discoverHtmlPages produces collision-safe IDs and throws ConfigError when limit is exceeded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a11ylens-discover-'));
  try {
    await mkdir(join(dir, 'a-b'), { recursive: true });
    await mkdir(join(dir, 'a'), { recursive: true });
    await writeFile(join(dir, 'a-b', 'c.html'), '<h1>1</h1>', 'utf8');
    await writeFile(join(dir, 'a', 'b-c.html'), '<h1>2</h1>', 'utf8');

    const pages = await discoverHtmlPages(dir, 10);
    assert.equal(pages.length, 2);
    assert.notEqual(pages[0]?.id, pages[1]?.id, 'Different paths must never collide onto the same pageId');

    await assert.rejects(() => discoverHtmlPages(dir, 1), ConfigError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unit: discoverHtmlPages resolves collisions with previously used hash-suffixed IDs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a11ylens-discover-secondary-'));
  try {
    await mkdir(join(dir, 'a'), { recursive: true });
    await mkdir(join(dir, 'a-b'), { recursive: true });
    // fea47a is the first six SHA-256 hex digits of a-b/c.html.
    // The a/ directory is visited before a-b/, reserving the hash candidate.
    for (const file of ['a/b-c.html', 'a/b-c-fea47a.html', 'a/b-c-fea47a-2.html', 'a-b/c.html']) {
      await writeFile(join(dir, file), '<h1>Page</h1>', 'utf8');
    }
    const pages = await discoverHtmlPages(dir, 10);
    assert.equal(pages.length, 4);
    assert.equal(new Set(pages.map((page) => page.id)).size, 4);
    assert.equal(pages.find((page) => page.path === '/a/b-c.html')?.id, 'a-b-c');
    assert.equal(pages.find((page) => page.path === '/a-b/c.html')?.id, 'a-b-c-fea47a-3');
    assert.deepEqual(await discoverHtmlPages(dir, 10), pages);
    assert.doesNotThrow(() => parseConfig({ configVersion: 1, dir, pages }, dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unit: CLI parses --force and APP_VERSION matches package.json format', () => {
  const parsed = parseCliArgs(['node', 'cli.js', 'baseline', '--force']);
  assert.equal(parsed.command, 'baseline');
  assert.equal(parsed.force, true);
  assert.match(APP_VERSION, /^\d+\.\d+\.\d+/);
});

test('unit: serializeReport preserves non-empty scanScope metadata (P1 regression)', () => {
  const report: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v22.24.0', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    scanScope: {
      tags: ['wcag2a', 'wcag2aa'],
      include: ['main'],
      exclude: ['#third-party'],
      disableRules: ['region'],
    },
    pages: [
      normalizePageResult(
        { id: 'home', path: '/index.html' },
        { violations: [], incomplete: [], passes: [], inapplicable: [] }
      ),
    ],
  };

  const parsed = JSON.parse(serializeReport(report)) as ScanReportOutput;
  assert.deepEqual(parsed.scanScope, {
    tags: ['wcag2a', 'wcag2aa'],
    include: ['main'],
    exclude: ['#third-party'],
    disableRules: ['region'],
  });
});

test('unit: baseline detects same-ID/different-path drift and never auto-resolves old findings (P1 regression)', () => {
  const baseReport: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v22', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [
      normalizePageResult(
        { id: 'landing', path: '/old-landing.html' },
        {
          violations: [
            {
              id: 'image-alt',
              impact: 'critical',
              description: 'desc',
              help: 'help',
              helpUrl: '',
              nodes: [{ target: ['img#hero'], impact: 'critical', html: '<img id="hero" src="h.png">' }],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        }
      ),
    ],
  };
  const baseline = createBaselineFromReport(baseReport);

  // Same pageId "landing", but now mapped to a different route "/new-landing.html" with 0 violations
  const currentPage = normalizePageResult(
    { id: 'landing', path: '/new-landing.html' },
    { violations: [], incomplete: [], passes: [{ id: 'image-alt', nodes: [] }], inapplicable: [] }
  );

  const diff = compareAgainstBaseline(baseline, [currentPage], ['critical', 'serious']);
  assert.equal(diff.summary.pathChangedPageCount, 1);
  assert.deepEqual(diff.pathChangedPages[0], {
    pageId: 'landing',
    baselinePath: '/old-landing.html',
    currentPath: '/new-landing.html',
    baselineViolationCount: 1,
    status: 'path-changed',
  });
  assert.equal(diff.groups[0]?.ciSignal, 'REVIEW_INDETERMINATE');
  assert.equal(diff.groups[0]?.confidentResolvedCount, 0);
  assert.equal(diff.groups[0]?.findings[0]?.reason, 'baseline-page-path-changed');

  const gate = evaluateGateStatus(baseReport, ['critical', 'serious'], diff);
  assert.equal(gate.status, 'REVIEW');
});

test('unit: static server denies sensitive dotfiles and key files while serving normal web assets (P1 regression)', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'a11ylens-sensitive-'));
  try {
    await mkdir(join(rootDir, '.git'), { recursive: true });
    await mkdir(join(rootDir, 'assets'), { recursive: true });
    await writeFile(join(rootDir, '.env'), 'SECRET=1', 'utf8');
    await writeFile(join(rootDir, '.env.local'), 'SECRET=2', 'utf8');
    await writeFile(join(rootDir, '.npmrc'), '//registry.npmjs.org/:_authToken=secret', 'utf8');
    await writeFile(join(rootDir, '.git', 'config'), '[core]', 'utf8');
    await writeFile(join(rootDir, '.a11ylens.json'), '{}', 'utf8');
    await writeFile(join(rootDir, 'cert.pem'), 'PRIVATE', 'utf8');
    await writeFile(join(rootDir, 'id_rsa'), 'KEY', 'utf8');
    await writeFile(join(rootDir, 'index.html'), '<h1>Home</h1>', 'utf8');
    await writeFile(join(rootDir, 'assets', 'app.css'), 'body{}', 'utf8');

    const canonicalRoot = await realpath(rootDir);
    for (const forbidden of ['/.env', '/.env.local', '/.npmrc', '/.git/config', '/.a11ylens.json', '/cert.pem', '/id_rsa']) {
      assert.equal((await resolveSafeStaticFile(canonicalRoot, forbidden)).status, 403, `Expected 403 for ${forbidden}`);
    }
    assert.equal((await resolveSafeStaticFile(canonicalRoot, '/index.html')).status, 200);
    assert.equal((await resolveSafeStaticFile(canonicalRoot, '/assets/app.css')).status, 200);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('unit: escapeCssIdent follows W3C CSSOM rules for hyphen-digit, lone hyphen, non-BMP Unicode, and punctuation (P2 regression)', () => {
  assert.equal(escapeCssIdent('-1foo'), '-\\31 foo');
  assert.equal(escapeCssIdent('-'), '\\-');
  assert.equal(escapeCssIdent('btn-🚀'), 'btn-🚀');
  assert.equal(escapeCssIdent('a:b.c d'), 'a\\:b\\.c\\ d');
  assert.equal(buildLocatorHint('button', 'id', '-1foo'), '#-\\31 foo');
  assert.equal(buildLocatorHint('button', 'id', 'btn-🚀'), '#btn-🚀');
});

test('unit: title-only form inputs are flagged as unlabeled, preserve titleHint, and separate regions avoid false duplicates (P2 regression)', () => {
  const snapshot = evaluateAgentReadiness({
    hasMainLandmark: true,
    hasNavLandmark: true,
    hasTitle: true,
    hasLang: true,
    hasMetaDescription: true,
    hasCanonical: true,
    headings: [
      { level: 1, text: 'Shop', hidden: false },
      { level: 2, text: 'Plans', hidden: false },
      { level: 4, text: 'Details', hidden: false },
    ],
    jsonLdScripts: [],
    openGraphProperties: [],
    tableCount: 0,
    semanticTableCount: 0,
    visibleTextChars: 500,
    markupChars: 1500,
    formCount: 1,
    controls: [
      {
        tag: 'input',
        role: 'textbox',
        name: 'Enter coupon code',
        nameSource: 'title',
        brokenLabelledBy: false,
        isFormField: true,
        hasExplicitOrWrappedLabel: false,
        placeholderOnly: false,
        titleOnly: true,
        titleHint: 'Enter coupon code',
        disabled: false,
        hiddenOrInert: false,
        regionHint: 'form@1',
        locatorAttribute: 'id',
        locatorValue: 'coupon',
        locatorMatchCount: 1,
      },
      // Two "Buy" buttons in DIFFERENT sections must NOT be flagged as duplicates
      {
        tag: 'button',
        role: 'button',
        name: 'Buy',
        nameSource: 'text',
        brokenLabelledBy: false,
        isFormField: false,
        hasExplicitOrWrappedLabel: false,
        placeholderOnly: false,
        disabled: false,
        hiddenOrInert: false,
        regionHint: 'section#starter@2',
        locatorAttribute: 'data-testid',
        locatorValue: 'buy-starter',
        locatorMatchCount: 1,
      },
      {
        tag: 'button',
        role: 'button',
        name: 'Buy',
        nameSource: 'text',
        brokenLabelledBy: false,
        isFormField: false,
        hasExplicitOrWrappedLabel: false,
        placeholderOnly: false,
        disabled: false,
        hiddenOrInert: false,
        regionHint: 'section#pro@3',
        locatorAttribute: 'data-testid',
        locatorValue: 'buy-pro',
        locatorMatchCount: 1,
      },
    ],
  });

  assert.equal(snapshot.unlabeledInputCount, 1);
  assert.equal(snapshot.titleOnlyInputCount, 1);
  assert.equal(snapshot.interactiveNamed, 2);
  assert.equal(snapshot.duplicateControlNameCount, 0);
  assert.equal(snapshot.actionSamples[0]?.titleHint, 'Enter coupon code');
  assert.ok(snapshot.issues.some((i) => i.code === 'title-only-inputs'));
  // totalHeadingsFound counts all visible H1-H6 (3), while headingOutline holds H1-H3 (2)
  assert.equal(snapshot.totalHeadingsFound, 3);
  assert.equal(snapshot.headingOutline.length, 2);
  assert.equal(snapshot.actionSamplesTruncated, false);
});

test('unit: actionSamplesTruncated is true when >25 controls and validateBaselineDocument validates nested scanScope', () => {
  const manyControls = Array.from({ length: 27 }, (_, i) => ({
    tag: 'button',
    role: 'button',
    name: `Action ${i}`,
    nameSource: 'text' as const,
    brokenLabelledBy: false,
    isFormField: false,
    hasExplicitOrWrappedLabel: false,
    placeholderOnly: false,
    disabled: false,
    hiddenOrInert: false,
    regionHint: 'main@1',
    locatorAttribute: 'id' as const,
    locatorValue: `btn-${i}`,
    locatorMatchCount: 1,
  }));
  const snap = evaluateAgentReadiness({
    hasMainLandmark: true,
    hasNavLandmark: true,
    hasTitle: true,
    hasLang: true,
    hasMetaDescription: true,
    hasCanonical: true,
    headings: [{ level: 1, text: 'Many', hidden: false }],
    jsonLdScripts: [],
    openGraphProperties: [],
    tableCount: 0,
    semanticTableCount: 0,
    visibleTextChars: 300,
    markupChars: 1000,
    formCount: 0,
    controls: manyControls,
  });
  assert.equal(snap.actionSamples.length, 25);
  assert.equal(snap.actionSamplesTruncated, true);

  assert.throws(
    () =>
      validateBaselineDocument({
        schemaVersion: '1.0.0',
        algorithmVersion: 'hybrid-v1',
        scanScope: { tags: ['wcag2a', ''] },
        pages: [],
      }),
    TypeError
  );
  assert.throws(
    () =>
      validateBaselineDocument({
        schemaVersion: '1.0.0',
        algorithmVersion: 'hybrid-v1',
        scanScope: { unknownKey: ['x'] },
        pages: [],
      }),
    TypeError
  );
});

test('unit: watchDirectoryRecursive detects nested edits, newly created directories/pages, and stops cleanly (P2 regression)', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'a11ylens-watch-'));
  let events = 0;
  let stopWatch: (() => void) | undefined;
  try {
    await mkdir(join(rootDir, 'nested'), { recursive: true });
    await writeFile(join(rootDir, 'nested', 'page.html'), '<h1>v1</h1>', 'utf8');

    stopWatch = await watchDirectoryRecursive(rootDir, () => {
      events += 1;
    });

    // 1. Modify existing nested file
    await writeFile(join(rootDir, 'nested', 'page.html'), '<h1>v2</h1>', 'utf8');
    await new Promise((r) => setTimeout(r, 120));
    const afterEdit = events;
    assert.ok(afterEdit >= 1, `Expected watch event on existing nested file edit, saw ${afterEdit}`);

    // 2. Create a brand-new nested directory and add a new HTML file inside it
    const newDir = join(rootDir, 'fresh-section');
    await mkdir(newDir, { recursive: true });
    await new Promise((r) => setTimeout(r, 120));
    const beforeNewPage = events;
    await writeFile(join(newDir, 'new-page.html'), '<h1>New</h1>', 'utf8');
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(events > beforeNewPage, 'Expected watch event for HTML file inside newly created directory');

    // 3. Discover pages picks up the newly added HTML page
    const discovered = await discoverHtmlPages(rootDir, 25);
    assert.ok(discovered.some((p) => p.path === '/fresh-section/new-page.html'));

    // 4. Shutdown stops future events cleanly
    stopWatch();
    stopWatch = undefined;
    const afterClose = events;
    await writeFile(join(newDir, 'after-close.html'), '<h1>Ignored</h1>', 'utf8');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(events, afterClose);
  } finally {
    if (stopWatch) stopWatch();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('unit: P1-A scan-scope matrix treats unmatched baseline and current findings conservatively while preserving matched escalations and same-scope regressions', () => {
  const makeReport = (
    pages: ScanReportOutput['pages'],
    scanScope?: ScanReportOutput['scanScope']
  ): ScanReportOutput => ({
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v22.24.0', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    ...(scanScope ? { scanScope } : {}),
    pages,
  });

  const baseScope = { tags: ['wcag2a'], include: ['body'], exclude: ['#ads'], disableRules: [] as string[] };
  const twoFindingsPage = normalizePageResult(
    { id: 'home', path: '/index.html' },
    {
      violations: [
        {
          id: 'image-alt',
          impact: 'critical',
          description: 'desc',
          help: 'help',
          helpUrl: '',
          nodes: [
            { target: ['img#hero-a'], impact: 'critical', html: '<img id="hero-a" src="a.png">' },
            { target: ['img#hero-b'], impact: 'critical', html: '<img id="hero-b" src="b.png">' },
          ],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );
  const oneFindingPage = normalizePageResult(
    { id: 'home', path: '/index.html' },
    {
      violations: [
        {
          id: 'image-alt',
          impact: 'critical',
          description: 'desc',
          help: 'help',
          helpUrl: '',
          nodes: [{ target: ['img#hero-a'], impact: 'critical', html: '<img id="hero-a" src="a.png">' }],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );
  const zeroFindingPage = normalizePageResult(
    { id: 'home', path: '/index.html' },
    { violations: [], incomplete: [], passes: [{ id: 'image-alt', nodes: [] }], inapplicable: [] }
  );

  const baseReport = makeReport([twoFindingsPage], baseScope);
  const baseline = createBaselineFromReport(baseReport);

  // 1. Narrowed scope with unmatched baseline finding -> REVIEW_INDETERMINATE, 0 resolved, gate REVIEW
  const narrowedScope = { ...baseScope, include: ['#hero-a'] };
  const dNarrow = compareAgainstBaseline(baseline, [oneFindingPage], ['critical', 'serious'], narrowedScope);
  assert.equal(dNarrow.scopeChanged, true);
  assert.equal(dNarrow.groups[0]?.confidentResolvedCount, 0);
  assert.equal(dNarrow.groups[0]?.ambiguousCount, 1);
  assert.equal(dNarrow.groups[0]?.ciSignal, 'REVIEW_INDETERMINATE');
  assert.equal(evaluateGateStatus(baseReport, ['critical', 'serious'], dNarrow).status, 'REVIEW');
  assert.match(renderHtmlReport(baseReport, dNarrow, ['critical', 'serious']), /GATE: REVIEW/);

  // 2. Expanded scan scope discovering a previously unscanned critical finding -> REVIEW (NOT BLOCKED)
  const narrowBaseReport = makeReport([oneFindingPage], narrowedScope);
  const narrowBaseline = createBaselineFromReport(narrowBaseReport);
  const dExpanded = compareAgainstBaseline(narrowBaseline, [twoFindingsPage], ['critical', 'serious'], baseScope);
  assert.equal(dExpanded.scopeChanged, true);
  assert.equal(dExpanded.groups[0]?.confidentNewCount, 0);
  assert.equal(dExpanded.groups[0]?.ambiguousCount, 1);
  assert.equal(dExpanded.groups[0]?.ciSignal, 'REVIEW_INDETERMINATE');
  assert.ok(
    dExpanded.groups[0]?.findings.some(
      (f) => f.status === 'ambiguous' && f.reason === 'scan-scope-changed-new-finding-unverified'
    )
  );
  const expandedGate = evaluateGateStatus(makeReport([twoFindingsPage], baseScope), ['critical', 'serious'], dExpanded);
  assert.equal(expandedGate.status, 'REVIEW');
  assert.equal(expandedGate.exitCode, 0);
  assert.match(renderHtmlReport(makeReport([twoFindingsPage], baseScope), dExpanded, ['critical', 'serious']), /GATE: REVIEW/);

  // 3. Changed tags discovering a previously unevaluated critical finding -> REVIEW (NOT BLOCKED)
  const emptyBaseReport = makeReport([zeroFindingPage], baseScope);
  const emptyBaseline = createBaselineFromReport(emptyBaseReport);
  const contrastPage = normalizePageResult(
    { id: 'home', path: '/index.html' },
    {
      violations: [
        {
          id: 'color-contrast',
          impact: 'serious',
          description: 'desc',
          help: 'help',
          helpUrl: '',
          nodes: [{ target: ['p#subtitle'], impact: 'serious', html: '<p id="subtitle">Low contrast</p>' }],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );
  const dTags = compareAgainstBaseline(emptyBaseline, [contrastPage], ['critical', 'serious'], {
    ...baseScope,
    tags: ['wcag2a', 'wcag2aa'],
  });
  assert.equal(dTags.scopeChanged, true);
  assert.equal(dTags.groups[0]?.confidentNewCount, 0);
  assert.equal(dTags.groups[0]?.ciSignal, 'REVIEW_INDETERMINATE');
  assert.equal(evaluateGateStatus(makeReport([contrastPage]), ['critical', 'serious'], dTags).status, 'REVIEW');

  // 4. Changed disabled-rule configuration re-enabling button-name and discovering a finding -> REVIEW (NOT BLOCKED)
  const disabledBaseReport = makeReport([zeroFindingPage], { ...baseScope, disableRules: ['button-name'] });
  const disabledBaseline = createBaselineFromReport(disabledBaseReport);
  const btnFindingPage = normalizePageResult(
    { id: 'home', path: '/index.html' },
    {
      violations: [
        {
          id: 'button-name',
          impact: 'critical',
          description: 'desc',
          help: 'help',
          helpUrl: '',
          nodes: [{ target: ['button#icon-only'], impact: 'critical', html: '<button id="icon-only"></button>' }],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );
  const dReenabled = compareAgainstBaseline(disabledBaseline, [btnFindingPage], ['critical', 'serious'], baseScope);
  assert.equal(dReenabled.scopeChanged, true);
  assert.equal(dReenabled.groups[0]?.confidentNewCount, 0);
  assert.equal(dReenabled.groups[0]?.ciSignal, 'REVIEW_INDETERMINATE');
  assert.equal(evaluateGateStatus(makeReport([btnFindingPage]), ['critical', 'serious'], dReenabled).status, 'REVIEW');

  // 5. Changed scope with a matched serious -> critical severity escalation -> BLOCKED (exitCode 1)
  const seriousBasePage = normalizePageResult(
    { id: 'home', path: '/index.html' },
    {
      violations: [
        {
          id: 'image-alt',
          impact: 'serious',
          description: 'desc',
          help: 'help',
          helpUrl: '',
          nodes: [{ target: ['img#hero-a'], impact: 'serious', html: '<img id="hero-a" src="a.png">' }],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );
  const seriousBaseline = createBaselineFromReport(makeReport([seriousBasePage], narrowedScope));
  const escalatedPage = normalizePageResult(
    { id: 'home', path: '/index.html' },
    {
      violations: [
        {
          id: 'image-alt',
          impact: 'critical',
          description: 'desc',
          help: 'help',
          helpUrl: '',
          nodes: [
            { target: ['img#hero-a'], impact: 'critical', html: '<img id="hero-a" src="a.png">' },
            { target: ['img#hero-b'], impact: 'critical', html: '<img id="hero-b" src="b.png">' },
          ],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );
  const dEscalated = compareAgainstBaseline(seriousBaseline, [escalatedPage], ['critical'], baseScope);
  assert.equal(dEscalated.scopeChanged, true);
  assert.equal(dEscalated.groups[0]?.escalatedCount, 1);
  assert.equal(dEscalated.groups[0]?.confidentNewCount, 0);
  assert.equal(dEscalated.groups[0]?.ambiguousCount, 1);
  assert.equal(dEscalated.groups[0]?.ciSignal, 'FAIL_REGRESSION');
  const escGate = evaluateGateStatus(makeReport([escalatedPage], baseScope), ['critical'], dEscalated);
  assert.equal(escGate.status, 'BLOCKED');
  assert.equal(escGate.exitCode, 1);
  assert.match(renderHtmlReport(makeReport([escalatedPage], baseScope), dEscalated, ['critical']), /GATE: BLOCKED/);

  // 6. Identical scope with a genuinely new critical finding -> BLOCKED (exitCode 1)
  const dSameNew = compareAgainstBaseline(narrowBaseline, [twoFindingsPage], ['critical', 'serious'], narrowedScope);
  assert.equal(dSameNew.scopeChanged, false);
  assert.equal(dSameNew.groups[0]?.confidentNewCount, 1);
  assert.equal(dSameNew.groups[0]?.ciSignal, 'FAIL_REGRESSION');
  const sameNewGate = evaluateGateStatus(makeReport([twoFindingsPage], narrowedScope), ['critical', 'serious'], dSameNew);
  assert.equal(sameNewGate.status, 'BLOCKED');
  assert.equal(sameNewGate.exitCode, 1);

  // 7. Identical scope with a resolved finding -> normal resolved & CLEAR
  const dSameResolved = compareAgainstBaseline(baseline, [oneFindingPage], ['critical', 'serious'], baseScope);
  assert.equal(dSameResolved.scopeChanged, false);
  assert.equal(dSameResolved.groups[0]?.confidentResolvedCount, 1);
  assert.equal(dSameResolved.groups[0]?.ciSignal, 'PASS_NO_REGRESSION');
  assert.equal(evaluateGateStatus(baseReport, ['critical', 'serious'], dSameResolved).status, 'CLEAR');

  // 8. Empty baseline + zero current under changed exclude/tags/include/disableRules -> REVIEW (never CLEAR)
  for (const variant of [
    { ...baseScope, tags: ['wcag2a', 'wcag2aa'] },
    { ...baseScope, include: ['main'] },
    { ...baseScope, exclude: ['#ads', '#widget'] },
    { ...baseScope, disableRules: ['region'] },
  ]) {
    const dv = compareAgainstBaseline(emptyBaseline, [zeroFindingPage], ['critical', 'serious'], variant);
    assert.equal(dv.scopeChanged, true);
    assert.equal(evaluateGateStatus(emptyBaseReport, ['critical', 'serious'], dv).status, 'REVIEW');
  }
});
test('unit: watchDirectoryRecursive throws ConfigError when directory limit is exceeded', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'a11ylens-watch-limit-'));
  try {
    await mkdir(join(rootDir, 'a'), { recursive: true });
    await mkdir(join(rootDir, 'b'), { recursive: true });
    await mkdir(join(rootDir, 'c'), { recursive: true });
    await assert.rejects(() => watchDirectoryRecursive(rootDir, () => undefined, 2), ConfigError);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('unit: HTML report renders scopeChanged and pathChangedPages warnings even with zero rule diffs', () => {
  const report: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v22', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    scanScope: { tags: ['wcag2aa'] },
    pages: [
      normalizePageResult(
        { id: 'home', path: '/v2/index.html' },
        { violations: [], incomplete: [], passes: [], inapplicable: [] }
      ),
    ],
  };
  const baseline: BaselineDocument = {
    schemaVersion: '1.0.0',
    algorithmVersion: 'hybrid-v1',
    scanScope: { tags: ['wcag2a'] },
    pages: [{ pageId: 'home', path: '/v1/index.html', rules: [] }],
  };
  const diff = compareAgainstBaseline(baseline, report.pages, ['critical', 'serious'], report.scanScope);
  assert.equal(diff.scopeChanged, true);
  assert.equal(diff.pathChangedPages.length, 1);

  const html = renderHtmlReport(report, diff, ['critical', 'serious']);
  assert.match(html, /GATE: REVIEW/);
  assert.match(html, /Scan scope changed:/);
  assert.match(html, /Baseline page routes changed \(1\):/);
  assert.match(html, /\/v1\/index\.html/);
  assert.match(html, /\/v2\/index\.html/);
  assert.match(html, /SCOPE CHANGED <strong>YES<\/strong>/);
  assert.match(html, /PATH CHANGED <strong>1<\/strong>/);
});

test('unit: normalizeSarifArtifactUri strips query strings/fragments and normalizes trailing slashes', () => {
  assert.equal(normalizeSarifArtifactUri('/'), 'index.html');
  assert.equal(normalizeSarifArtifactUri('/?utm_source=ci#top'), 'index.html');
  assert.equal(normalizeSarifArtifactUri('/products?sort=asc#list'), 'products');
  assert.equal(normalizeSarifArtifactUri('/about/?tab=team'), 'about/index.html');
  assert.equal(normalizeSarifArtifactUri('/docs/guide.html?v=2#intro'), 'docs/guide.html');

  const report: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v22', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [
      normalizePageResult(
        { id: 'products', path: '/products?sort=asc#top' },
        {
          violations: [
            {
              id: 'image-alt',
              impact: 'critical',
              description: 'Images must have alt',
              help: 'Images must have alt',
              helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/image-alt',
              nodes: [{ target: ['img'], html: '<img>', impact: 'critical' }],
            },
          ],
          incomplete: [],
          passes: [],
          inapplicable: [],
        }
      ),
    ],
  };
  const sarif = JSON.parse(renderSarifReport(report)) as {
    runs: Array<{ results: Array<{ locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }> }> }>;
  };
  assert.equal(sarif.runs[0]?.results[0]?.locations[0]?.physicalLocation.artifactLocation.uri, 'products');
});

test('unit: runScan throws ConfigError when static dir does not exist or is a file', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'a11ylens-missing-dir-'));
  try {
    const missingCfg = parseConfig(
      {
        configVersion: 1,
        dir: join(tempDir, 'does-not-exist'),
        pages: [{ id: 'home', path: '/index.html' }],
      },
      tempDir
    );
    await assert.rejects(() => runScan(missingCfg), ConfigError);

    const filePath = join(tempDir, 'not-a-dir.txt');
    await writeFile(filePath, 'hello', 'utf8');
    const fileCfg = parseConfig(
      {
        configVersion: 1,
        dir: filePath,
        pages: [{ id: 'home', path: '/index.html' }],
      },
      tempDir
    );
    await assert.rejects(() => runScan(fileCfg), ConfigError);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('unit: watchDirectoryRecursive ignores output paths inside dir, discoverHtmlPages skips report.html, and live limit overflow invokes onError', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'a11ylens-watch-ignore-'));
  let stopWatch: (() => void) | undefined;
  try {
    await writeFile(join(rootDir, 'index.html'), '<h1>Home</h1>', 'utf8');
    await mkdir(join(rootDir, 'a11ylens-report', 'screenshots'), { recursive: true });
    const cfg = parseConfig(
      {
        configVersion: 1,
        dir: rootDir,
        pages: [{ id: 'index', path: '/index.html' }],
        reportJsonPath: 'a11ylens-report/report.json',
        reportHtmlPath: 'a11ylens-report/report.html',
        screenshots: true,
      },
      rootDir
    );
    const ignore = collectWatchIgnorePaths(cfg);

    await writeFile(cfg.reportHtmlPath, '<html>report</html>', 'utf8');
    const discovered = await discoverHtmlPages(rootDir, 25, ignore);
    assert.deepEqual(
      discovered.map((p) => p.path),
      ['/index.html'],
      'discoverHtmlPages must exclude report.html inside a11ylens-report'
    );

    let changeCount = 0;
    let limitError: Error | undefined;
    stopWatch = await watchDirectoryRecursive(
      rootDir,
      () => {
        changeCount += 1;
      },
      2,
      {
        ...ignore,
        onError: (err) => {
          limitError = err;
        },
      }
    );

    // Writing to ignored report/screenshot files must not trigger onChange
    await writeFile(cfg.reportJsonPath, '{"ok":true}', 'utf8');
    await writeFile(cfg.reportHtmlPath, '<html>updated</html>', 'utf8');
    await writeFile(join(rootDir, 'a11ylens-report', 'screenshots', 'home-0.png'), 'png', 'utf8');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(changeCount, 0, 'Output writes inside watched dir must not self-trigger watch mode');

    // Creating directories beyond maxDirs=2 while watching must invoke onError
    await mkdir(join(rootDir, 'sub1'), { recursive: true });
    await mkdir(join(rootDir, 'sub2'), { recursive: true });
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(limitError instanceof ConfigError, 'Live watch directory limit overflow must invoke onError with ConfigError');
  } finally {
    stopWatch?.();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('unit: formatUsage documents all CLI flags and parseCliArgs accepts hyphen-prefixed paths while rejecting missing flag values', () => {
  const usage = formatUsage();
  for (const flag of [
    '--config',
    '--dir',
    '--origin',
    '--sarif',
    '--viewport',
    '--color-scheme',
    '--screenshots',
    '--watch',
    '--force',
    '--json',
    '--version',
    '--help',
  ]) {
    assert.ok(usage.includes(flag), `Usage output missing flag ${flag}`);
  }

  const parsedDir = parseCliArgs(['node', 'cli.js', 'scan', '--dir', '-drafts']);
  assert.equal(parsedDir.dir, '-drafts');
  const parsedCfg = parseCliArgs(['node', 'cli.js', 'scan', '--config', '-my-config.json']);
  assert.equal(parsedCfg.configPath, '-my-config.json');

  assert.throws(() => parseCliArgs(['node', 'cli.js', 'scan', '--config', '--watch']), ConfigError);
  assert.throws(() => parseCliArgs(['node', 'cli.js', 'scan', '--config', '-v']), ConfigError);
});

test('unit: security #1 rejects dangling symlinks, screenshot dir symlinks, and symlinked runInit target', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'a11ylens-dangling-'));
  const proj = join(parent, 'proj');
  const outsideTarget = join(parent, 'outside-never-created.json');
  const outsideDir = join(parent, 'outside-dir');
  try {
    await mkdir(proj, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    // Dangling symlink for report.json
    const danglingLink = join(proj, 'dangling-report.json');
    await symlink(outsideTarget, danglingLink);
    assert.throws(
      () => resolveContainedOutputPath('dangling-report.json', 'reportJsonPath', proj),
      ConfigError
    );

    // Dangling symlink for runInit
    const initLink = join(proj, '.a11ylens.json');
    await symlink(outsideTarget, initLink);
    await assert.rejects(() => runInit('.a11ylens.json', proj), ConfigError);

    // Symlinked screenshots directory escaping project root
    await mkdir(join(proj, 'out'), { recursive: true });
    await symlink(outsideDir, join(proj, 'out', 'screenshots'));
    assert.throws(
      () =>
        parseConfig(
          {
            configVersion: 1,
            origin: 'http://127.0.0.1:4173',
            pages: [{ id: 'home', path: '/' }],
            reportHtmlPath: 'out/report.html',
            screenshots: true,
          },
          proj
        ),
      ConfigError
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('unit: security #2 & #7 enforce WebSocket origin isolation, reject data: document redirects, and block .. page paths', () => {
  const origin = 'http://127.0.0.1:4173';
  assert.equal(isAllowedWebSocketUrl('ws://127.0.0.1:4173/socket', origin), true);
  assert.equal(isAllowedWebSocketUrl('wss://evil.example/exfil', origin), false);
  assert.equal(isAllowedWebSocketUrl('ws://127.0.0.1:9999/other', origin), false);
  assert.equal(isAllowedWebSocketUrl('wss://127.0.0.1/socket', 'http://127.0.0.1'), false);
  assert.equal(isAllowedWebSocketUrl('ws://127.0.0.1/socket', 'ftp://127.0.0.1'), false);

  assert.equal(isAllowedDocumentUrl('http://127.0.0.1:4173/page', origin), true);
  assert.equal(isAllowedDocumentUrl('data:text/html,<h1>spoof</h1>', origin), false);
  assert.equal(isAllowedDocumentUrl('https://evil.example/', origin), false);

  assert.throws(() => validatePagePath('/../secret.html'), ConfigError);
  assert.throws(() => validatePagePath('/%2e%2e/secret.html'), ConfigError);
  assert.throws(() => validatePagePath('/docs/../../etc/passwd'), ConfigError);
  assert.equal(validatePagePath('/docs/v1..v2/index.html'), '/docs/v1..v2/index.html');

  assert.equal(normalizeSarifArtifactUri('/../secret.html'), 'secret.html');
  assert.equal(normalizeSarifArtifactUri('/a/%2e%2e/b.html'), 'a/b.html');
});

test('unit: security #4 sanitizes Markdown/HTML injection characters in GITHUB_STEP_SUMMARY cells', () => {
  const dirty = '/page` | <script>alert(1)</script> | [evil](https://x)\n| row2';
  const clean = sanitizeMarkdownTableCell(dirty);
  assert.equal(clean.includes('<'), false);
  assert.equal(clean.includes('>'), false);
  assert.equal(clean.includes('\n'), false);
  assert.match(clean, /\\\|/);
  assert.equal(clean.includes('`'), false);
});

test('unit: security #5 prevents Object.prototype key collisions in CURATED_GUIDANCE, IMPACT_RANK, and baseline validation', () => {
  assert.equal(getGuidanceForRule('toString'), null);
  assert.equal(getGuidanceForRule('constructor'), null);
  assert.equal(getGuidanceForRule('__proto__'), null);

  assert.throws(
    () =>
      validateBaselineDocument({
        schemaVersion: '1.0.0',
        algorithmVersion: 'hybrid-v1',
        pages: [
          {
            pageId: 'home',
            path: '/',
            rules: [
              {
                ruleId: 'image-alt',
                count: 1,
                nodes: [{ tokens: [], shapeKey: 'abc', impact: 'toString' }],
              },
            ],
          },
        ],
      }),
    TypeError
  );
});

test('unit: security #6 & #8 cap oversized JSON-LD scripts and support atomic file writes', async () => {
  const hugeJson = `{"@context":"https://schema.org","pad":"${'a'.repeat(300_000)}"}`;
  const raw: RawAgentDomData = {
    hasMainLandmark: true,
    hasNavLandmark: true,
    hasTitle: true,
    hasLang: true,
    hasMetaDescription: true,
    hasCanonical: true,
    headings: [{ level: 1, text: 'Title', hidden: false }],
    jsonLdScripts: [hugeJson, '{"@context":"https://schema.org","@type":"WebPage"}'],
    openGraphProperties: ['og:title', 'og:type', 'og:url'],
    tableCount: 0,
    semanticTableCount: 0,
    visibleTextChars: 100,
    markupChars: 400,
    formCount: 0,
    controls: [],
  };
  const snap = evaluateAgentReadiness(raw);
  assert.equal(snap.jsonLdInvalidCount, 1, 'Oversized JSON-LD script must be rejected without parsing');
  assert.equal(snap.jsonLdValidCount, 1);

  const dir = await mkdtemp(join(tmpdir(), 'a11ylens-atomic-'));
  try {
    const target = join(dir, 'nested', 'out.json');
    await writeFileAtomic(target, '{"ok":true}\n');
    const linkDir = join(dir, 'sym-parent');
    await symlink(join(dir, 'nested'), linkDir);
    await assert.rejects(() => writeFileAtomic(join(linkDir, 'escaped.json'), '{}'), ConfigError);
    const content = await (await import('node:fs/promises')).readFile(target, 'utf8');
    assert.equal(content, '{"ok":true}\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unit: writeFileAtomic and writeBaselineFile reject ancestor symlinks (project/symlinked-parent/real-sub/file)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a11ylens-ancestor-'));
  const outside = await mkdtemp(join(tmpdir(), 'a11ylens-outside-'));
  try {
    const realSub = join(outside, 'real-subdirectory');
    await mkdir(realSub, { recursive: true });
    const symlinkedParent = join(dir, 'symlinked-parent');
    await symlink(outside, symlinkedParent);

    const escapedReportPath = join(symlinkedParent, 'real-subdirectory', 'report.json');
    await assert.rejects(
      () => writeFileAtomic(escapedReportPath, '{"escaped":true}\n'),
      ConfigError,
      'writeFileAtomic must reject symlinked ancestor even when immediate parent is a real subdirectory'
    );

    const escapedBaselinePath = join(symlinkedParent, 'real-subdirectory', 'baseline.json');
    await assert.rejects(
      () =>
        writeBaselineFile(escapedBaselinePath, {
          schemaVersion: '1.0.0',
          algorithmVersion: 'hybrid-v1',
          pages: [],
        }),
      ConfigError,
      'writeBaselineFile must share writeFileAtomic ancestor-symlink safeguards'
    );

    const directSymlinkBaseline = join(dir, 'direct-baseline-link.json');
    await symlink(join(outside, 'target.json'), directSymlinkBaseline);
    await assert.rejects(
      () =>
        writeBaselineFile(directSymlinkBaseline, {
          schemaVersion: '1.0.0',
          algorithmVersion: 'hybrid-v1',
          pages: [],
        }),
      ConfigError,
      'writeBaselineFile must reject dangling or direct symlink targets'
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('unit: JSON-LD 256 KiB cap enforces UTF-8 byte length rather than UTF-16 character count', () => {
  // 100,000 CJK chars = 100,000 JS chars (< 262,144), but 300,000 UTF-8 bytes (> 262,144)
  const multibyteJson = `{"@context":"https://schema.org","text":"${'中'.repeat(100_000)}"}`;
  assert.ok(multibyteJson.length < 262_144, 'Test payload must have fewer than 262,144 UTF-16 code units');
  assert.ok(Buffer.byteLength(multibyteJson, 'utf8') > 262_144, 'Test payload must exceed 262,144 UTF-8 bytes');

  const raw: RawAgentDomData = {
    hasMainLandmark: true,
    hasNavLandmark: true,
    hasTitle: true,
    hasLang: true,
    hasMetaDescription: true,
    hasCanonical: true,
    headings: [{ level: 1, text: 'Unicode', hidden: false }],
    jsonLdScripts: [multibyteJson, '{"@context":"https://schema.org","@type":"Article"}'],
    openGraphProperties: ['og:title', 'og:type', 'og:url'],
    tableCount: 0,
    semanticTableCount: 0,
    visibleTextChars: 100,
    markupChars: 400,
    formCount: 0,
    controls: [],
  };
  const snap = evaluateAgentReadiness(raw);
  assert.equal(snap.jsonLdInvalidCount, 1, 'Multibyte JSON-LD exceeding 256 KiB UTF-8 must be rejected');
  assert.equal(snap.jsonLdValidCount, 1);
});

test('unit: loop regression LOOP-02 sanitizes malicious screenshotPath hrefs in HTML report', () => {
  const basePage = normalizePageResult(
    { id: 'shot-xss', path: '/index.html', label: 'Shot XSS' },
    { violations: [], incomplete: [], passes: [], inapplicable: [] }
  );
  const badPaths = [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    '//evil.example/shot.png',
    '../secret.png',
    'screenshots\\evil.png',
  ];
  for (const bad of badPaths) {
    const html = renderHtmlReport({
      schemaVersion: SCHEMA_VERSION,
      disclaimer: AUTOMATED_ONLY_DISCLAIMER,
      runtime: { nodeVersion: 'v22', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
      pages: [{ ...basePage, screenshotPath: bad }],
    });
    assert.equal(html.includes(`href="${bad}"`), false, `Unsafe screenshotPath must not be emitted as href: ${bad}`);
    assert.equal(html.includes('href="javascript:'), false);
    assert.equal(html.includes('href="data:'), false);
    assert.equal(html.includes('href="file:'), false);
  }

  const safeHtml = renderHtmlReport({
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v22', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [{ ...basePage, screenshotPath: 'screenshots/home-0.png' }],
  });
  assert.match(safeHtml, /href="screenshots\/home-0\.png"/);
});

test('unit: loop regression LOOP-03 escapes form-feed and NUL in escapeCssAttrValue', () => {
  assert.equal(escapeCssAttrValue('a\fb'), 'a\\c b');
  assert.equal(escapeCssAttrValue('a\0b'), 'a\uFFFDb');
  assert.equal(escapeCssAttrValue('a\nb\rc'), 'a\\a b\\d c');
});

test('unit: loop regression LOOP-06 encodes SARIF artifactLocation.uri per RFC 3986, blocks double-encoded traversal, and deduplicates tags', () => {
  const page = normalizePageResult(
    { id: 'sarif-edge', path: '/%252e%252e/javascript:alert(1)/page with spaces.html', label: 'Edge' },
    {
      violations: [
        {
          id: 'image-alt',
          impact: 'critical',
          description: 'Images must have alternate text',
          help: 'Images must have alternate text',
          helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/image-alt',
          tags: ['accessibility', 'wcag2a', 'accessibility'],
          nodes: [{ target: ['img#hero'], impact: 'critical', html: '<img id="hero">' }],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );
  const sarif = JSON.parse(
    renderSarifReport({
      schemaVersion: SCHEMA_VERSION,
      disclaimer: AUTOMATED_ONLY_DISCLAIMER,
      runtime: { nodeVersion: 'v22', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
      pages: [page],
    })
  ) as {
    runs: Array<{
      tool: { driver: { rules: Array<{ properties: { tags: string[] } }> } };
      results: Array<{ locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }> }>;
    }>;
  };
  const uri = sarif.runs[0]?.results[0]?.locations[0]?.physicalLocation.artifactLocation.uri ?? '';
  assert.equal(uri.includes('..'), false, `Double-encoded traversal must be stripped: ${uri}`);
  assert.equal(uri.includes('javascript:'), false, `Colon must be percent-encoded in SARIF URI: ${uri}`);
  assert.equal(uri.includes(' '), false, `Spaces must be percent-encoded in SARIF URI: ${uri}`);
  assert.equal(uri, 'javascript%3Aalert(1)/page%20with%20spaces.html');

  const tags = sarif.runs[0]?.tool.driver.rules[0]?.properties.tags ?? [];
  assert.deepEqual(tags, ['accessibility', 'wcag2a']);
});

test('unit: loop regression LOOP-09 fails baseline gate when any regressed node matches failOnImpact even if highest impact is omitted', () => {
  const emptyPage = normalizePageResult(
    { id: 'home', path: '/index.html', label: 'Home' },
    { violations: [], incomplete: [], passes: [], inapplicable: [] }
  );
  const baseline = createBaselineFromReport({
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v22', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [emptyPage],
  });
  const regressedPage = normalizePageResult(
    { id: 'home', path: '/index.html', label: 'Home' },
    {
      violations: [
        {
          id: 'button-name',
          impact: 'critical',
          description: 'Buttons must have discernible text',
          help: 'Buttons must have discernible text',
          helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/button-name',
          tags: ['wcag2a'],
          nodes: [
            { target: ['button#a'], impact: 'critical', html: '<button id="a"></button>' },
            { target: ['button#b'], impact: 'serious', html: '<button id="b"></button>' },
          ],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );
  const diff = compareAgainstBaseline(baseline, [regressedPage], ['serious']);
  assert.equal(diff.groups[0]?.ciSignal, 'FAIL_REGRESSION');
  assert.equal(diff.summary.failCount, 1);
});

test('unit: loop regression LOOP-10, LOOP-11, LOOP-13, LOOP-14 harden output dir checks, CLI flags, % filenames, and strict config types', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'a11ylens-loop10-14-'));
  try {
    // LOOP-10: reject existing directory & in-project symlinked parent directory up front
    const realOut = join(tempDir, 'real-out');
    const linkedOut = join(tempDir, 'linked-out');
    await mkdir(realOut, { recursive: true });
    await symlink(realOut, linkedOut);
    assert.throws(() => resolveContainedOutputPath('real-out', 'reportSarifPath', tempDir), /existing directory/);
    assert.throws(() => resolveContainedOutputPath('linked-out/report.sarif', 'reportSarifPath', tempDir), /symbolic link/);

    // LOOP-11: reject empty --viewport=, mutually exclusive --dir/--origin, and --config with --dir/--origin
    assert.throws(() => parseCliArgs(['node', 'cli.js', 'scan', '--dir', './site', '--viewport=']), /non-empty/);
    assert.throws(() => parseCliArgs(['node', 'cli.js', 'scan', '--dir', './site', '--origin', 'http://localhost:3000']), /mutually exclusive/);
    assert.throws(() => parseCliArgs(['node', 'cli.js', 'scan', '--config', 'a.json', '--dir', './site']), /cannot be combined/);

    // LOOP-13: discoverHtmlPages encodes % in filenames so validatePagePath succeeds
    await writeFile(join(tempDir, '100%.html'), '<!doctype html><title>Pct</title>', 'utf8');
    const discovered = await discoverHtmlPages(tempDir);
    assert.equal(discovered[0]?.path, '/100%25.html');
    const cfgFromDiscovered = parseConfig({ configVersion: 1, dir: tempDir, pages: discovered }, tempDir);
    assert.equal(cfgFromDiscovered.pages[0]?.path, '/100%25.html');

    // LOOP-14: strict type validation rejects boolean/string/array coercions
    assert.throws(() => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'a', path: '/index.html' }], maxPages: true }, tempDir));
    assert.throws(() => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'a', path: '/index.html' }], concurrency: true }, tempDir));
    assert.throws(() => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'a', path: '/index.html' }], navigationTimeoutMs: '5000' }, tempDir));
    assert.throws(() => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'a', path: ['/index.html'] }] }, tempDir));
    assert.throws(() => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'a', path: '/index.html' }], screenshots: 'yes' }, tempDir));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('unit: loop regression LOOP-16 marks baseline violation moved to incomplete as REVIEW_INDETERMINATE without masking real regressions', () => {
  const mkNode = (id: string, impact: 'critical' | 'serious' = 'critical') => ({
    target: [`#${id}`],
    impact,
    html: `<img id="${id}" src="${id}.png">`,
  });
  const basePage = normalizePageResult(
    { id: 'home', path: '/index.html', label: 'Home' },
    {
      violations: [
        {
          id: 'image-alt',
          impact: 'critical',
          description: 'd',
          help: 'h',
          helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/image-alt',
          tags: ['wcag2a'],
          nodes: [mkNode('hero'), mkNode('banner')],
        },
      ],
      incomplete: [],
      passes: [],
      inapplicable: [],
    }
  );
  const baseline = createBaselineFromReport({
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'v22', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
    pages: [basePage],
  });

  // Case A: #hero moved to incomplete, #banner truly resolved -> must NOT mark #hero resolved; gate must be REVIEW
  const incOnlyPage = normalizePageResult(
    { id: 'home', path: '/index.html', label: 'Home' },
    {
      violations: [],
      incomplete: [
        {
          id: 'image-alt',
          impact: 'critical',
          description: 'd',
          help: 'h',
          helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/image-alt',
          tags: ['wcag2a'],
          nodes: [mkNode('hero')],
        },
      ],
      passes: [],
      inapplicable: [],
    }
  );
  const diffA = compareAgainstBaseline(baseline, [incOnlyPage], ['critical', 'serious']);
  assert.equal(diffA.groups[0]?.confidentResolvedCount, 1, 'Only truly removed #banner should be resolved');
  assert.equal(diffA.groups[0]?.ambiguousCount, 1, '#hero moved to incomplete must be ambiguous');
  assert.equal(diffA.groups[0]?.ciSignal, 'REVIEW_INDETERMINATE');
  const gateA = evaluateGateStatus(
    {
      schemaVersion: SCHEMA_VERSION,
      disclaimer: AUTOMATED_ONLY_DISCLAIMER,
      runtime: { nodeVersion: 'v22', playwrightVersion: '1.65.2', chromiumVersion: 'u', axeCoreVersion: '4.14.1' },
      pages: [incOnlyPage],
    },
    ['critical', 'serious'],
    diffA
  );
  assert.equal(gateA.status, 'REVIEW');
  assert.equal(gateA.exitCode, 0);

  // Case B: mixed — #hero moved to incomplete AND #new-bug added as violation -> FAIL_REGRESSION must NOT be masked
  const mixedPage = normalizePageResult(
    { id: 'home', path: '/index.html', label: 'Home' },
    {
      violations: [
        {
          id: 'image-alt',
          impact: 'critical',
          description: 'd',
          help: 'h',
          helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/image-alt',
          tags: ['wcag2a'],
          nodes: [mkNode('banner'), mkNode('new-bug'), mkNode('new-bug-2')],
        },
      ],
      incomplete: [
        {
          id: 'image-alt',
          impact: 'critical',
          description: 'd',
          help: 'h',
          helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/image-alt',
          tags: ['wcag2a'],
          nodes: [mkNode('hero')],
        },
      ],
      passes: [],
      inapplicable: [],
    }
  );
  const diffB = compareAgainstBaseline(baseline, [mixedPage], ['critical', 'serious']);
  assert.equal(diffB.groups[0]?.ciSignal, 'FAIL_REGRESSION');
  assert.equal(diffB.groups[0]?.countDelta, 1);
  assert.equal(diffB.groups[0]?.confidentResolvedCount, 0);
  assert.ok(diffB.groups[0]?.findings.some((f) => f.reason === 'moved-to-incomplete-requires-manual-review'));
});

test('unit: loop regression LOOP-18 & LOOP-19 validate SARIF/screenshot collisions and strict viewport/page/null output types', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'a11ylens-loop18-19-'));
  try {
    // LOOP-18: shared validateOutputPathCollisions rejects SARIF overlapping screenshots dir (exact, descendant, ancestor)
    assert.throws(
      () =>
        validateOutputPathCollisions([
          ['reportSarifPath', join(tempDir, 'a11ylens-report', 'screenshots')],
          ['screenshots', join(tempDir, 'a11ylens-report', 'screenshots')],
        ]),
      ConfigError
    );
    assert.throws(
      () =>
        validateOutputPathCollisions([
          ['reportSarifPath', join(tempDir, 'a11ylens-report', 'screenshots', 'out.sarif')],
          ['screenshots', join(tempDir, 'a11ylens-report', 'screenshots')],
        ]),
      ConfigError
    );

    // LOOP-19: strict types for viewport object, page id/label, explicit null output paths, and origin/dir types
    assert.throws(
      () => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'a', path: '/index.html' }], viewport: { width: '800', height: 600 } }, tempDir),
      ConfigError
    );
    assert.throws(
      () => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'a', path: '/index.html' }], viewport: { width: 800, height: '600' } }, tempDir),
      ConfigError
    );
    assert.throws(
      () => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 42, path: '/index.html' }] }, tempDir),
      ConfigError
    );
    assert.throws(
      () => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'a', path: '/index.html', label: true }] }, tempDir),
      ConfigError
    );
    assert.throws(
      () => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'a', path: '/index.html' }], reportHtmlPath: null }, tempDir),
      ConfigError
    );
    assert.throws(
      () => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'a', path: '/index.html' }], reportJsonPath: null }, tempDir),
      ConfigError
    );
    assert.throws(
      () => parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'a', path: '/index.html' }], baselinePath: null }, tempDir),
      ConfigError
    );
    assert.throws(
      () => parseConfig({ configVersion: 1, dir: tempDir, origin: 123, pages: [{ id: 'a', path: '/index.html' }] }, tempDir),
      ConfigError
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('unit: loop regression LOOP-20 preserves distinct percent-encoded SARIF filenames without weakening traversal protection', () => {
  assert.equal(normalizeSarifArtifactUri('/%2520.html'), '%2520.html');
  assert.equal(normalizeSarifArtifactUri('/%20.html'), '%20.html');
  assert.notEqual(normalizeSarifArtifactUri('/%2520.html'), normalizeSarifArtifactUri('/%20.html'));
  assert.equal(normalizeSarifArtifactUri('/100%25.html'), '100%25.html');
  assert.equal(normalizeSarifArtifactUri('/%252e%252e/safe.html'), 'safe.html');
  assert.equal(normalizeSarifArtifactUri('/%2e%2e/safe.html'), 'safe.html');
  assert.equal(normalizeSarifArtifactUri('/caf%C3%A9.html'), 'caf%C3%A9.html');
});

test('unit: loop regression LOOP-17 fails closed when newCDPSession or Fetch.enable rejects and never invokes page.goto', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'a11ylens-loop17-failclosed-'));
  try {
    await writeFile(join(tempDir, 'index.html'), '<!doctype html><html lang="en"><head><title>T</title></head><body><h1>Hi</h1></body></html>', 'utf8');
    const cfg = parseConfig({ configVersion: 1, dir: tempDir, pages: [{ id: 'home', path: '/index.html' }] }, tempDir);

    // Case 1: newCDPSession() rejects -> ScanError(BROWSER_LAUNCH_FAILED), goto never called, browser closed
    let gotoCalls1 = 0;
    let browserClosed1 = false;
    await assert.rejects(
      () =>
        runScan(cfg, {
          launchBrowser: async () =>
            ({
              version: () => 'fake',
              newContext: async () => ({
                route: async () => {},
                newPage: async () => ({
                  on: () => {},
                  goto: async () => {
                    gotoCalls1 += 1;
                    return { ok: () => true, status: () => 200 };
                  },
                  close: async () => {},
                }),
                newCDPSession: async () => {
                  throw new Error('CDP session creation refused');
                },
                close: async () => {},
              }),
              close: async () => {
                browserClosed1 = true;
              },
            }) as unknown as import('playwright').Browser,
        }),
      (err: unknown) => err instanceof ScanError && err.code === 'BROWSER_LAUNCH_FAILED'
    );
    assert.equal(gotoCalls1, 0, 'page.goto() must NEVER be called when newCDPSession() fails');
    assert.equal(browserClosed1, true, 'browser.close() must still run on CDP session failure');

    // Case 2: Fetch.enable rejects -> ScanError(BROWSER_LAUNCH_FAILED), goto never called, cdp detached, browser closed
    let gotoCalls2 = 0;
    let cdpDetached2 = false;
    let browserClosed2 = false;
    await assert.rejects(
      () =>
        runScan(cfg, {
          launchBrowser: async () =>
            ({
              version: () => 'fake',
              newContext: async () => ({
                route: async () => {},
                newPage: async () => ({
                  on: () => {},
                  goto: async () => {
                    gotoCalls2 += 1;
                    return { ok: () => true, status: () => 200 };
                  },
                  close: async () => {},
                }),
                newCDPSession: async () => ({
                  send: async (method: string) => {
                    if (method === 'Fetch.enable') throw new Error('Fetch.enable unsupported');
                  },
                  on: () => {},
                  detach: async () => {
                    cdpDetached2 = true;
                  },
                }),
                close: async () => {},
              }),
              close: async () => {
                browserClosed2 = true;
              },
            }) as unknown as import('playwright').Browser,
        }),
      (err: unknown) => err instanceof ScanError && err.code === 'BROWSER_LAUNCH_FAILED'
    );
    assert.equal(gotoCalls2, 0, 'page.goto() must NEVER be called when Fetch.enable fails');
    assert.equal(cdpDetached2, true, 'CDP session must be detached when Fetch.enable fails');
    assert.equal(browserClosed2, true, 'browser.close() must still run on Fetch.enable failure');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('unit: loop regression LOOP-17 treats late Fetch.failRequest and Fetch.continueResponse rejections as terminal across scan lifecycle', async () => {
  const cfg = parseConfig({ configVersion: 1, origin: 'http://127.0.0.1:4173', pages: [{ id: 'home', path: '/index.html' }] }, process.cwd());

  for (const mode of ['lateBlock', 'lateContinue'] as const) {
    let contextClosed = 0;
    let browserClosed = 0;
    let axeCompleted = false;
    let listener: ((payload: Record<string, unknown>) => void) | undefined;

    await assert.rejects(
      () =>
        runScan(cfg, {
          axeScriptPath: 'unused',
          playwrightVersion: 'test',
          axeCoreVersion: 'test',
          launchBrowser: async () =>
            ({
              version: () => 'fake',
              newContext: async () => ({
                route: async () => {},
                newPage: async () => ({
                  on: () => {},
                  once: () => {},
                  goto: async () => ({ ok: () => true, status: () => 200 }),
                  url: () => `${cfg.origin}/index.html`,
                }),
                newCDPSession: async () => ({
                  send: async (method: string) => {
                    if (
                      (mode === 'lateBlock' && method === 'Fetch.failRequest') ||
                      (mode === 'lateContinue' && method === 'Fetch.continueResponse')
                    ) {
                      throw new Error(`injected ${method} failure`);
                    }
                  },
                  on: (_event: string, fn: (payload: Record<string, unknown>) => void) => {
                    listener = fn;
                  },
                  detach: async () => {},
                }),
                close: async () => {
                  contextClosed += 1;
                },
              }),
              close: async () => {
                browserClosed += 1;
              },
            }) as unknown as import('playwright').Browser,
          runAxeOnPage: async () => {
            listener?.({
              requestId: 'req-late-1',
              responseStatusCode: mode === 'lateBlock' ? 302 : 200,
              request: { url: `${cfg.origin}/index.html` },
              resourceType: 'Fetch',
              responseHeaders: mode === 'lateBlock' ? [{ name: 'Location', value: 'http://127.0.0.1:9999/deny' }] : [],
            });
            await new Promise((r) => setImmediate(r));
            axeCompleted = true;
            return { violations: [], incomplete: [], passes: [], inapplicable: [] };
          },
        }),
      (err: unknown) =>
        err instanceof ScanError &&
        err.code === 'NAVIGATION_FAILED' &&
        err.message.includes('Redirect protection failed')
    );

    assert.equal(contextClosed, 1, `${mode}: context must be closed exactly once`);
    assert.equal(browserClosed, 1, `${mode}: browser must be closed`);
    assert.equal(axeCompleted, false, `${mode}: scan must abort and close affected context promptly before runAxeOnPage finishes`);
  }

  // Pending CDP handler race: Fetch.failRequest rejects AFTER runAxeOnPage has already returned.
  let raceContextClosed = 0;
  let raceListener: ((payload: Record<string, unknown>) => void) | undefined;
  await assert.rejects(
    () =>
      runScan(cfg, {
        axeScriptPath: 'unused',
        playwrightVersion: 'test',
        axeCoreVersion: 'test',
        launchBrowser: async () =>
          ({
            version: () => 'fake',
            newContext: async () => ({
              route: async () => {},
              newPage: async () => ({
                on: () => {},
                once: () => {},
                goto: async () => ({ ok: () => true, status: () => 200 }),
                url: () => `${cfg.origin}/index.html`,
              }),
              newCDPSession: async () => ({
                send: async (method: string) => {
                  if (method === 'Fetch.failRequest') {
                    await new Promise((r) => setTimeout(r, 25));
                    throw new Error('delayed Fetch.failRequest failure');
                  }
                },
                on: (_event: string, fn: (payload: Record<string, unknown>) => void) => {
                  raceListener = fn;
                },
                detach: async () => {},
              }),
              close: async () => {
                raceContextClosed += 1;
              },
            }),
            close: async () => {},
          }) as unknown as import('playwright').Browser,
        runAxeOnPage: async () => {
          raceListener?.({
            requestId: 'req-race-1',
            responseStatusCode: 302,
            request: { url: `${cfg.origin}/index.html` },
            resourceType: 'Fetch',
            responseHeaders: [{ name: 'Location', value: 'http://127.0.0.1:9999/deny' }],
          });
          // Return immediately before the 25ms Fetch.failRequest rejection settles
          return { violations: [], incomplete: [], passes: [], inapplicable: [] };
        },
      }),
    (err: unknown) => err instanceof ScanError && err.code === 'NAVIGATION_FAILED'
  );
  assert.equal(raceContextClosed, 1, 'pending CDP command failure must close context and reject scan');

  // Expected teardown cancellation: CDP command rejection during context.close() after scan completion must NOT fail scan.
  let teardownListener: ((payload: Record<string, unknown>) => void) | undefined;
  const okResult = await runScan(cfg, {
    axeScriptPath: 'unused',
    playwrightVersion: 'test',
    axeCoreVersion: 'test',
    launchBrowser: async () =>
      ({
        version: () => 'fake',
        newContext: async () => ({
          route: async () => {},
          newPage: async () => ({
            on: () => {},
            once: () => {},
            goto: async () => ({ ok: () => true, status: () => 200 }),
            url: () => `${cfg.origin}/index.html`,
          }),
          newCDPSession: async () => ({
            send: async (method: string) => {
              if (method === 'Fetch.continueResponse') {
                throw new Error('Target closed during teardown');
              }
            },
            on: (_event: string, fn: (payload: Record<string, unknown>) => void) => {
              teardownListener = fn;
            },
            detach: async () => {},
          }),
          close: async () => {
            teardownListener?.({
              requestId: 'req-teardown-1',
              responseStatusCode: 200,
              request: { url: `${cfg.origin}/index.html` },
              resourceType: 'Fetch',
              responseHeaders: [],
            });
          },
        }),
        close: async () => {},
      }) as unknown as import('playwright').Browser,
    runAxeOnPage: async () => ({ violations: [], incomplete: [], passes: [], inapplicable: [] }),
  });
  assert.equal(okResult.pages[0]?.status, 'ok', 'expected teardown cancellation must not fail a completed scan');
});

test('unit: baseline viewport/color context is retained and compared per page', () => {
  const small = { viewport: { width: 375, height: 812 }, colorScheme: 'light' as const };
  const large = { viewport: { width: 1280, height: 800 }, colorScheme: 'light' as const };
  const raw = {
    violations: [{ id: 'button-name', impact: 'critical', nodes: [{ target: ['#mobile'], html: '<button id="mobile"></button>' }] }],
    incomplete: [], passes: [], inapplicable: [],
  };
  const clear = { violations: [], incomplete: [], passes: [{ id: 'button-name', nodes: [] }], inapplicable: [] };
  const mobilePage = { ...normalizePageResult({ id: 'mobile', path: '/' }, raw), scanContext: small };
  const steadyPage = { ...normalizePageResult({ id: 'steady', path: '/' }, clear), scanContext: small };
  const report: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION, disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { nodeVersion: 'test', playwrightVersion: 'test', chromiumVersion: 'test', axeCoreVersion: 'test' },
    pages: [mobilePage, steadyPage],
  };
  const baseline = validateBaselineDocument(JSON.parse(JSON.stringify(createBaselineFromReport(report))));
  assert.deepEqual(baseline.pages.map((page) => page.scanContext), [small, small]);
  const hiddenPage = { ...normalizePageResult({ id: 'mobile', path: '/' }, clear), scanContext: large };
  const sameContextPage = { ...hiddenPage, scanContext: small };
  const same = compareAgainstBaseline(baseline, [sameContextPage, steadyPage]);
  assert.equal(same.groups[0]?.confidentResolvedCount, 1);
  assert.equal(same.groups[0]?.ciSignal, 'PASS_NO_REGRESSION');
  assert.equal(same.contextChangedPages, undefined);
  const drift = compareAgainstBaseline(baseline, [hiddenPage, steadyPage]);
  assert.equal(drift.groups[0]?.confidentResolvedCount, 0);
  assert.equal(drift.groups[0]?.ciSignal, 'REVIEW_INDETERMINATE');
  assert.equal(drift.groups[0]?.findings[0]?.reason, 'baseline-page-context-changed');
  assert.deepEqual(drift.contextChangedPages?.map((p) => p.pageId), ['mobile']);
  assert.equal(evaluateGateStatus({ ...report, pages: [hiddenPage, steadyPage] }, ['critical'], drift).status, 'REVIEW');
  assert.match(renderHtmlReport({ ...report, pages: [hiddenPage, steadyPage] }, drift), /375×812, light.*1280×800, light/s);

  const newSteady = { ...normalizePageResult({ id: 'steady', path: '/' }, raw), scanContext: small };
  const mixed = compareAgainstBaseline(baseline, [hiddenPage, newSteady]);
  assert.equal(mixed.groups.find((g) => g.pageId === 'steady')?.ciSignal, 'FAIL_REGRESSION');
  assert.equal(evaluateGateStatus({ ...report, pages: [hiddenPage, newSteady] }, ['critical'], mixed).status, 'BLOCKED');

  const legacy = validateBaselineDocument({ ...baseline, pages: baseline.pages.map(({ scanContext: _, ...page }) => page) });
  const legacyDiff = compareAgainstBaseline(legacy, [hiddenPage, steadyPage]);
  assert.equal(legacyDiff.contextChangedPages?.length, 2);
  assert.equal(legacyDiff.contextChangedPages?.[0]?.status, 'context-unknown');
  assert.equal(legacyDiff.groups[0]?.confidentResolvedCount, 0);
  assert.equal(legacyDiff.groups[0]?.findings[0]?.reason, 'baseline-page-context-unknown');

  const legacyRegression = compareAgainstBaseline(legacy, [hiddenPage, newSteady]);
  assert.equal(legacyRegression.groups.find((g) => g.pageId === 'steady')?.ciSignal, 'FAIL_REGRESSION');
  assert.equal(evaluateGateStatus({ ...report, pages: [hiddenPage, newSteady] }, ['critical'], legacyRegression).status, 'BLOCKED');

  // A context change is still review-only when no baseline or current findings exist.
  const emptyBase = createBaselineFromReport({ ...report, pages: [steadyPage] });
  const darkPage = { ...steadyPage, scanContext: { ...small, colorScheme: 'dark' as const } };
  const emptyDrift = compareAgainstBaseline(emptyBase, [darkPage]);
  assert.equal(emptyDrift.groups.length, 0);
  assert.equal(evaluateGateStatus({ ...report, pages: [darkPage] }, ['critical'], emptyDrift).status, 'REVIEW');
});

test('unit: baseline validates optional viewport/color scan context', () => {
  const page = { pageId: 'p', path: '/', rules: [] };
  const base = { schemaVersion: '1.0.0', algorithmVersion: 'hybrid-v1', pages: [page] };
  assert.equal(validateBaselineDocument(base).pages[0]?.scanContext, undefined);
  const valid = { viewport: { width: 1280, height: 720 }, colorScheme: 'light' };
  assert.deepEqual(validateBaselineDocument({ ...base, pages: [{ ...page, scanContext: valid }] }).pages[0]?.scanContext, valid);
  for (const invalid of [null, {}, { ...valid, viewport: null }, { ...valid, viewport: { width: '1280', height: 720 } },
    { ...valid, viewport: { width: 319, height: 720 } }, { ...valid, viewport: { width: 1280, height: 2161 } }, { ...valid, colorScheme: 'auto' }]) {
    assert.throws(() => validateBaselineDocument({ ...base, pages: [{ ...page, scanContext: invalid }] }), /Invalid scanContext/);
  }
});
