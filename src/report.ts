import { writeFileAtomic } from './config.js';
import type { BaselineComparison } from './baseline.js';
import { MANUAL_REVIEW_CHECKLIST, getGuidanceForRule } from './guidance.js';
import type { ImpactLevel } from './config.js';
import { classifyPageFindings, evaluateGateStatus, type NormalizedFinding, type PageScanRecord, type ScanReportOutput } from './normalize.js';

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function sanitizeExternalHref(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

export function sanitizeRelativeAssetHref(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\') || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return null;
  }
  const cleanSegments: string[] = [];
  for (const seg of trimmed.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    cleanSegments.push(encodeURIComponent(seg));
  }
  return cleanSegments.length > 0 ? cleanSegments.join('/') : null;
}

function toSafeDomId(raw: string, index: number): string {
  const slug = raw.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return `page-${slug || 'item'}-${index}`;
}

function renderFinding(finding: NormalizedFinding, category: 'violation' | 'incomplete'): string {
  const guide = getGuidanceForRule(finding.ruleId);
  const rawImpact = finding.impact ?? 'unknown';
  const impact =
    rawImpact === 'critical' || rawImpact === 'serious' || rawImpact === 'moderate' || rawImpact === 'minor'
      ? rawImpact
      : 'unknown';
  const safeHref = finding.helpUrl ? sanitizeExternalHref(finding.helpUrl) : null;
  const guidanceHtml = guide
    ? `<dl class="guide-grid">
        <dt>WHY</dt><dd>${escapeHtml(guide.whyItMatters)}</dd>
        <dt>FIX</dt><dd>${escapeHtml(guide.fixPattern)}</dd>
        <dt>VERIFY</dt><dd>${escapeHtml(guide.verifyStep)}</dd>
        ${guide.contextNote ? `<dt>CONTEXT</dt><dd>${escapeHtml(guide.contextNote)}</dd>` : ''}
      </dl>`
    : `<dl class="guide-grid"><dt>GUIDANCE</dt><dd>${escapeHtml(finding.help || finding.description)}</dd></dl>`;

  const nodesHtml = finding.nodes
    .map(
      (node) => `<li>
        <div class="node-head"><span class="node-tag">TARGET</span><code class="selector">${escapeHtml(node.target.join(' '))}</code></div>
        ${node.failureSummary ? `<p class="summary-text">${escapeHtml(node.failureSummary)}</p>` : ''}
        ${node.html ? `<div class="code-frame"><div class="code-bar">DOM SNIPPET</div><pre><code>${escapeHtml(node.html)}</code></pre></div>` : ''}
      </li>`
    )
    .join('');

  return `<details class="finding finding-${escapeHtml(category)} impact-${escapeHtml(impact)}">
    <summary>
      <span class="badge badge-${escapeHtml(impact)}">${escapeHtml(impact.toUpperCase())}</span>
      <code class="rule-id">${escapeHtml(finding.ruleId)}</code>
      <span class="rule-help">${escapeHtml(finding.help || finding.description)}</span>
      <span class="count-pill">${finding.nodes.length} node${finding.nodes.length === 1 ? '' : 's'}</span>
    </summary>
    <div class="finding-body">
      ${guidanceHtml}
      ${safeHref ? `<p class="ref-link"><a href="${escapeHtml(safeHref)}" rel="noopener noreferrer">axe rule documentation &rarr;</a></p>` : ''}
      <ol class="nodes">${nodesHtml}</ol>
    </div>
  </details>`;
}

function renderPageSection(page: PageScanRecord, index: number): string {
  const headingId = toSafeDomId(page.pageId, index);
  const pageStatus = classifyPageFindings(page);
  const pillVariant = pageStatus === 'violations' ? 'fail' : pageStatus === 'review' ? 'review' : 'ok';
  const pillText = pageStatus === 'violations'
    ? `${page.violationNodeCount} VIOLATION${page.violationNodeCount === 1 ? '' : 'S'}`
    : pageStatus === 'review' ? 'REVIEW' : 'CLEAN';
  const idxTag = String(index + 1).padStart(2, '0');
  const blockedWarning =
    page.blockedResources.length > 0
      ? `<div class="warning" role="status">
          <strong>External assets blocked:</strong> Non-loopback subresources were blocked during this local scan, so layout or color-contrast results may differ from production.
          <ul>${page.blockedResources
            .map(
              (b) =>
                `<li><code>${escapeHtml(b.origin)}</code> (${escapeHtml(b.resourceType)}): ${b.count} blocked</li>`
            )
            .join('')}</ul>
        </div>`
      : '';

  const violationsHtml =
    page.violations.length > 0
      ? page.violations.map((v) => renderFinding(v, 'violation')).join('')
      : '<p class="clean-note">// ZERO AUTOMATED VIOLATIONS DETECTED ON INITIAL RENDER</p>';

  const incompleteHtml =
    page.incomplete.length > 0
      ? `<h4>Incomplete — manual review required (${page.incompleteNodeCount})</h4>
         ${page.incomplete.map((i) => renderFinding(i, 'incomplete')).join('')}`
      : '';

  return `<section class="page-section" aria-labelledby="${headingId}">
    <div class="page-head">
      <span class="idx-tag">${idxTag}</span>
      <h3 id="${headingId}">${escapeHtml(page.label ?? page.pageId)}</h3>
      <code class="route-tag">${escapeHtml(page.path)}</code>
      <span class="page-pill page-pill-${pillVariant}">${pillText}</span>
    </div>
    <p class="meta mono">
      VIOLATIONS <strong>${page.violationNodeCount}</strong> &middot;
      INCOMPLETE <strong>${page.incompleteNodeCount}</strong> &middot;
      PASSED <strong>${page.passRuleCount}</strong> &middot;
      INAPPLICABLE <strong>${page.inapplicableRuleCount}</strong>${(() => {
        const safeShot = page.screenshotPath ? sanitizeRelativeAssetHref(page.screenshotPath) : null;
        return safeShot ? ` &middot; <a href="${escapeHtml(safeShot)}">Failure screenshot &rarr;</a>` : '';
      })()}
    </p>
    ${
      page.agentReadiness
        ? (() => {
            const ar = page.agentReadiness;
            const chipClass = (st: string): string =>
              st === 'pass' ? 'agent-ok' : st === 'not-applicable' ? '' : 'agent-warn';
            const allClean = Object.values(ar.pillarStatus).every((st) => st === 'pass' || st === 'not-applicable');
            return `<details class="agent-panel"${ar.issues.length > 0 ? ' open' : ''}>
            <summary class="agent-box">
              <span class="agent-title">AI AGENT USABILITY (${escapeHtml(ar.namingMethod)})</span>
              <span class="agent-chip ${chipClass(ar.pillarStatus.read)}">READ: ${escapeHtml(ar.pillarStatus.read.toUpperCase())}</span>
              <span class="agent-chip ${chipClass(ar.pillarStatus.inspect)}">INSPECT: ${ar.interactiveWithUniqueLocator}/${ar.interactiveTotal} UNIQUE</span>
              <span class="agent-chip ${chipClass(ar.pillarStatus.gather)}">GATHER: DENSITY ${Math.round(ar.textToMarkupRatio * 100)}%${ar.hasJsonLd ? ' &middot; JSON-LD' : ''}</span>
              <span class="agent-chip ${chipClass(ar.pillarStatus.use)}">USE: ${ar.interactiveNamed}/${ar.interactiveTotal} NAMED &middot; ${ar.duplicateControlNameCount} DUP</span>
            </summary>
            ${
              ar.issues.length > 0
                ? `<ul class="agent-issues">${ar.issues
                    .map(
                      (iss) =>
                        `<li><span class="agent-pillar">${escapeHtml(iss.pillar.toUpperCase())}</span> ${escapeHtml(iss.message)}</li>`
                    )
                    .join('')}</ul>`
                : allClean
                  ? '<p class="clean-note agent-clean">// NO HEURISTIC AGENT-USABILITY WARNINGS DETECTED (NOT A WCAG CONFORMANCE CLAIM)</p>'
                  : '<p class="meta agent-clean">Some pillar checks were missing or not applicable; review JSON details.</p>'
            }
          </details>`;
          })()
        : ''
    }
    ${blockedWarning}
    <h4>Automated violations</h4>
    ${violationsHtml}
    ${incompleteHtml}
  </section>`;
}

function renderBaselineSection(diff: BaselineComparison): string {
  const rows = diff.groups
    .map(
      (g) => `<tr>
        <td><code>${escapeHtml(g.pageId)}</code></td>
        <td><code>${escapeHtml(g.ruleId)}</code></td>
        <td class="mono">${g.baselineCount} &rarr; ${g.currentCount} (${g.countDelta >= 0 ? '+' : ''}${g.countDelta})</td>
        <td class="mono">${g.confidentNewCount} new / ${g.escalatedCount} escalated / ${g.unchangedCount} unchanged / ${g.confidentResolvedCount} resolved / ${g.ambiguousCount} ambiguous</td>
        <td><span class="signal signal-${escapeHtml(g.ciSignal.toLowerCase())}">${escapeHtml(g.ciSignal)}</span></td>
      </tr>`
    )
    .join('');

  const missingHtml =
    diff.missingBaselinePages.length > 0
      ? `<div class="warning" role="status">
          <strong>Baseline pages not scanned (${diff.missingBaselinePages.length}):</strong> These pages existed in the baseline but were omitted from the current scan; their previous findings are <strong>not</strong> marked resolved.
          <ul>${diff.missingBaselinePages
            .map(
              (p) =>
                `<li><code>${escapeHtml(p.pageId)}</code> (<code>${escapeHtml(p.path)}</code>) — ${p.baselineViolationCount} baseline violation(s), status: <code>${escapeHtml(p.status)}</code></li>`
            )
            .join('')}</ul>
        </div>`
      : '';

  const scopeChangedHtml = diff.scopeChanged
    ? `<div class="warning" role="status">
        <strong>Scan scope changed:</strong> The active axe-core rule or selector scope differs from the saved baseline. Unmatched findings are marked indeterminate rather than resolved or regressed; regenerate the baseline with <code>a11ylens baseline --force</code> when the new scope is intentional.
      </div>`
    : '';

  const pathChangedHtml =
    diff.pathChangedPages.length > 0
      ? `<div class="warning" role="status">
          <strong>Baseline page routes changed (${diff.pathChangedPages.length}):</strong> These page IDs now point to different route paths than the baseline; findings cannot be compared automatically.
          <ul>${diff.pathChangedPages
            .map(
              (p) =>
                `<li><code>${escapeHtml(p.pageId)}</code>: <code>${escapeHtml(p.baselinePath)}</code> &rarr; <code>${escapeHtml(p.currentPath)}</code> — ${p.baselineViolationCount} baseline violation(s), status: <code>${escapeHtml(p.status)}</code></li>`
            )
            .join('')}</ul>
        </div>`
      : '';

  const contextChanges = diff.contextChangedPages ?? [];
  const formatContext = (context: NonNullable<BaselineComparison['contextChangedPages']>[number]['baselineContext']): string =>
    context ? `${context.viewport.width}×${context.viewport.height}, ${context.colorScheme}` : 'unknown';
  const contextChangedHtml = contextChanges.length > 0
    ? `<div class="warning" role="status">
        <strong>Baseline viewport or color scheme changed or is unknown (${contextChanges.length}):</strong> Resolutions cannot be confirmed. Known different contexts are not compared automatically; legacy baselines retain their existing regression checks. Review the findings and regenerate the baseline explicitly when the context is intentional.
        <ul>${contextChanges.map((p) =>
          `<li><code>${escapeHtml(p.pageId)}</code>: ${escapeHtml(formatContext(p.baselineContext))} &rarr; ${escapeHtml(formatContext(p.currentContext))}</li>`
        ).join('')}</ul>
      </div>`
    : '';

  const emptyRowMessage =
    diff.scopeChanged || diff.pathChangedPages.length > 0 || contextChanges.length > 0 || diff.missingBaselinePages.length > 0
      ? 'No rule-level diffs on scanned pages (see scope/route/context warnings above).'
      : 'No baseline differences on scanned pages.';

  return `<section class="panel" aria-labelledby="baseline-heading">
    <div class="panel-head">
      <h2 id="baseline-heading">Baseline differential</h2>
      <span class="mono panel-meta">ENGINE ${escapeHtml(diff.algorithmVersion)}</span>
    </div>
    <p class="meta mono">
      FAIL <strong>${diff.summary.failCount}</strong> &middot;
      BELOW-THRESHOLD <strong>${diff.summary.warnCount}</strong> &middot;
      INDETERMINATE <strong>${diff.summary.indeterminateCount}</strong> &middot;
      NOT SCANNED <strong>${diff.summary.missingBaselinePageCount}</strong> &middot;
      PATH CHANGED <strong>${diff.summary.pathChangedPageCount}</strong>${diff.scopeChanged ? ' &middot; SCOPE CHANGED <strong>YES</strong>' : ''}
    </p>
    ${scopeChangedHtml}
    ${pathChangedHtml}
    ${contextChangedHtml}
    ${missingHtml}
    <div class="table-wrap">
      <table>
        <thead><tr><th scope="col">Page</th><th scope="col">Rule</th><th scope="col">Count</th><th scope="col">Breakdown</th><th scope="col">CI Signal</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="5">${emptyRowMessage}</td></tr>`}</tbody>
      </table>
    </div>
  </section>`;
}

export function renderHtmlReport(
  report: ScanReportOutput,
  diff?: BaselineComparison,
  failOnImpact: readonly ImpactLevel[] = ['critical', 'serious']
): string {
  const totalViolations = report.pages.reduce((s, p) => s + p.violationNodeCount, 0);
  const totalIncomplete = report.pages.reduce((s, p) => s + p.incompleteNodeCount, 0);
  const totalPassedRules = report.pages.reduce((s, p) => s + p.passRuleCount, 0);

  const severityCounts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  const ruleSeverityCounts = { all: 0, critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const page of report.pages) {
    for (const v of page.violations) {
      ruleSeverityCounts.all += 1;
      const vKey = v.impact;
      if (vKey === 'critical' || vKey === 'serious' || vKey === 'moderate' || vKey === 'minor') {
        ruleSeverityCounts[vKey] += 1;
      }
      for (const n of v.nodes) {
        const key = n.impact ?? v.impact;
        if (key === 'critical' || key === 'serious' || key === 'moderate' || key === 'minor') {
          severityCounts[key] += 1;
        }
      }
    }
    for (const inc of page.incomplete) {
      ruleSeverityCounts.all += 1;
      const iKey = inc.impact;
      if (iKey === 'critical' || iKey === 'serious' || iKey === 'moderate' || iKey === 'minor') {
        ruleSeverityCounts[iKey] += 1;
      }
    }
  }

  const gate = evaluateGateStatus(report, failOnImpact, diff);
  const statusPill =
    gate.status === 'BLOCKED'
      ? '<span class="status-pill status-fail"><span class="led led-fail" aria-hidden="true"></span>GATE: BLOCKED</span>'
      : gate.status === 'REVIEW'
        ? '<span class="status-pill status-review"><span class="led led-review" aria-hidden="true"></span>GATE: REVIEW</span>'
        : '<span class="status-pill status-ok"><span class="led led-ok" aria-hidden="true"></span>GATE: CLEAR</span>';

  const severityBarHtml =
    totalViolations > 0
      ? `<div class="sev-bar" role="img" aria-label="Severity distribution: ${severityCounts.critical} critical, ${severityCounts.serious} serious, ${severityCounts.moderate} moderate, ${severityCounts.minor} minor">
          ${severityCounts.critical > 0 ? `<span class="sev-seg sev-critical" style="flex:${severityCounts.critical}"></span>` : ''}
          ${severityCounts.serious > 0 ? `<span class="sev-seg sev-serious" style="flex:${severityCounts.serious}"></span>` : ''}
          ${severityCounts.moderate > 0 ? `<span class="sev-seg sev-moderate" style="flex:${severityCounts.moderate}"></span>` : ''}
          ${severityCounts.minor > 0 ? `<span class="sev-seg sev-minor" style="flex:${severityCounts.minor}"></span>` : ''}
        </div>`
      : '';

  const filterBarHtml =
    ruleSeverityCounts.all > 0
      ? `<fieldset class="filter-bar">
          <legend class="sr-only">Filter findings by impact</legend>
          <span class="filter-title">FILTER//</span>
          <input type="radio" name="impact-filter" id="flt-all" checked>
          <label for="flt-all">ALL <span>${ruleSeverityCounts.all}</span></label>
          <input type="radio" name="impact-filter" id="flt-critical">
          <label for="flt-critical">CRITICAL <span>${ruleSeverityCounts.critical}</span></label>
          <input type="radio" name="impact-filter" id="flt-serious">
          <label for="flt-serious">SERIOUS <span>${ruleSeverityCounts.serious}</span></label>
          <input type="radio" name="impact-filter" id="flt-moderate">
          <label for="flt-moderate">MODERATE <span>${ruleSeverityCounts.moderate}</span></label>
          <input type="radio" name="impact-filter" id="flt-minor">
          <label for="flt-minor">MINOR <span>${ruleSeverityCounts.minor}</span></label>
        </fieldset>`
      : '';

  const pageJumpNav =
    report.pages.length > 1
      ? `<nav class="page-nav" aria-label="Scanned pages">
          ${report.pages
            .map(
              (p, idx) => {
                const pageStatus = classifyPageFindings(p);
                const variant = pageStatus === 'violations' ? 'fail' : pageStatus === 'review' ? 'review' : 'ok';
                const count = pageStatus === 'review' ? `${p.incompleteNodeCount} review` : p.violationNodeCount;
                return `<a class="nav-chip" href="#${toSafeDomId(p.pageId, idx)}"><span>${escapeHtml(p.label ?? p.pageId)}</span><span class="nav-count nav-${variant}">${count}</span></a>`;
              }
            )
            .join('')}
        </nav>`
      : '';

  const commandDeck =
    filterBarHtml || pageJumpNav
      ? `<div class="command-deck">${filterBarHtml}${pageJumpNav}</div>`
      : '';

  const checklistHtml = MANUAL_REVIEW_CHECKLIST.map(
    (item, idx) =>
      `<li><span class="check-idx">${String(idx + 1).padStart(2, '0')}</span><div><strong>${escapeHtml(item.title)}</strong><p class="check-desc">${escapeHtml(item.howToCheck)}</p></div></li>`
  ).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <title>A11yLens Accessibility Report</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #05070a;
      --surface: #0b1017;
      --surface-2: #121a24;
      --border: #1e2a3a;
      --border-hi: #31455e;
      --text: #edf3fa;
      --muted: #98aac0;
      --accent: #58c4ff;
      --emerald: #34d399;
      --crimson: #f87171;
      --amber: #fbbf24;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0 auto;
      max-width: 1080px;
      padding: 28px 20px 64px;
      font: 15px/1.6 var(--sans);
      color: var(--text);
      background:
        radial-gradient(ellipse 90% 35% at 50% -10%, rgba(88, 196, 255, 0.14), transparent 72%),
        repeating-linear-gradient(0deg, rgba(255, 255, 255, 0.012) 0 1px, transparent 1px 4px),
        radial-gradient(circle at 1px 1px, rgba(152, 170, 192, 0.07) 1px, transparent 0) 0 0 / 26px 26px,
        var(--bg);
    }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }
    a { color: var(--accent); text-decoration: underline; text-underline-offset: 3px; }
    a:focus-visible, summary:focus-visible, input:focus-visible + label { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
    code, pre, .mono { font-family: var(--mono); font-size: 13px; }
    .sys-strip { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; font: 600 11px/1 var(--mono); letter-spacing: 0.12em; color: var(--muted); padding-bottom: 12px; margin-bottom: 16px; border-bottom: 1px dashed var(--border); }
    header { padding-bottom: 18px; margin-bottom: 18px; }
    .brand-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; }
    .brand-title { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .brand-mark { font: 800 13px/1 var(--mono); letter-spacing: 0.16em; color: var(--accent); background: rgba(88, 196, 255, 0.08); border: 1px solid rgba(88, 196, 255, 0.45); padding: 6px 10px; border-radius: 4px; box-shadow: 0 0 16px rgba(88, 196, 255, 0.14); }
    h1 { margin: 0; font-size: 21px; letter-spacing: -0.02em; font-weight: 700; }
    h2 { font-size: 16px; margin: 0 0 12px; letter-spacing: 0.04em; text-transform: uppercase; font-family: var(--mono); color: var(--text); }
    h3 { font-size: 16px; margin: 0; letter-spacing: -0.01em; }
    h4 { font: 700 11px/1.2 var(--mono); text-transform: uppercase; letter-spacing: 0.1em; color: var(--muted); margin: 18px 0 10px; }
    .status-pill { display: inline-flex; align-items: center; gap: 8px; font: 700 11px/1 var(--mono); letter-spacing: 0.1em; padding: 7px 12px; border-radius: 999px; }
    .status-ok { background: #092419; color: #a7f3d0; border: 1px solid #34d399; }
    .status-fail { background: #300e15; color: #fecaca; border: 1px solid #f87171; }
    .status-review { background: #2e2608; color: #fef08a; border: 1px solid #facc15; }
    .led { width: 7px; height: 7px; border-radius: 50%; display: inline-block; animation: pulse 2.2s ease-in-out infinite; }
    .led-ok { background: #34d399; box-shadow: 0 0 8px #34d399; }
    .led-review { background: #facc15; box-shadow: 0 0 8px #facc15; }
    .led-fail { background: #f87171; box-shadow: 0 0 8px #f87171; }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 12px; margin: 18px 0 14px; }
    .stat {
      background:
        linear-gradient(var(--accent), var(--accent)) top left / 10px 2px no-repeat,
        linear-gradient(var(--accent), var(--accent)) top left / 2px 10px no-repeat,
        linear-gradient(var(--border-hi), var(--border-hi)) bottom right / 10px 2px no-repeat,
        linear-gradient(var(--border-hi), var(--border-hi)) bottom right / 2px 10px no-repeat,
        var(--surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 13px 16px;
    }
    .stat-label { display: block; font: 600 11px/1.2 var(--mono); text-transform: uppercase; letter-spacing: 0.09em; color: var(--muted); margin-bottom: 6px; }
    .stat-value { font: 700 26px/1.1 var(--mono); color: var(--text); }
    .sev-bar { display: flex; height: 6px; border-radius: 999px; overflow: hidden; background: var(--surface-2); margin-top: 10px; gap: 2px; }
    .sev-seg { display: block; height: 100%; }
    .sev-critical { background: #f87171; }
    .sev-serious { background: #fb923c; }
    .sev-moderate { background: #facc15; }
    .sev-minor { background: #94a3b8; }
    .command-deck { position: sticky; top: 0; z-index: 20; background: rgba(5, 7, 10, 0.88); backdrop-filter: blur(10px); border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; margin: 0 0 22px; display: flex; flex-direction: column; gap: 10px; }
    .filter-bar { border: 0; margin: 0; padding: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .filter-title { font: 700 11px/1 var(--mono); letter-spacing: 0.1em; color: var(--muted); margin-right: 4px; }
    .filter-bar input[type="radio"] { position: absolute; opacity: 0; pointer-events: none; }
    .filter-bar label { display: inline-flex; align-items: center; gap: 6px; font: 600 11px/1 var(--mono); letter-spacing: 0.06em; color: var(--muted); background: var(--surface); border: 1px solid var(--border); padding: 6px 10px; border-radius: 5px; cursor: pointer; transition: border-color 120ms ease, color 120ms ease, background 120ms ease; }
    .filter-bar label span { color: var(--text); opacity: 0.85; }
    .filter-bar label:hover { border-color: var(--border-hi); color: var(--text); }
    .filter-bar input:checked + label { color: var(--text); background: var(--surface-2); border-color: var(--accent); box-shadow: 0 0 0 1px rgba(88, 196, 255, 0.35); }
    body:has(#flt-critical:checked) .finding:not(.impact-critical),
    body:has(#flt-serious:checked) .finding:not(.impact-serious),
    body:has(#flt-moderate:checked) .finding:not(.impact-moderate),
    body:has(#flt-minor:checked) .finding:not(.impact-minor) { display: none; }
    .page-nav { display: flex; flex-wrap: wrap; gap: 7px; }
    .nav-chip { display: inline-flex; align-items: center; gap: 8px; text-decoration: none; font: 500 12px/1 var(--mono); color: var(--text); background: var(--surface); border: 1px solid var(--border); padding: 5px 9px; border-radius: 5px; transition: border-color 120ms ease, background 120ms ease; }
    .nav-chip:hover { border-color: var(--accent); background: var(--surface-2); }
    .nav-count { font-weight: 700; font-size: 11px; padding: 2px 6px; border-radius: 999px; }
    .nav-ok { background: #092419; color: #a7f3d0; }
    .nav-review { background: #2e2608; color: #fef08a; }
    .nav-fail { background: #300e15; color: #fecaca; }
    .meta { color: var(--muted); font-size: 12.5px; margin: 8px 0; }
    .meta strong { color: var(--text); }
    .notice, .warning { border-left: 3px solid var(--accent); background: var(--surface); padding: 12px 16px; margin: 14px 0; border-radius: 0 6px 6px 0; }
    .warning { border-left-color: #f59e0b; background: #181207; color: #fde68a; }
    .warning strong { color: #fef3c7; }
    .panel, .page-section { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 20px 22px; margin-bottom: 20px; content-visibility: auto; contain-intrinsic-size: 1px 280px; }
    .panel-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 10px; }
    .panel-meta { font-size: 11px; letter-spacing: 0.08em; color: var(--muted); }
    .page-head { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .idx-tag { font: 700 11px/1 var(--mono); color: var(--accent); background: var(--surface-2); border: 1px solid var(--border); padding: 4px 6px; border-radius: 4px; }
    .route-tag { background: var(--surface-2); border: 1px solid var(--border); padding: 3px 9px; border-radius: 4px; color: var(--accent); }
    .page-pill { margin-left: auto; font: 700 11px/1 var(--mono); letter-spacing: 0.08em; padding: 4px 8px; border-radius: 4px; }
    .page-pill-ok { background: #092419; color: #a7f3d0; border: 1px solid #34d399; }
    .page-pill-review { background: #2e2608; color: #fef08a; border: 1px solid #facc15; }
    .page-pill-fail { background: #300e15; color: #fecaca; border: 1px solid #f87171; }
    .finding { background: var(--surface-2); border: 1px solid var(--border); border-left: 3px solid var(--border-hi); border-radius: 6px; margin: 10px 0; transition: border-color 120ms ease; }
    .finding:hover { border-color: var(--border-hi); }
    .finding.impact-critical { border-left-color: #f87171; }
    .finding.impact-serious { border-left-color: #fb923c; }
    .finding.impact-moderate { border-left-color: #facc15; }
    .finding.impact-minor, .finding.impact-unknown { border-left-color: #64748b; }
    .finding summary { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 11px 14px; cursor: pointer; list-style: none; }
    .finding summary::-webkit-details-marker { display: none; }
    .skip-link { position: absolute; left: -9999px; } .skip-link:focus { position: static; display: inline-block; margin-bottom: 12px; padding: 6px 10px; background: var(--surface); border: 1px solid var(--accent); border-radius: 4px; }
    .finding summary::before { content: "+" / ""; font-family: var(--mono); color: var(--muted); font-weight: 700; width: 12px; }
    .finding[open] summary::before { content: "-" / ""; color: var(--accent); }
    .finding-body { border-top: 1px solid var(--border); padding: 14px 16px 16px; }
    .rule-id { color: var(--text); font-weight: 600; }
    .rule-help { color: var(--muted); flex: 1; min-width: 200px; }
    .count-pill { font-family: var(--mono); font-size: 12px; color: var(--muted); background: var(--bg); border: 1px solid var(--border); padding: 2px 8px; border-radius: 999px; }
    .badge { display: inline-block; font: 700 11px/1 var(--mono); padding: 4px 7px; border-radius: 4px; border: 1px solid var(--border); letter-spacing: 0.05em; }
    .badge-critical { background: #300e15; border-color: #f87171; color: #fecaca; }
    .badge-serious { background: #341a08; border-color: #fb923c; color: #fed7aa; }
    .badge-moderate { background: #2e2608; border-color: #facc15; color: #fef08a; }
    .badge-minor, .badge-unknown { background: #172130; border-color: #64748b; color: #cbd5e1; }
    .guide-grid { display: grid; grid-template-columns: 78px 1fr; gap: 6px 12px; margin: 0 0 12px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 12px 14px; }
    .guide-grid dt { font: 700 11px/1.6 var(--mono); color: var(--accent); letter-spacing: 0.08em; }
    .guide-grid dd { margin: 0; font-size: 14px; }
    .nodes { margin: 12px 0 0; padding-left: 20px; }
    .nodes li { margin-bottom: 14px; }
    .node-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .node-tag { font: 700 10px/1 var(--mono); letter-spacing: 0.08em; color: var(--muted); background: var(--bg); border: 1px solid var(--border); padding: 3px 6px; border-radius: 3px; }
    .selector { color: #7ee787; }
    .summary-text { margin: 6px 0; color: var(--muted); font-size: 14px; }
    .code-frame { margin-top: 6px; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; background: var(--bg); }
    .code-bar { font: 700 10px/1 var(--mono); letter-spacing: 0.1em; color: var(--muted); background: var(--surface); border-bottom: 1px solid var(--border); padding: 5px 10px; }
    pre { margin: 0; padding: 10px 12px; overflow-x: auto; color: #d6e1ee; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
    th, td { border: 1px solid var(--border); padding: 9px 11px; text-align: left; }
    th { background: var(--surface-2); color: var(--muted); font-weight: 600; text-transform: uppercase; font-size: 11px; letter-spacing: 0.07em; }
    .signal { font: 700 11px/1 var(--mono); padding: 3px 7px; border-radius: 4px; display: inline-block; }
    .signal-fail_regression { background: #300e15; color: #fecaca; border: 1px solid #f87171; }
    .signal-warn_regression_below_threshold, .signal-review_indeterminate { background: #2e2608; color: #fef08a; border: 1px solid #facc15; }
    .signal-pass_no_regression { background: #092419; color: #a7f3d0; border: 1px solid #34d399; }
    .clean-note { font-family: var(--mono); color: #a7f3d0; font-size: 13px; }
    .agent-panel { margin: 12px 0 8px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; }
    .agent-box { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; padding: 9px 12px; cursor: pointer; list-style: none; }
    .agent-box::-webkit-details-marker { display: none; }
    .agent-title { font: 700 10px/1 var(--mono); letter-spacing: 0.1em; color: var(--accent); margin-right: 4px; }
    .agent-chip { font: 600 11px/1 var(--mono); color: var(--muted); background: var(--surface); border: 1px solid var(--border); padding: 4px 7px; border-radius: 4px; }
    .agent-ok { color: #a7f3d0; border-color: #1f5c43; background: #092419; }
    .agent-warn { color: #fef08a; border-color: #7c6514; background: #2e2608; }
    .agent-issues { list-style: none; margin: 0; padding: 8px 12px 10px; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--text); }
    .agent-pillar { display: inline-block; font: 700 10px/1 var(--mono); letter-spacing: 0.08em; color: var(--accent); background: var(--surface-2); border: 1px solid var(--border); padding: 3px 6px; border-radius: 3px; margin-right: 6px; }
    .agent-clean { margin: 0; padding: 8px 12px 10px; border-top: 1px solid var(--border); }
    .checklist { list-style: none; padding: 0; margin: 12px 0 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 10px; }
    .checklist li { display: flex; gap: 10px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px; }
    .check-idx { font: 700 11px/1.4 var(--mono); color: var(--accent); }
    .check-desc { margin: 2px 0 0; color: var(--muted); font-size: 13px; }
    @media (prefers-reduced-motion: reduce) {
      html { scroll-behavior: auto; }
      .led { animation: none; }
      .nav-chip, .finding, .filter-bar label { transition: none; }
    }
    @media print {
      body { background: #fff; color: #111; }
      .command-deck { display: none; }
      .panel, .page-section, .stat, .finding { background: #fff; border-color: #ccc; content-visibility: visible; }
    }
  </style>
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to main content</a>
  <div class="sys-strip">
    <span>LOCAL-ONLY // ZERO TELEMETRY // CSP STRICT</span>
    <span>SCHEMA v${escapeHtml(report.schemaVersion)}</span>
  </div>
  <header>
    <div class="brand-bar">
      <div class="brand-title">
        <span class="brand-mark">A11Y//LENS</span>
        <h1>Accessibility Telemetry Console</h1>
      </div>
      ${statusPill}
    </div>
    <div class="stats">
      <div class="stat"><span class="stat-label">Pages scanned</span><span class="stat-value">${report.pages.length}</span></div>
      <div class="stat"><span class="stat-label">Violations</span><span class="stat-value">${totalViolations}</span>${severityBarHtml}</div>
      <div class="stat"><span class="stat-label">Incomplete</span><span class="stat-value">${totalIncomplete}</span></div>
      <div class="stat"><span class="stat-label">Passed rules</span><span class="stat-value">${totalPassedRules}</span></div>
    </div>
    <div class="notice" role="note"><strong>Scope notice:</strong> ${escapeHtml(report.disclaimer)}</div>
    <p class="meta mono">NODE ${escapeHtml(report.runtime.nodeVersion)} &middot; PLAYWRIGHT ${escapeHtml(report.runtime.playwrightVersion)} &middot; CHROMIUM ${escapeHtml(report.runtime.chromiumVersion)} &middot; AXE-CORE ${escapeHtml(report.runtime.axeCoreVersion)}</p>
  </header>
  ${commandDeck}
  <main id="main-content">
    ${diff ? renderBaselineSection(diff) : ''}
    <section aria-labelledby="pages-heading">
      <h2 id="pages-heading">Page telemetry</h2>
      ${report.pages.map((p, idx) => renderPageSection(p, idx)).join('')}
    </section>
    <section class="panel" aria-labelledby="manual-heading">
      <h2 id="manual-heading">Manual review protocol</h2>
      <p class="meta">Automated checks cannot verify keyboard flow, focus clarity, or whether labels make sense in context.</p>
      <ul class="checklist">${checklistHtml}</ul>
    </section>
  </main>
</body>
</html>
`;
}

export async function writeHtmlReport(
  filePath: string,
  report: ScanReportOutput,
  diff?: BaselineComparison,
  failOnImpact: readonly ImpactLevel[] = ['critical', 'serious']
): Promise<void> {
  await writeFileAtomic(filePath, renderHtmlReport(report, diff, failOnImpact));
}
