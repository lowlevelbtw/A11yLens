import type { AgentActionSample, AgentIssue, AgentPillar, AgentReadinessSnapshot, PillarStatus } from './agent.js';
import type { BaselineComparison } from './baseline.js';
import type { ColorScheme, ImpactLevel, ViewportSize } from './config.js';

export type { AgentActionSample, AgentIssue, AgentPillar, AgentReadinessSnapshot, PillarStatus };

export const SCHEMA_VERSION = '1.0.0';

export const AUTOMATED_ONLY_DISCLAIMER =
  'Automated checks detect only a subset of accessibility issues and do not establish WCAG conformance or legal compliance. Human review and assistive-technology testing remain required.';

export interface RawAxeNode {
  target?: unknown;
  failureSummary?: unknown;
  html?: unknown;
  impact?: unknown;
}

export interface RawAxeRuleResult {
  id?: unknown;
  impact?: unknown;
  description?: unknown;
  help?: unknown;
  helpUrl?: unknown;
  tags?: unknown;
  nodes?: unknown;
}

export interface RawAxeResult {
  testEngine?: { version?: unknown };
  violations?: unknown;
  incomplete?: unknown;
  passes?: unknown;
  inapplicable?: unknown;
  agentReadiness?: AgentReadinessSnapshot;
}

export interface NormalizedNode {
  target: string[];
  impact: string | null;
  failureSummary: string | null;
  html: string | null;
}

export interface NormalizedFinding {
  ruleId: string;
  impact: string | null;
  description: string;
  help: string;
  helpUrl: string;
  tags: string[];
  nodes: NormalizedNode[];
}

export interface BlockedResourceSummary {
  origin: string;
  resourceType: string;
  count: number;
}

export interface PageScanContext {
  viewport: ViewportSize;
  colorScheme: ColorScheme;
}

export interface PageScanRecord {
  pageId: string;
  path: string;
  label?: string;
  scanContext?: PageScanContext;
  status: 'ok';
  violationNodeCount: number;
  incompleteNodeCount: number;
  passRuleCount: number;
  inapplicableRuleCount: number;
  blockedResources: BlockedResourceSummary[];
  violations: NormalizedFinding[];
  incomplete: NormalizedFinding[];
  inapplicable: NormalizedFinding[];
  evaluatedRuleIds?: string[];
  agentReadiness?: AgentReadinessSnapshot;
  screenshotPath?: string;
}

export interface ScanScopeSummary {
  tags?: string[];
  include?: string[];
  exclude?: string[];
  disableRules?: string[];
}

export interface GateDecision {
  exitCode: 0 | 1;
  status: 'CLEAR' | 'REVIEW' | 'BLOCKED';
  failingNodeCount: number;
  reason: string;
}

export interface ScanReportOutput {
  schemaVersion: string;
  disclaimer: string;
  runtime: {
    nodeVersion: string;
    playwrightVersion: string;
    chromiumVersion: string;
    axeCoreVersion: string;
  };
  scanScope?: ScanScopeSummary;
  pages: PageScanRecord[];
  baselineComparison?: BaselineComparison;
}

function normalizeTarget(rawTarget: unknown): string[] {
  if (!Array.isArray(rawTarget)) return [];
  return rawTarget.map((part) => (Array.isArray(part) ? part.map(String).join(' ') : String(part)));
}

function normalizeNode(raw: unknown, ruleImpact: string | null): NormalizedNode {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('Invalid axe node entry: expected an object.');
  }
  const node = raw as RawAxeNode;
  return {
    target: normalizeTarget(node.target),
    impact: node.impact === undefined ? ruleImpact : typeof node.impact === 'string' ? node.impact : null,
    failureSummary: typeof node.failureSummary === 'string' ? node.failureSummary : null,
    html: typeof node.html === 'string' ? node.html : null,
  };
}

function normalizeRuleList(rawList: unknown, label: string): NormalizedFinding[] {
  if (!Array.isArray(rawList)) {
    throw new TypeError(`Invalid axe result: expected "${label}" to be an array.`);
  }

  return rawList
    .map((entry) => {
      const rule = (entry && typeof entry === 'object' ? entry : null) as RawAxeRuleResult | null;
      if (!rule || typeof rule.id !== 'string' || rule.id.trim() === '' || !Array.isArray(rule.nodes)) {
        throw new TypeError(`Invalid axe rule entry in "${label}".`);
      }
      const ruleImpact = typeof rule.impact === 'string' ? rule.impact : null;
      const tags = Array.isArray(rule.tags)
        ? rule.tags.filter((t): t is string => typeof t === 'string').sort()
        : [];
      return {
        ruleId: rule.id,
        impact: ruleImpact,
        description: typeof rule.description === 'string' ? rule.description : '',
        help: typeof rule.help === 'string' ? rule.help : '',
        helpUrl: typeof rule.helpUrl === 'string' ? rule.helpUrl : '',
        tags,
        nodes: rule.nodes
          .map((n) => normalizeNode(n, ruleImpact))
          .sort((a, b) => {
            const targetCmp = a.target.join(',').localeCompare(b.target.join(','));
            if (targetCmp !== 0) return targetCmp;
            return (a.html ?? '').localeCompare(b.html ?? '');
          }),
      };
    })
    .sort((a, b) => a.ruleId.localeCompare(b.ruleId));
}

export function normalizePageResult(
  page: { id: string; path: string; label?: string },
  raw: RawAxeResult,
  blockedResources: BlockedResourceSummary[] = []
): PageScanRecord {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('Invalid axe result: expected an object.');
  }
  const violations = normalizeRuleList(raw.violations, 'violations');
  const incomplete = normalizeRuleList(raw.incomplete, 'incomplete');
  const inapplicable =
    raw.inapplicable === undefined ? [] : normalizeRuleList(raw.inapplicable, 'inapplicable');
  if (!Array.isArray(raw.passes)) {
    throw new TypeError('Invalid axe result: expected "passes" to be an array.');
  }
  const passIds = raw.passes
    .map((p) => (p && typeof p === 'object' && typeof (p as { id?: unknown }).id === 'string' ? (p as { id: string }).id : ''))
    .filter((id) => id !== '');
  const evaluatedRuleIds = [
    ...new Set([
      ...violations.map((r) => r.ruleId),
      ...incomplete.map((r) => r.ruleId),
      ...inapplicable.map((r) => r.ruleId),
      ...passIds,
    ]),
  ].sort();

  const sortedBlocked = [...blockedResources].sort((a, b) => {
    const o = a.origin.localeCompare(b.origin);
    return o !== 0 ? o : a.resourceType.localeCompare(b.resourceType);
  });

  return {
    pageId: page.id,
    path: page.path,
    ...(page.label ? { label: page.label } : {}),
    status: 'ok',
    violationNodeCount: violations.reduce((sum, r) => sum + r.nodes.length, 0),
    incompleteNodeCount: incomplete.reduce((sum, r) => sum + r.nodes.length, 0),
    passRuleCount: raw.passes.length,
    inapplicableRuleCount: inapplicable.length,
    blockedResources: sortedBlocked,
    violations,
    incomplete,
    inapplicable,
    evaluatedRuleIds,
    ...(raw.agentReadiness ? { agentReadiness: raw.agentReadiness } : {}),
  };
}

export function serializeReport(report: ScanReportOutput, diff?: BaselineComparison): string {
  const ordered: ScanReportOutput = {
    schemaVersion: SCHEMA_VERSION,
    disclaimer: AUTOMATED_ONLY_DISCLAIMER,
    runtime: { ...report.runtime },
    ...(report.scanScope ? { scanScope: { ...report.scanScope } } : {}),
    pages: [...report.pages].sort((a, b) => a.pageId.localeCompare(b.pageId)),
    ...(diff ? { baselineComparison: diff } : {}),
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

export function classifyPageFindings(page: Pick<PageScanRecord, 'violationNodeCount' | 'incompleteNodeCount'>): 'violations' | 'review' | 'clear' {
  if (page.violationNodeCount > 0) return 'violations';
  if (page.incompleteNodeCount > 0) return 'review';
  return 'clear';
}

export function evaluateGateStatus(
  report: ScanReportOutput,
  failOnImpact: readonly ImpactLevel[] = ['critical', 'serious'],
  diff?: BaselineComparison
): GateDecision {
  const reviewFindingCount = report.pages.reduce((sum, page) => sum + page.incompleteNodeCount, 0);
  const incompleteNote = `${reviewFindingCount} incomplete node(s) require manual review`;
  if (diff) {
    const missingWithViolations = diff.missingBaselinePages.filter((p) => p.baselineViolationCount > 0).length;
    if (diff.summary.failCount > 0 || missingWithViolations > 0) {
      return {
        exitCode: 1,
        status: 'BLOCKED',
        failingNodeCount: diff.summary.failCount + missingWithViolations,
        reason: `${diff.summary.failCount} failing regression group(s), ${missingWithViolations} unscanned baseline page(s) with violations`,
      };
    }
    if (
      reviewFindingCount > 0 ||
      diff.scopeChanged ||
      diff.summary.indeterminateCount > 0 ||
      diff.summary.missingBaselinePageCount > 0 ||
      diff.summary.pathChangedPageCount > 0 ||
      (diff.summary.contextChangedPageCount ?? 0) > 0
    ) {
      const scopeNote = diff.scopeChanged ? ', scan scope changed' : '';
      const reviewNote = reviewFindingCount > 0 ? `, ${incompleteNote}` : '';
      const contextNote = diff.summary.contextChangedPageCount ? `, ${diff.summary.contextChangedPageCount} page(s) with changed or unknown viewport/color scheme` : '';
      return {
        exitCode: 0,
        status: 'REVIEW',
        failingNodeCount: 0,
        reason: `${diff.summary.indeterminateCount} indeterminate baseline group(s), ${diff.summary.missingBaselinePageCount} unscanned baseline page(s), ${diff.summary.pathChangedPageCount} path-changed page(s)${scopeNote}${contextNote}${reviewNote}`,
      };
    }
    return {
      exitCode: 0,
      status: 'CLEAR',
      failingNodeCount: 0,
      reason: 'No threshold regressions detected against baseline',
    };
  }

  const failSet = new Set<string>(failOnImpact);
  const failingNodeCount = report.pages.reduce(
    (sum, page) =>
      sum +
      page.violations.reduce(
        (vSum, v) => vSum + v.nodes.filter((n) => failSet.has(n.impact ?? '')).length,
        0
      ),
    0
  );
  if (failingNodeCount > 0) {
    return {
      exitCode: 1,
      status: 'BLOCKED',
      failingNodeCount,
      reason: `${failingNodeCount} violation node(s) matching failOnImpact (${failOnImpact.join(', ')})`,
    };
  }
  if (reviewFindingCount > 0) {
    return { exitCode: 0, status: 'REVIEW', failingNodeCount: 0, reason: incompleteNote };
  }
  return {
    exitCode: 0,
    status: 'CLEAR',
    failingNodeCount: 0,
    reason: 'No violations matching failOnImpact threshold',
  };
}
