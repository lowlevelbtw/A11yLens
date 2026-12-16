import { writeFileAtomic } from './config.js';
import { sanitizeExternalHref } from './report.js';
import type { ScanReportOutput } from './normalize.js';
import { APP_VERSION } from './version.js';

function mapImpactToSarifLevel(impact: string | null): 'error' | 'warning' | 'note' {
  if (impact === 'critical' || impact === 'serious') return 'error';
  if (impact === 'moderate') return 'warning';
  return 'note';
}

export function normalizeSarifArtifactUri(pagePath: string): string {
  const pathname = (pagePath.split(/[?#]/)[0] ?? '/').trim();
  const endsWithSlash = pathname.endsWith('/');
  const safeSegments: string[] = [];
  for (const seg of pathname.split('/')) {
    if (!seg || seg === '.') continue;
    // Canonical single-pass HTTP decode preserves distinct filenames like /%2520.html vs /%20.html.
    let singleDecoded = seg;
    try {
      singleDecoded = decodeURIComponent(seg);
    } catch {
      singleDecoded = seg;
    }
    // Multi-pass probe solely for traversal/control-char detection (never used for emission).
    let probeDecoded = singleDecoded;
    for (let i = 0; i < 2; i += 1) {
      try {
        const next = decodeURIComponent(probeDecoded);
        if (next === probeDecoded) break;
        probeDecoded = next;
      } catch {
        break;
      }
    }
    if (
      seg === '..' ||
      singleDecoded === '..' ||
      singleDecoded === '.' ||
      probeDecoded === '..' ||
      probeDecoded === '.' ||
      singleDecoded.includes('/') ||
      singleDecoded.includes('\\') ||
      probeDecoded.includes('/') ||
      probeDecoded.includes('\\') ||
      /[\x00-\x1f\x7f]/.test(singleDecoded) ||
      /[\x00-\x1f\x7f]/.test(probeDecoded)
    ) {
      continue;
    }
    safeSegments.push(encodeURIComponent(singleDecoded));
  }
  if (safeSegments.length === 0) return 'index.html';
  const joined = safeSegments.join('/');
  return endsWithSlash ? `${joined}/index.html` : joined;
}

export function renderSarifReport(report: ScanReportOutput): string {
  const rulesMap = new Map<
    string,
    {
      id: string;
      shortDescription: { text: string };
      fullDescription: { text: string };
      helpUri?: string;
      properties: { tags: string[] };
    }
  >();

  const results: Array<{
    ruleId: string;
    level: 'error' | 'warning' | 'note';
    message: { text: string };
    locations: Array<{
      physicalLocation: {
        artifactLocation: { uri: string };
      };
      logicalLocations: Array<{ name: string; kind: string }>;
    }>;
  }> = [];

  for (const page of report.pages) {
    const uri = normalizeSarifArtifactUri(page.path);
    for (const v of page.violations) {
      if (!rulesMap.has(v.ruleId)) {
        rulesMap.set(v.ruleId, {
          id: v.ruleId,
          shortDescription: { text: v.help || v.ruleId },
          fullDescription: { text: v.description || v.help || v.ruleId },
          ...(v.helpUrl && sanitizeExternalHref(v.helpUrl) ? { helpUri: sanitizeExternalHref(v.helpUrl)! } : {}),
          properties: { tags: [...new Set(['accessibility', ...v.tags])] },
        });
      }
      for (const node of v.nodes) {
        const selector = node.target.join(' ') || '(document)';
        results.push({
          ruleId: v.ruleId,
          level: mapImpactToSarifLevel(node.impact ?? v.impact),
          message: {
            text: `[${page.pageId}] ${v.help || v.ruleId} — target: ${selector}${node.failureSummary ? ` (${node.failureSummary})` : ''}`,
          },
          locations: [
            {
              physicalLocation: { artifactLocation: { uri } },
              logicalLocations: [{ name: selector, kind: 'element' }],
            },
          ],
        });
      }
    }
  }

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'A11yLens',
            version: APP_VERSION,
            informationUri: 'https://github.com/lowlevelbtw/A11yLens',
            rules: [...rulesMap.values()].sort((a, b) => a.id.localeCompare(b.id)),
          },
        },
        results,
      },
    ],
  };

  return `${JSON.stringify(sarif, null, 2)}\n`;
}

export async function writeSarifReport(filePath: string, report: ScanReportOutput): Promise<void> {
  await writeFileAtomic(filePath, renderSarifReport(report));
}
