import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic, type ImpactLevel } from './config.js';
import type { NormalizedNode, PageScanContext, PageScanRecord, ScanReportOutput, ScanScopeSummary } from './normalize.js';

export const BASELINE_SCHEMA_VERSION = '1.0.0';
export const MATCHER_ALGORITHM_VERSION = 'hybrid-v1';

const STABLE_ATTRIBUTES = ['id', 'data-testid', 'data-test', 'data-cy'] as const;
const IMPACT_RANK: Record<string, number> = {
  critical: 4,
  serious: 3,
  moderate: 2,
  minor: 1,
  unknown: 0,
};
const VALID_BASELINE_IMPACTS = new Set(['critical', 'serious', 'moderate', 'minor']);
const MAX_PARSE_ROOT_HTML_CHARS = 16_384;

function getImpactRank(impact: string | null | undefined): number {
  return typeof impact === 'string' && Object.hasOwn(IMPACT_RANK, impact) ? IMPACT_RANK[impact]! : 0;
}

export interface BaselineNodeFingerprint {
  tokens: string[];
  shapeKey: string | null;
  impact: string | null;
}

export interface BaselineRuleEntry {
  ruleId: string;
  count: number;
  nodes: BaselineNodeFingerprint[];
}

export interface BaselinePageEntry {
  pageId: string;
  path: string;
  scanContext?: PageScanContext;
  rules: BaselineRuleEntry[];
}

export interface BaselineDocument {
  schemaVersion: string;
  algorithmVersion: string;
  scanScope?: ScanScopeSummary;
  pages: BaselinePageEntry[];
}

export interface DiffFinding {
  status: 'unchanged' | 'escalated' | 'new' | 'resolved' | 'ambiguous';
  target: string[] | null;
  impact: string | null;
  previousImpact?: string | null;
  reason: string;
}

export interface RuleDiffGroup {
  pageId: string;
  ruleId: string;
  baselineCount: number;
  currentCount: number;
  countDelta: number;
  regressionHighestImpact: string;
  confidentNewCount: number;
  escalatedCount: number;
  confidentResolvedCount: number;
  ambiguousCount: number;
  unchangedCount: number;
  ciSignal:
    | 'PASS_NO_REGRESSION'
    | 'FAIL_REGRESSION'
    | 'WARN_REGRESSION_BELOW_THRESHOLD'
    | 'REVIEW_INDETERMINATE';
  findings: DiffFinding[];
}

export interface MissingBaselinePage {
  pageId: string;
  path: string;
  baselineViolationCount: number;
  status: 'not-scanned';
}

export interface PathChangedBaselinePage {
  pageId: string;
  baselinePath: string;
  currentPath: string;
  baselineViolationCount: number;
  status: 'path-changed';
}

export interface ContextChangedBaselinePage {
  pageId: string;
  baselineContext: PageScanContext | null;
  currentContext: PageScanContext | null;
  status: 'context-changed' | 'context-unknown';
}

export interface BaselineComparison {
  algorithmVersion: string;
  scopeChanged: boolean;
  groups: RuleDiffGroup[];
  missingBaselinePages: MissingBaselinePage[];
  pathChangedPages: PathChangedBaselinePage[];
  contextChangedPages?: ContextChangedBaselinePage[];
  summary: {
    failCount: number;
    warnCount: number;
    indeterminateCount: number;
    passCount: number;
    missingBaselinePageCount: number;
    pathChangedPageCount: number;
    contextChangedPageCount?: number;
  };
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 20);
}

function decodeBasicEntities(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function parseRootElement(rawHtml: string | null): { tagName: string; attributes: Map<string, string> } | null {
  if (typeof rawHtml !== 'string') return null;
  const html = rawHtml.length > MAX_PARSE_ROOT_HTML_CHARS ? rawHtml.slice(0, MAX_PARSE_ROOT_HTML_CHARS) : rawHtml;
  const start = html.indexOf('<');
  if (start < 0) return null;

  let i = start + 1;
  while (/\s/.test(html[i] ?? '')) i += 1;
  const tagStart = i;
  while (/[a-z0-9:-]/i.test(html[i] ?? '')) i += 1;
  if (i === tagStart) return null;

  const tagName = html.slice(tagStart, i).toLowerCase();
  const attributes = new Map<string, string>();

  while (i < html.length) {
    while (/\s/.test(html[i] ?? '')) i += 1;
    const ch = html[i];
    if (ch === '>' || ch === '/' || ch === undefined) break;

    const nameStart = i;
    while (i < html.length && !/[\s=/>]/.test(html[i] ?? '')) i += 1;
    if (i === nameStart) {
      i += 1;
      continue;
    }
    const name = html.slice(nameStart, i).toLowerCase();
    while (/\s/.test(html[i] ?? '')) i += 1;

    let value = '';
    if (html[i] === '=') {
      i += 1;
      while (/\s/.test(html[i] ?? '')) i += 1;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        i += 1;
        const valStart = i;
        while (i < html.length && html[i] !== quote) i += 1;
        value = html.slice(valStart, i);
        if (html[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < html.length && !/[\s>]/.test(html[i] ?? '')) i += 1;
        value = html.slice(valStart, i);
      }
    }

    if (!name.startsWith('on') && !attributes.has(name)) {
      attributes.set(name, decodeBasicEntities(value).trim());
    }
  }

  return { tagName, attributes };
}

export function fingerprintNode(node: Pick<NormalizedNode, 'html' | 'impact'>): BaselineNodeFingerprint {
  const parsed = parseRootElement(node.html);
  if (!parsed) {
    return { tokens: [], shapeKey: null, impact: node.impact };
  }
  const tokens: string[] = [];
  for (const attr of STABLE_ATTRIBUTES) {
    const val = parsed.attributes.get(attr);
    if (val) tokens.push(`${attr}:${digest(`${parsed.tagName}|${val}`)}`);
  }
  return {
    tokens: [...new Set(tokens)].sort(),
    shapeKey: digest(parsed.tagName),
    impact: node.impact,
  };
}

export function createBaselineFromReport(report: ScanReportOutput): BaselineDocument {
  const pages: BaselinePageEntry[] = [...report.pages]
    .sort((a, b) => a.pageId.localeCompare(b.pageId))
    .map((page) => ({
      pageId: page.pageId,
      path: page.path,
      ...(page.scanContext ? { scanContext: { viewport: { ...page.scanContext.viewport }, colorScheme: page.scanContext.colorScheme } } : {}),
      rules: [...page.violations]
        .sort((a, b) => a.ruleId.localeCompare(b.ruleId))
        .map((rule) => ({
          ruleId: rule.ruleId,
          count: rule.nodes.length,
          nodes: rule.nodes.map((n) => fingerprintNode(n)),
        })),
    }));

  return {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    algorithmVersion: MATCHER_ALGORITHM_VERSION,
    ...(report.scanScope ? { scanScope: report.scanScope } : {}),
    pages,
  };
}

export async function writeBaselineFile(filePath: string, baseline: BaselineDocument): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(baseline, null, 2)}\n`);
}

export function validateBaselineDocument(parsed: unknown, sourceLabel = 'baseline'): BaselineDocument {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError(`Invalid ${sourceLabel}: expected a JSON object.`);
  }
  const doc = parsed as Partial<BaselineDocument>;
  if (doc.schemaVersion !== BASELINE_SCHEMA_VERSION || !Array.isArray(doc.pages)) {
    throw new TypeError(`Invalid or incompatible ${sourceLabel} schemaVersion.`);
  }
  if (doc.algorithmVersion !== MATCHER_ALGORITHM_VERSION) {
    throw new TypeError(
      `Unsupported ${sourceLabel} algorithmVersion: expected "${MATCHER_ALGORITHM_VERSION}", got "${String(doc.algorithmVersion)}".`
    );
  }
  if (doc.scanScope !== undefined) {
    if (!doc.scanScope || typeof doc.scanScope !== 'object' || Array.isArray(doc.scanScope)) {
      throw new TypeError(`Invalid scanScope in ${sourceLabel}: expected an object.`);
    }
    const allowedScopeKeys = new Set(['tags', 'include', 'exclude', 'disableRules']);
    for (const [k, v] of Object.entries(doc.scanScope as Record<string, unknown>)) {
      if (!allowedScopeKeys.has(k)) {
        throw new TypeError(`Unknown scanScope property "${k}" in ${sourceLabel}.`);
      }
      if (v !== undefined) {
        if (!Array.isArray(v) || v.some((item) => typeof item !== 'string' || item.trim() === '')) {
          throw new TypeError(`Invalid scanScope.${k} in ${sourceLabel}: expected an array of non-empty strings.`);
        }
      }
    }
  }
  const seenPages = new Set<string>();
  for (const page of doc.pages) {
    if (!page || typeof page.pageId !== 'string' || page.pageId.trim() === '' || typeof page.path !== 'string' || !Array.isArray(page.rules)) {
      throw new TypeError(`Invalid page entry in ${sourceLabel}.`);
    }
    if (page.scanContext !== undefined) {
      const context = page.scanContext;
      if (!context || typeof context !== 'object' || Array.isArray(context) ||
          !context.viewport || typeof context.viewport !== 'object' || Array.isArray(context.viewport) ||
          !Number.isInteger(context.viewport.width) || context.viewport.width < 320 || context.viewport.width > 3840 ||
          !Number.isInteger(context.viewport.height) || context.viewport.height < 240 || context.viewport.height > 2160 ||
          (context.colorScheme !== 'light' && context.colorScheme !== 'dark')) {
        throw new TypeError(`Invalid scanContext in ${sourceLabel} for page "${page.pageId}".`);
      }
    }
    if (seenPages.has(page.pageId)) {
      throw new TypeError(`Duplicate pageId "${page.pageId}" in ${sourceLabel}.`);
    }
    seenPages.add(page.pageId);
    const seenRules = new Set<string>();
    for (const rule of page.rules) {
      if (
        !rule ||
        typeof rule.ruleId !== 'string' ||
        rule.ruleId.trim() === '' ||
        !Array.isArray(rule.nodes) ||
        !Number.isInteger(rule.count) ||
        rule.count !== rule.nodes.length
      ) {
        throw new TypeError(`Invalid or inconsistent rule entry in ${sourceLabel} for page "${page.pageId}".`);
      }
      if (seenRules.has(rule.ruleId)) {
        throw new TypeError(`Duplicate ruleId "${rule.ruleId}" in ${sourceLabel} for page "${page.pageId}".`);
      }
      seenRules.add(rule.ruleId);
      for (const node of rule.nodes) {
        if (
          !node ||
          typeof node !== 'object' ||
          !Array.isArray(node.tokens) ||
          node.tokens.some((t) => typeof t !== 'string') ||
          (node.shapeKey !== null && typeof node.shapeKey !== 'string') ||
          (node.impact !== null && (typeof node.impact !== 'string' || !VALID_BASELINE_IMPACTS.has(node.impact)))
        ) {
          throw new TypeError(`Invalid node fingerprint in ${sourceLabel} for rule "${rule.ruleId}".`);
        }
      }
    }
  }
  return doc as BaselineDocument;
}

export async function readBaselineFile(filePath: string): Promise<BaselineDocument> {
  const text = await readFile(filePath, 'utf8');
  return validateBaselineDocument(JSON.parse(text), `baseline file "${filePath}"`);
}

function indexTokenOwners(nodes: BaselineNodeFingerprint[]): Map<string, number[]> {
  const owners = new Map<string, number[]>();
  nodes.forEach((node, idx) => {
    for (const token of node.tokens) {
      const list = owners.get(token) ?? [];
      list.push(idx);
      owners.set(token, list);
    }
  });
  return owners;
}

function indexShapeOwners(nodes: BaselineNodeFingerprint[]): Map<string, number[]> {
  const owners = new Map<string, number[]>();
  nodes.forEach((node, idx) => {
    if (!node.shapeKey) return;
    const list = owners.get(node.shapeKey) ?? [];
    list.push(idx);
    owners.set(node.shapeKey, list);
  });
  return owners;
}

function compareRuleGroup(
  pageId: string,
  ruleId: string,
  baselineNodes: BaselineNodeFingerprint[],
  currentNodes: Array<BaselineNodeFingerprint & { target: string[] }>,
  failOnImpact: readonly ImpactLevel[],
  scopeChanged = false,
  incompleteNodes: readonly BaselineNodeFingerprint[] = []
): RuleDiffGroup {
  const baseOwners = indexTokenOwners(baselineNodes);
  const currOwners = indexTokenOwners(currentNodes);

  const candCurrByBase = new Map<number, Set<number>>();
  const candBaseByCurr = new Map<number, Set<number>>();

  for (const [token, baseIdxs] of baseOwners) {
    const currIdxs = currOwners.get(token);
    if (baseIdxs.length !== 1 || !currIdxs || currIdxs.length !== 1) continue;
    const b = baseIdxs[0]!;
    const c = currIdxs[0]!;
    const cSet = candCurrByBase.get(b) ?? new Set<number>();
    cSet.add(c);
    candCurrByBase.set(b, cSet);
    const bSet = candBaseByCurr.get(c) ?? new Set<number>();
    bSet.add(b);
    candBaseByCurr.set(c, bSet);
  }

  const matchedBase = new Set<number>();
  const matchedCurr = new Set<number>();
  const findings: DiffFinding[] = [];
  const escalatedImpacts: string[] = [];

  for (const [bIdx, cSet] of candCurrByBase) {
    if (cSet.size !== 1) continue;
    const [cIdx] = cSet;
    if (cIdx === undefined || candBaseByCurr.get(cIdx)?.size !== 1) continue;
    matchedBase.add(bIdx);
    matchedCurr.add(cIdx);

    const baseNode = baselineNodes[bIdx]!;
    const currNode = currentNodes[cIdx]!;
    const baseImpact = baseNode.impact ?? 'unknown';
    const currImpact = currNode.impact ?? 'unknown';
    const baseRank = getImpactRank(baseImpact);
    const currRank = getImpactRank(currImpact);

    if (currRank > baseRank) {
      escalatedImpacts.push(currImpact);
      findings.push({
        status: 'escalated',
        target: currNode.target,
        impact: currNode.impact,
        previousImpact: baseNode.impact,
        reason: 'matched-element-severity-escalated',
      });
    } else {
      findings.push({
        status: 'unchanged',
        target: currNode.target,
        impact: currNode.impact,
        ...(currRank < baseRank ? { previousImpact: baseNode.impact } : {}),
        reason: currRank < baseRank ? 'matched-element-severity-decreased' : 'unique-stable-identity-token',
      });
    }
  }

  const remBase = baselineNodes.filter((_, i) => !matchedBase.has(i));
  const remCurr = currentNodes.filter((_, i) => !matchedCurr.has(i));

  const remBaseShapes = indexShapeOwners(remBase);
  const remCurrShapes = indexShapeOwners(remCurr);
  const ambBase = new Set<number>();
  const ambCurr = new Set<number>();

  for (const [shape, bIdxs] of remBaseShapes) {
    const cIdxs = remCurrShapes.get(shape);
    if (!cIdxs?.length) continue;
    for (const i of bIdxs) ambBase.add(i);
    for (const i of cIdxs) ambCurr.add(i);
  }

  remBase.forEach((node, idx) => {
    if (scopeChanged) {
      findings.push({
        status: 'ambiguous',
        target: null,
        impact: node.impact,
        reason: 'scan-scope-changed-resolution-unverified',
      });
    } else if (
      incompleteNodes.length > 0 &&
      incompleteNodes.some((inc) =>
        node.tokens.length > 0 && inc.tokens.length > 0
          ? node.tokens.some((tok) => inc.tokens.includes(tok))
          : inc.tokens.length === 0 || (Boolean(node.shapeKey) && inc.shapeKey === node.shapeKey)
      )
    ) {
      findings.push({
        status: 'ambiguous',
        target: null,
        impact: node.impact,
        reason: 'moved-to-incomplete-requires-manual-review',
      });
    } else if (ambBase.has(idx) || node.tokens.length === 0) {
      findings.push({
        status: 'ambiguous',
        target: null,
        impact: node.impact,
        reason: node.tokens.length === 0 ? 'no-stable-identity-evidence' : 'possible-refactor-or-duplicate',
      });
    } else {
      findings.push({
        status: 'resolved',
        target: null,
        impact: node.impact,
        reason: 'unique-baseline-identity-removed',
      });
    }
  });

  remCurr.forEach((node, idx) => {
    if (scopeChanged) {
      findings.push({
        status: 'ambiguous',
        target: node.target,
        impact: node.impact,
        reason: 'scan-scope-changed-new-finding-unverified',
      });
    } else if (ambCurr.has(idx) || node.tokens.length === 0) {
      findings.push({
        status: 'ambiguous',
        target: node.target,
        impact: node.impact,
        reason: node.tokens.length === 0 ? 'no-stable-identity-evidence' : 'possible-refactor-or-duplicate',
      });
    } else {
      findings.push({
        status: 'new',
        target: node.target,
        impact: node.impact,
        reason: 'unique-current-identity-added',
      });
    }
  });

  const baselineCount = baselineNodes.length;
  const currentCount = currentNodes.length;
  const countDelta = currentCount - baselineCount;
  const confidentNewCount = findings.filter((f) => f.status === 'new').length;
  const escalatedCount = findings.filter((f) => f.status === 'escalated').length;
  const confidentResolvedCount = findings.filter((f) => f.status === 'resolved').length;
  const ambiguousCount = findings.filter((f) => f.status === 'ambiguous').length;
  const unchangedCount = findings.filter((f) => f.status === 'unchanged').length;

  // Compute regression severity from confident new + escalated nodes, and include
  // ambiguous unmatched current nodes only when net count increased under an unchanged scope.
  // Under a changed scan scope, only matched-element severity escalations are confirmed regressions.
  const confidentNewImpacts = findings
    .filter((f) => f.status === 'new')
    .map((f) => f.impact ?? 'unknown');
  const regressionImpacts = scopeChanged
    ? [...escalatedImpacts]
    : countDelta > 0
      ? [...remCurr.map((n) => n.impact ?? 'unknown'), ...escalatedImpacts]
      : [...confidentNewImpacts, ...escalatedImpacts];
  const regressionHighestImpact =
    regressionImpacts.sort((a, b) => getImpactRank(b) - getImpactRank(a))[0] ?? 'unknown';

  const hasRegression = scopeChanged
    ? escalatedCount > 0
    : countDelta > 0 || confidentNewCount > 0 || escalatedCount > 0;
  const failSet = new Set<string>(failOnImpact);

  let ciSignal: RuleDiffGroup['ciSignal'] = 'PASS_NO_REGRESSION';
  if (hasRegression && regressionImpacts.some((imp) => failSet.has(imp))) {
    ciSignal = 'FAIL_REGRESSION';
  } else if (hasRegression) {
    ciSignal = 'WARN_REGRESSION_BELOW_THRESHOLD';
  } else if (ambiguousCount > 0) {
    ciSignal = 'REVIEW_INDETERMINATE';
  }

  return {
    pageId,
    ruleId,
    baselineCount,
    currentCount,
    countDelta,
    regressionHighestImpact,
    confidentNewCount,
    escalatedCount,
    confidentResolvedCount,
    ambiguousCount,
    unchangedCount,
    ciSignal,
    findings,
  };
}

function scopesDiffer(a?: ScanScopeSummary, b?: ScanScopeSummary): boolean {
  const norm = (s?: ScanScopeSummary): string =>
    JSON.stringify({
      tags: [...(s?.tags ?? [])].sort(),
      include: [...(s?.include ?? [])].sort(),
      exclude: [...(s?.exclude ?? [])].sort(),
      disableRules: [...(s?.disableRules ?? [])].sort(),
    });
  return norm(a) !== norm(b);
}

function pageContextsDiffer(a?: PageScanContext, b?: PageScanContext): boolean {
  if (!a || !b) return a !== b;
  return a.viewport.width !== b.viewport.width || a.viewport.height !== b.viewport.height ||
    a.colorScheme !== b.colorScheme;
}

export function compareAgainstBaseline(
  baseline: BaselineDocument,
  currentPages: readonly PageScanRecord[],
  failOnImpact: readonly ImpactLevel[] = ['critical', 'serious'],
  currentScope?: ScanScopeSummary
): BaselineComparison {
  const baseByPage = new Map<string, BaselinePageEntry>();
  for (const page of baseline.pages) {
    baseByPage.set(page.pageId, page);
  }

  const currByPage = new Map<string, Map<string, Array<BaselineNodeFingerprint & { target: string[] }>>>();
  const incompleteByPage = new Map<string, Map<string, BaselineNodeFingerprint[]>>();
  const currPathByPage = new Map<string, string>();
  const currContextByPage = new Map<string, PageScanContext | undefined>();
  const evaluatedByPage = new Map<string, Set<string> | null>();
  for (const page of currentPages) {
    const rules = new Map<string, Array<BaselineNodeFingerprint & { target: string[] }>>();
    for (const v of page.violations) {
      rules.set(
        v.ruleId,
        v.nodes.map((n) => ({ ...fingerprintNode(n), target: n.target }))
      );
    }
    const incRules = new Map<string, BaselineNodeFingerprint[]>();
    for (const inc of page.incomplete) {
      incRules.set(
        inc.ruleId,
        inc.nodes.map((n) => fingerprintNode(n))
      );
    }
    currByPage.set(page.pageId, rules);
    incompleteByPage.set(page.pageId, incRules);
    currPathByPage.set(page.pageId, page.path);
    currContextByPage.set(page.pageId, page.scanContext);
    evaluatedByPage.set(page.pageId, page.evaluatedRuleIds ? new Set(page.evaluatedRuleIds) : null);
  }
  const disabledSet = new Set(currentScope?.disableRules ?? []);
  const contextScopeChanged = scopesDiffer(baseline.scanScope, currentScope);

  // Never treat pages removed from the current scan as having "resolved" violations.
  const missingBaselinePages: MissingBaselinePage[] = [];
  for (const [pageId, basePage] of baseByPage) {
    if (!currByPage.has(pageId)) {
      const baselineViolationCount = basePage.rules.reduce((sum, r) => sum + r.nodes.length, 0);
      missingBaselinePages.push({
        pageId,
        path: basePage.path,
        baselineViolationCount,
        status: 'not-scanned',
      });
    }
  }
  missingBaselinePages.sort((a, b) => a.pageId.localeCompare(b.pageId));

  const scannedPageIds = [...currByPage.keys()].sort();
  const pathChangedPages: PathChangedBaselinePage[] = [];
  const contextChangedPages: ContextChangedBaselinePage[] = [];
  const groups: RuleDiffGroup[] = [];

  for (const pageId of scannedPageIds) {
    const basePage = baseByPage.get(pageId);
    const currentPath = currPathByPage.get(pageId) ?? '';
    const baseRules = new Map<string, BaselineNodeFingerprint[]>();
    if (basePage) {
      for (const r of basePage.rules) baseRules.set(r.ruleId, r.nodes);
    }
    const currRules = currByPage.get(pageId)!;
    const ruleIds = [...new Set([...baseRules.keys(), ...currRules.keys()])].sort();

    // Same pageId mapped to a different route path must never auto-resolve old findings
    // or silently treat findings on different routes as identical.
    const pagePathChanged = Boolean(basePage && basePage.path !== currentPath);
    if (pagePathChanged && basePage) {
      pathChangedPages.push({
        pageId,
        baselinePath: basePage.path,
        currentPath,
        baselineViolationCount: basePage.rules.reduce((sum, r) => sum + r.nodes.length, 0),
        status: 'path-changed',
      });
    }

    const currentContext = currContextByPage.get(pageId);
    const pageContextChanged = Boolean(basePage && pageContextsDiffer(basePage.scanContext, currentContext));
    const knownContextChanged = pageContextChanged && Boolean(basePage?.scanContext && currentContext);
    const contextUnknown = pageContextChanged && !knownContextChanged;
    if (pageContextChanged && basePage) {
      contextChangedPages.push({
        pageId,
        baselineContext: basePage.scanContext ?? null,
        currentContext: currentContext ?? null,
        status: basePage.scanContext && currentContext ? 'context-changed' : 'context-unknown',
      });
    }

    const evaluatedSet = evaluatedByPage.get(pageId) ?? null;
    for (const ruleId of ruleIds) {
      const baseNodes = baseRules.get(ruleId) ?? [];
      const currNodes = currRules.get(ruleId) ?? [];

      if (pagePathChanged || knownContextChanged) {
        const driftReason = pagePathChanged ? 'baseline-page-path-changed' : 'baseline-page-context-changed';
        const driftedFindings: DiffFinding[] = [
          ...baseNodes.map((n) => ({
            status: 'ambiguous' as const,
            target: null,
            impact: n.impact,
            reason: driftReason,
          })),
          ...currNodes.map((n) => ({
            status: 'ambiguous' as const,
            target: n.target,
            impact: n.impact,
            reason: driftReason,
          })),
        ];
        const currHighest =
          currNodes
            .map((n) => n.impact ?? 'unknown')
            .sort((a, b) => getImpactRank(b) - getImpactRank(a))[0] ?? 'unknown';
        groups.push({
          pageId,
          ruleId,
          baselineCount: baseNodes.length,
          currentCount: currNodes.length,
          countDelta: currNodes.length - baseNodes.length,
          regressionHighestImpact: currHighest,
          confidentNewCount: 0,
          escalatedCount: 0,
          confidentResolvedCount: 0,
          ambiguousCount: driftedFindings.length,
          unchangedCount: 0,
          ciSignal: 'REVIEW_INDETERMINATE',
          findings: driftedFindings,
        });
        continue;
      }

      const notEvaluated =
        baseNodes.length > 0 &&
        currNodes.length === 0 &&
        (disabledSet.has(ruleId) ||
          (evaluatedSet !== null && !evaluatedSet.has(ruleId)) ||
          contextScopeChanged);

      if (notEvaluated) {
        groups.push({
          pageId,
          ruleId,
          baselineCount: baseNodes.length,
          currentCount: 0,
          countDelta: -baseNodes.length,
          regressionHighestImpact: 'unknown',
          confidentNewCount: 0,
          escalatedCount: 0,
          confidentResolvedCount: 0,
          ambiguousCount: baseNodes.length,
          unchangedCount: 0,
          ciSignal: 'REVIEW_INDETERMINATE',
          findings: baseNodes.map((n) => ({
            status: 'ambiguous',
            target: null,
            impact: n.impact,
            reason: 'rule-not-evaluated-in-current-scope',
          })),
        });
        continue;
      }

      const incNodes = incompleteByPage.get(pageId)?.get(ruleId) ?? [];
      const group = compareRuleGroup(pageId, ruleId, baseNodes, currNodes, failOnImpact, contextScopeChanged, incNodes);
      // Legacy baselines have no comparable viewport/color metadata. Preserve
      // their existing positive regression signals (never lower a CI failure),
      // but do not confidently claim a resolution under an unknown context.
      if (contextUnknown && group.confidentResolvedCount > 0) {
        group.findings = group.findings.map((finding) =>
          finding.status === 'resolved'
            ? { ...finding, status: 'ambiguous', reason: 'baseline-page-context-unknown' }
            : finding
        );
        group.ambiguousCount += group.confidentResolvedCount;
        group.confidentResolvedCount = 0;
        if (group.ciSignal === 'PASS_NO_REGRESSION') group.ciSignal = 'REVIEW_INDETERMINATE';
      }
      groups.push(group);
    }
  }

  return {
    algorithmVersion: MATCHER_ALGORITHM_VERSION,
    scopeChanged: contextScopeChanged,
    groups,
    missingBaselinePages,
    pathChangedPages,
    ...(contextChangedPages.length > 0 ? { contextChangedPages } : {}),
    summary: {
      failCount: groups.filter((g) => g.ciSignal === 'FAIL_REGRESSION').length,
      warnCount: groups.filter((g) => g.ciSignal === 'WARN_REGRESSION_BELOW_THRESHOLD').length,
      indeterminateCount: groups.filter((g) => g.ciSignal === 'REVIEW_INDETERMINATE').length,
      passCount: groups.filter((g) => g.ciSignal === 'PASS_NO_REGRESSION').length,
      missingBaselinePageCount: missingBaselinePages.length,
      pathChangedPageCount: pathChangedPages.length,
      ...(contextChangedPages.length > 0 ? { contextChangedPageCount: contextChangedPages.length } : {}),
    },
  };
}
