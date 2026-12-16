export type AgentPillar = 'read' | 'inspect' | 'gather' | 'use';
export type PillarStatus = 'pass' | 'warn' | 'missing' | 'not-applicable';

export interface AgentIssue {
  pillar: AgentPillar;
  code: string;
  severity: 'warning' | 'info';
  message: string;
  count: number;
}

export interface AgentActionSample {
  role: string;
  name: string | null;
  nameSource:
    | 'aria-label'
    | 'aria-labelledby'
    | 'label-for'
    | 'label-wrapped'
    | 'text'
    | 'img-alt'
    | 'title'
    | 'placeholder-only'
    | 'none';
  locatorHint: string | null;
  locatorAttribute: 'id' | 'data-testid' | 'data-test' | 'data-cy' | 'name' | 'aria-label' | null;
  locatorMatchCount: number | null;
  locatorUnique: boolean;
  titleHint?: string | null;
  disabled: boolean;
  hiddenOrInert: boolean;
}

export interface RawAgentControl {
  tag: string;
  role: string;
  name: string | null;
  nameSource: AgentActionSample['nameSource'];
  brokenLabelledBy: boolean;
  isFormField: boolean;
  hasExplicitOrWrappedLabel: boolean;
  placeholderOnly: boolean;
  titleOnly?: boolean;
  titleHint?: string | null;
  disabled: boolean;
  hiddenOrInert: boolean;
  regionHint: string;
  locatorAttribute: AgentActionSample['locatorAttribute'];
  locatorValue: string | null;
  locatorMatchCount: number | null;
}

export interface RawAgentHeading {
  level: number;
  text: string;
  hidden: boolean;
}

export interface RawAgentDomData {
  hasMainLandmark: boolean;
  hasNavLandmark: boolean;
  hasTitle: boolean;
  hasLang: boolean;
  hasMetaDescription: boolean;
  hasCanonical: boolean;
  headings: RawAgentHeading[];
  jsonLdScripts: string[];
  openGraphProperties: string[];
  tableCount: number;
  semanticTableCount: number;
  visibleTextChars: number;
  markupChars: number;
  formCount: number;
  controls: RawAgentControl[];
}

export interface AgentReadinessSnapshot {
  namingMethod: 'dom-heuristic-v1';
  pillarStatus: Record<AgentPillar, PillarStatus>;
  // READ: document structure & clarity
  hasMainLandmark: boolean;
  hasNavLandmark: boolean;
  hasTitle: boolean;
  hasLang: boolean;
  hasMetaDescription: boolean;
  hasCanonical: boolean;
  h1Count: number;
  emptyHeadingCount: number;
  hiddenHeadingCount: number;
  skippedHeadingLevelCount: number;
  totalHeadingsFound: number;
  headingOutline: string[];
  headingOutlineTruncated: boolean;
  // GATHER: structured information & density heuristic
  jsonLdCount: number;
  jsonLdValidCount: number;
  jsonLdInvalidCount: number;
  hasJsonLd: boolean;
  openGraphTagsFound: string[];
  hasOpenGraph: boolean;
  openGraphComplete: boolean;
  tableCount: number;
  semanticTableCount: number;
  genericLinkCount: number;
  visibleTextChars: number;
  markupChars: number;
  textToMarkupRatio: number;
  // INSPECT & USE: action discovery, locators, and control/form usability
  formCount: number;
  unlabeledInputCount: number;
  placeholderOnlyInputCount: number;
  titleOnlyInputCount: number;
  brokenLabelRefCount: number;
  disabledOrHiddenControlCount: number;
  interactiveTotal: number;
  interactiveNamed: number;
  interactiveUnnamed: number;
  duplicateControlNameCount: number;
  interactiveWithLocator: number;
  interactiveWithUniqueLocator: number;
  ambiguousLocatorCount: number;
  actionSamples: AgentActionSample[];
  actionSamplesTruncated: boolean;
  issues: AgentIssue[];
}

const GENERIC_LINK_TEXTS = new Set([
  'click here',
  'here',
  'read more',
  'learn more',
  'more',
  'link',
  'details',
  'view',
  'go',
]);

const REQUIRED_OG_TAGS = ['og:title', 'og:type', 'og:url'];

export function escapeCssAttrValue(value: string): string {
  return value
    .replace(/\0/g, '\uFFFD')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\a ')
    .replace(/\r/g, '\\d ')
    .replace(/\f/g, '\\c ');
}

export function escapeCssIdent(value: string): string {
  const chars = Array.from(value);
  const firstCp = chars[0]?.codePointAt(0);
  let out = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0)!;
    if (cp === 0) {
      out += '\uFFFD';
    } else if (
      (cp >= 0x0001 && cp <= 0x001f) ||
      cp === 0x007f ||
      (i === 0 && cp >= 0x0030 && cp <= 0x0039) ||
      (i === 1 && cp >= 0x0030 && cp <= 0x0039 && firstCp === 0x002d)
    ) {
      out += `\\${cp.toString(16)} `;
    } else if (i === 0 && chars.length === 1 && cp === 0x002d) {
      out += '\\-';
    } else if (
      cp >= 0x0080 ||
      cp === 0x002d ||
      cp === 0x005f ||
      (cp >= 0x0030 && cp <= 0x0039) ||
      (cp >= 0x0041 && cp <= 0x005a) ||
      (cp >= 0x0061 && cp <= 0x007a)
    ) {
      out += ch;
    } else {
      out += `\\${ch}`;
    }
  }
  return out;
}

export function buildLocatorHint(
  tag: string,
  attribute: AgentActionSample['locatorAttribute'],
  value: string | null
): string | null {
  if (!attribute || !value || value.trim() === '') return null;
  if (attribute === 'id') {
    return `#${escapeCssIdent(value)}`;
  }
  const safeTag = /^[a-z][a-z0-9-]*$/i.test(tag) ? tag.toLowerCase() : '';
  const attrExpr = `[${attribute}="${escapeCssAttrValue(value)}"]`;
  if (attribute === 'name' || attribute === 'aria-label') {
    return `${safeTag}${attrExpr}`;
  }
  return attrExpr;
}

export function evaluateAgentReadiness(raw: RawAgentDomData): AgentReadinessSnapshot {
  const issues: AgentIssue[] = [];

  // READ pillar
  const visibleHeadings = raw.headings.filter((h) => !h.hidden);
  const hiddenHeadingCount = raw.headings.length - visibleHeadings.length;
  const emptyHeadingCount = visibleHeadings.filter((h) => h.text.trim() === '').length;
  const h1Count = visibleHeadings.filter((h) => h.level === 1 && h.text.trim() !== '').length;

  let skippedHeadingLevelCount = 0;
  let prevLevel = 0;
  for (const h of visibleHeadings) {
    if (h.text.trim() === '') continue;
    if (prevLevel > 0 && h.level > prevLevel + 1) {
      skippedHeadingLevelCount += 1;
    }
    prevLevel = h.level;
  }

  const outlineSource = visibleHeadings.filter((h) => h.level >= 1 && h.level <= 3);
  const headingOutline = outlineSource
    .slice(0, 20)
    .map((h) => `H${h.level}: ${h.text.trim().slice(0, 80) || '(empty)'}`);
  const headingOutlineTruncated = outlineSource.length > 20;

  if (!raw.hasTitle) {
    issues.push({ pillar: 'read', code: 'missing-title', severity: 'warning', message: 'Missing or empty <title> element.', count: 1 });
  }
  if (!raw.hasLang) {
    issues.push({ pillar: 'read', code: 'missing-lang', severity: 'warning', message: 'Missing <html lang="..."> attribute.', count: 1 });
  }
  if (!raw.hasMainLandmark) {
    issues.push({ pillar: 'read', code: 'missing-main', severity: 'warning', message: 'No <main> landmark — agents cannot isolate primary content.', count: 1 });
  }
  if (h1Count !== 1) {
    issues.push({ pillar: 'read', code: 'h1-count', severity: 'warning', message: `Expected 1 visible non-empty <h1>, found ${h1Count}.`, count: 1 });
  }
  if (emptyHeadingCount > 0) {
    issues.push({ pillar: 'read', code: 'empty-headings', severity: 'warning', message: `${emptyHeadingCount} visible heading(s) have empty text.`, count: emptyHeadingCount });
  }
  if (skippedHeadingLevelCount > 0) {
    issues.push({ pillar: 'read', code: 'skipped-heading-levels', severity: 'warning', message: `${skippedHeadingLevelCount} heading level skip(s) detected in outline.`, count: skippedHeadingLevelCount });
  }
  if (!raw.hasMetaDescription) {
    issues.push({ pillar: 'read', code: 'missing-meta-description', severity: 'info', message: 'Optional metadata: no <meta name="description"> tag found.', count: 1 });
  }

  const readRequiredMissing = !raw.hasTitle || !raw.hasLang || !raw.hasMainLandmark;
  const readHasWarn = issues.some((i) => i.pillar === 'read' && i.severity === 'warning');
  const readStatus: PillarStatus = readRequiredMissing ? 'missing' : readHasWarn ? 'warn' : 'pass';

  // GATHER pillar
  const MAX_JSON_LD_SCRIPTS = 50;
  const MAX_JSON_LD_BYTES = 262_144;
  let jsonLdValidCount = 0;
  let jsonLdInvalidCount = 0;
  for (const scriptText of raw.jsonLdScripts.slice(0, MAX_JSON_LD_SCRIPTS)) {
    if (!scriptText.trim() || Buffer.byteLength(scriptText, 'utf8') > MAX_JSON_LD_BYTES) {
      jsonLdInvalidCount += 1;
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(scriptText);
      if (parsed && typeof parsed === 'object') jsonLdValidCount += 1;
      else jsonLdInvalidCount += 1;
    } catch {
      jsonLdInvalidCount += 1;
    }
  }
  const ogSet = new Set(raw.openGraphProperties.map((p) => p.toLowerCase()));
  const openGraphTagsFound = [...ogSet].sort();
  const hasOpenGraph = openGraphTagsFound.length > 0;
  const openGraphComplete = REQUIRED_OG_TAGS.every((tag) => ogSet.has(tag));

  const textToMarkupRatio =
    raw.markupChars > 0 ? Number((raw.visibleTextChars / raw.markupChars).toFixed(3)) : 0;

  // INSPECT & USE pillars
  const activeControls = raw.controls.filter((c) => !c.disabled && !c.hiddenOrInert);
  const disabledOrHiddenControlCount = raw.controls.length - activeControls.length;

  let interactiveNamed = 0;
  let unlabeledInputCount = 0;
  let placeholderOnlyInputCount = 0;
  let titleOnlyInputCount = 0;
  let brokenLabelRefCount = 0;
  let genericLinkCount = 0;
  let interactiveWithLocator = 0;
  let interactiveWithUniqueLocator = 0;
  let ambiguousLocatorCount = 0;

  const regionRoleNameCounts = new Map<string, number>();
  const actionSamples: AgentActionSample[] = [];

  for (const c of activeControls) {
    if (c.brokenLabelledBy) brokenLabelRefCount += 1;
    if (c.placeholderOnly) placeholderOnlyInputCount += 1;
    const isTitleOnlyFormField = Boolean(
      c.isFormField && !c.hasExplicitOrWrappedLabel && (c.titleOnly || c.nameSource === 'title')
    );
    if (isTitleOnlyFormField) titleOnlyInputCount += 1;

    const hasReliableName = Boolean(
      c.name && c.nameSource !== 'placeholder-only' && !isTitleOnlyFormField
    );
    if (hasReliableName && c.name) {
      interactiveNamed += 1;
      const key = `${c.regionHint}|${c.role}|${c.name.toLowerCase()}`;
      regionRoleNameCounts.set(key, (regionRoleNameCounts.get(key) ?? 0) + 1);
      if (c.role === 'link' && GENERIC_LINK_TEXTS.has(c.name.toLowerCase())) {
        genericLinkCount += 1;
      }
    } else if (c.isFormField) {
      unlabeledInputCount += 1;
    }

    const hint = buildLocatorHint(c.tag, c.locatorAttribute, c.locatorValue);
    const isUnique = Boolean(hint && c.locatorMatchCount === 1);
    if (hint) {
      interactiveWithLocator += 1;
      if (isUnique) interactiveWithUniqueLocator += 1;
      else if (c.locatorMatchCount !== null && c.locatorMatchCount > 1) ambiguousLocatorCount += 1;
    }

    if (actionSamples.length < 25) {
      actionSamples.push({
        role: c.role,
        name: c.name ? c.name.slice(0, 120) : null,
        nameSource: c.nameSource,
        locatorHint: hint,
        locatorAttribute: hint ? c.locatorAttribute : null,
        locatorMatchCount: hint ? c.locatorMatchCount : null,
        locatorUnique: isUnique,
        ...(c.titleHint ? { titleHint: c.titleHint.slice(0, 120) } : {}),
        disabled: c.disabled,
        hiddenOrInert: c.hiddenOrInert,
      });
    }
  }
  const actionSamplesTruncated = activeControls.length > 25;

  let duplicateControlNameCount = 0;
  for (const freq of regionRoleNameCounts.values()) {
    if (freq > 1) duplicateControlNameCount += freq - 1;
  }

  const interactiveTotal = activeControls.length;
  const interactiveUnnamed = Math.max(0, interactiveTotal - interactiveNamed);

  // GATHER issues
  if (jsonLdInvalidCount > 0) {
    issues.push({ pillar: 'gather', code: 'invalid-json-ld', severity: 'warning', message: `${jsonLdInvalidCount} <script type="application/ld+json"> block(s) failed JSON parsing.`, count: jsonLdInvalidCount });
  }
  if (hasOpenGraph && !openGraphComplete) {
    issues.push({ pillar: 'gather', code: 'incomplete-open-graph', severity: 'info', message: 'OpenGraph metadata is partially present (missing one of og:title, og:type, og:url).', count: 1 });
  }
  if (raw.tableCount > raw.semanticTableCount) {
    const nonSem = raw.tableCount - raw.semanticTableCount;
    issues.push({ pillar: 'gather', code: 'tables-without-headers', severity: 'warning', message: `${nonSem} <table> element(s) lack <th> header cells.`, count: nonSem });
  }
  if (genericLinkCount > 0) {
    issues.push({ pillar: 'gather', code: 'generic-links', severity: 'warning', message: `${genericLinkCount} link(s) use generic text ("click here", "read more", etc.) without clear destination.`, count: genericLinkCount });
  }

  const gatherHasWarn = issues.some((i) => i.pillar === 'gather' && i.severity === 'warning');
  const gatherStatus: PillarStatus = gatherHasWarn ? 'warn' : 'pass';

  // INSPECT issues
  if (ambiguousLocatorCount > 0) {
    issues.push({ pillar: 'inspect', code: 'ambiguous-locators', severity: 'warning', message: `${ambiguousLocatorCount} control locator(s) match multiple elements in the DOM.`, count: ambiguousLocatorCount });
  }
  const withoutUnique = Math.max(0, interactiveTotal - interactiveWithUniqueLocator);
  if (interactiveTotal > 0 && withoutUnique > 0) {
    issues.push({ pillar: 'inspect', code: 'non-unique-or-missing-locators', severity: 'warning', message: `${withoutUnique} active control(s) lack a verified unique attribute locator in this snapshot.`, count: withoutUnique });
  }
  const inspectStatus: PillarStatus =
    interactiveTotal === 0
      ? 'not-applicable'
      : issues.some((i) => i.pillar === 'inspect' && i.severity === 'warning')
        ? 'warn'
        : 'pass';

  // USE issues
  if (interactiveUnnamed > 0) {
    issues.push({ pillar: 'use', code: 'unnamed-controls', severity: 'warning', message: `${interactiveUnnamed} active control(s) have no reliable accessible name (heuristic).`, count: interactiveUnnamed });
  }
  if (unlabeledInputCount > 0) {
    issues.push({ pillar: 'use', code: 'unlabeled-inputs', severity: 'warning', message: `${unlabeledInputCount} form field(s) lack an explicit, wrapped, or ARIA label.`, count: unlabeledInputCount });
  }
  if (placeholderOnlyInputCount > 0) {
    issues.push({ pillar: 'use', code: 'placeholder-only-inputs', severity: 'warning', message: `${placeholderOnlyInputCount} form field(s) rely solely on placeholder text instead of a label.`, count: placeholderOnlyInputCount });
  }
  if (titleOnlyInputCount > 0) {
    issues.push({ pillar: 'use', code: 'title-only-inputs', severity: 'warning', message: `${titleOnlyInputCount} form field(s) rely solely on a title attribute instead of an explicit, wrapped, or ARIA label.`, count: titleOnlyInputCount });
  }
  if (brokenLabelRefCount > 0) {
    issues.push({ pillar: 'use', code: 'broken-aria-labelledby', severity: 'warning', message: `${brokenLabelRefCount} control(s) reference a missing or empty aria-labelledby target.`, count: brokenLabelRefCount });
  }
  if (duplicateControlNameCount > 0) {
    issues.push({ pillar: 'use', code: 'duplicate-control-names', severity: 'warning', message: `${duplicateControlNameCount} repeated control name(s) in the same region can cause agent mis-clicks.`, count: duplicateControlNameCount });
  }
  const useStatus: PillarStatus =
    interactiveTotal === 0
      ? 'not-applicable'
      : issues.some((i) => i.pillar === 'use' && i.severity === 'warning')
        ? 'warn'
        : 'pass';

  return {
    namingMethod: 'dom-heuristic-v1',
    pillarStatus: {
      read: readStatus,
      inspect: inspectStatus,
      gather: gatherStatus,
      use: useStatus,
    },
    hasMainLandmark: raw.hasMainLandmark,
    hasNavLandmark: raw.hasNavLandmark,
    hasTitle: raw.hasTitle,
    hasLang: raw.hasLang,
    hasMetaDescription: raw.hasMetaDescription,
    hasCanonical: raw.hasCanonical,
    h1Count,
    emptyHeadingCount,
    hiddenHeadingCount,
    skippedHeadingLevelCount,
    totalHeadingsFound: visibleHeadings.length,
    headingOutline,
    headingOutlineTruncated,
    jsonLdCount: raw.jsonLdScripts.length,
    jsonLdValidCount,
    jsonLdInvalidCount,
    hasJsonLd: jsonLdValidCount > 0,
    openGraphTagsFound,
    hasOpenGraph,
    openGraphComplete,
    tableCount: raw.tableCount,
    semanticTableCount: raw.semanticTableCount,
    genericLinkCount,
    visibleTextChars: raw.visibleTextChars,
    markupChars: raw.markupChars,
    textToMarkupRatio,
    formCount: raw.formCount,
    unlabeledInputCount,
    placeholderOnlyInputCount,
    titleOnlyInputCount,
    brokenLabelRefCount,
    disabledOrHiddenControlCount,
    interactiveTotal,
    interactiveNamed,
    interactiveUnnamed,
    duplicateControlNameCount,
    interactiveWithLocator,
    interactiveWithUniqueLocator,
    ambiguousLocatorCount,
    actionSamples,
    actionSamplesTruncated,
    issues,
  };
}
