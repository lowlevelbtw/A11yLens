import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { evaluateAgentReadiness, type RawAgentControl, type RawAgentDomData, type RawAgentHeading } from './agent.js';
import { assertNoSymlinkAncestors, ConfigError, type A11yLensConfig } from './config.js';
import {
  AUTOMATED_ONLY_DISCLAIMER,
  SCHEMA_VERSION,
  normalizePageResult,
  type BlockedResourceSummary,
  type PageScanRecord,
  type RawAxeResult,
  type ScanReportOutput,
} from './normalize.js';

const require = createRequire(import.meta.url);

export type ScanErrorCode =
  | 'BROWSER_LAUNCH_FAILED'
  | 'NAVIGATION_FAILED'
  | 'SCAN_TIMEOUT'
  | 'AXE_EXECUTION_FAILED'
  | 'NORMALIZATION_FAILED'
  | 'SERIALIZATION_FAILED'
  | 'OUTPUT_WRITE_FAILED';

export class ScanError extends Error {
  readonly code: ScanErrorCode;

  constructor(code: ScanErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ScanError';
    this.code = code;
  }
}

export interface ScanDependencies {
  launchBrowser?: () => Promise<Browser>;
  runAxeOnPage?: (page: Page, axePath: string, timeoutMs: number, preloadedSource?: string, axeOptions?: A11yLensConfig['axe']) => Promise<RawAxeResult>;
  axeScriptPath?: string;
  playwrightVersion?: string;
  axeCoreVersion?: string;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

export function isAllowedRequestUrl(requestUrl: string, allowedOrigin: string): boolean {
  try {
    const parsed = new URL(requestUrl);
    if (parsed.protocol === 'data:') return true;
    return parsed.origin === allowedOrigin;
  } catch {
    return false;
  }
}

export function isAllowedDocumentUrl(documentUrl: string, allowedOrigin: string): boolean {
  try {
    const parsed = new URL(documentUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.origin === allowedOrigin;
  } catch {
    return false;
  }
}

export function isAllowedWebSocketUrl(wsUrl: string, allowedOrigin: string): boolean {
  try {
    const parsed = new URL(wsUrl);
    const allowed = new URL(allowedOrigin);
    if (allowed.protocol !== 'http:' && allowed.protocol !== 'https:') return false;
    const expectedProtocol = allowed.protocol === 'https:' ? 'wss:' : 'ws:';
    if (parsed.protocol !== expectedProtocol) return false;
    return parsed.hostname.toLowerCase() === allowed.hostname.toLowerCase() && parsed.port === allowed.port;
  } catch {
    return false;
  }
}

export function buildExternalRoutePattern(allowedOrigin: string): RegExp {
  const escaped = allowedOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(?!${escaped}(?:/|\\?|#|$)|data:|about:)`, 'i');
}

function isWithinRoot(canonicalTarget: string, canonicalRoot: string): boolean {
  return canonicalTarget === canonicalRoot || canonicalTarget.startsWith(`${canonicalRoot}${sep}`);
}

const MAX_SERVABLE_FILE_BYTES = 16 * 1024 * 1024;
const SENSITIVE_FILENAMES = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']);
const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx']);

export function isSensitiveStaticPath(canonicalRoot: string, canonicalTarget: string): boolean {
  const rel = relative(canonicalRoot, canonicalTarget);
  if (!rel || rel === '.') return false;
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    // Deny dotfiles & dot-directories (.env, .env.local, .npmrc, .git, .a11ylens.json, .ssh, etc.)
    if (seg.startsWith('.')) return true;
    const lower = seg.toLowerCase();
    if (SENSITIVE_FILENAMES.has(lower)) return true;
  }
  const lastSeg = segments[segments.length - 1] ?? '';
  if (SENSITIVE_EXTENSIONS.has(extname(lastSeg).toLowerCase())) return true;
  return false;
}

export async function resolveSafeStaticFile(
  canonicalRoot: string,
  rawUrlPath: string
): Promise<{ status: 200; filePath: string } | { status: 308; location: string } | { status: 400 | 403 | 404 | 413 }> {
  const rawPathname = rawUrlPath.split('?')[0] ?? '/';
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPathname);
  } catch {
    return { status: 400 };
  }

  const relPath = decodedPath.replace(/^\/+/, '');
  const lexicalPath = resolve(canonicalRoot, relPath);
  if (!isWithinRoot(lexicalPath, canonicalRoot)) {
    return { status: 403 };
  }
  if (isSensitiveStaticPath(canonicalRoot, lexicalPath)) {
    return { status: 403 };
  }

  let canonicalTarget: string;
  try {
    canonicalTarget = await realpath(lexicalPath);
  } catch {
    return { status: 404 };
  }

  if (!isWithinRoot(canonicalTarget, canonicalRoot) || isSensitiveStaticPath(canonicalRoot, canonicalTarget)) {
    return { status: 403 };
  }

  try {
    const info = await stat(canonicalTarget);
    if (info.isDirectory()) {
      const indexCandidate = join(canonicalTarget, 'index.html');
      const canonicalIndex = await realpath(indexCandidate);
      if (!isWithinRoot(canonicalIndex, canonicalRoot) || isSensitiveStaticPath(canonicalRoot, canonicalIndex)) {
        return { status: 403 };
      }
      const indexInfo = await stat(canonicalIndex);
      if (!indexInfo.isFile()) return { status: 403 };
      if (indexInfo.size > MAX_SERVABLE_FILE_BYTES) return { status: 413 };
      if (!rawPathname.endsWith('/')) {
        // Redirect only after checking the index. The browser needs the trailing
        // slash to resolve relative assets against this directory, not its parent.
        // Keep the Location root-relative, even for a raw request with extra
        // leading slashes or a literal backslash.
        const relativePath = rawPathname.replace(/^\/+/, '').replace(/[\\#]/g, encodeURIComponent);
        const location = (relativePath ? `/${relativePath}/` : '/') + rawUrlPath.slice(rawPathname.length);
        return { status: 308, location };
      }
      return { status: 200, filePath: canonicalIndex };
    }
    if (!info.isFile()) return { status: 403 };
    if (info.size > MAX_SERVABLE_FILE_BYTES) return { status: 413 };
    return { status: 200, filePath: canonicalTarget };
  } catch {
    return { status: 404 };
  }
}

function extractSafeOrigin(requestUrl: string): string {
  try {
    return new URL(requestUrl).origin;
  } catch {
    return 'invalid-url';
  }
}

function readPackageVersion(pkgName: string): string {
  let dir = dirname(require.resolve(pkgName));
  for (let depth = 0; depth < 4; depth += 1) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) {
      const pkg = require(candidate) as { name?: string; version?: string };
      if (pkg.name === pkgName && typeof pkg.version === 'string') {
        return pkg.version;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'unknown';
}

function resolveAxeScriptPath(): string {
  const entry = require.resolve('axe-core');
  return join(dirname(entry), 'axe.min.js');
}

const MAX_STATIC_CACHE_ENTRIES = 128;
const MAX_STATIC_CACHE_BYTES = 32 * 1024 * 1024;

async function startStaticLoopbackServer(rootDirectory: string): Promise<{ server: Server; origin: string }> {
  const resolvedRoot = resolve(rootDirectory);
  let rootInfo;
  try {
    rootInfo = await stat(resolvedRoot);
  } catch {
    throw new ConfigError(`Static directory "${rootDirectory}" does not exist or is not accessible.`);
  }
  if (!rootInfo.isDirectory()) {
    throw new ConfigError(`Static path "${rootDirectory}" is not a directory.`);
  }
  const canonicalRoot = realpathSync(resolvedRoot);
  const assetCache = new Map<string, { body: Buffer; mime: string }>();
  let cachedBytes = 0;

  const server = createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end('Method Not Allowed');
      return;
    }
    const resolved = await resolveSafeStaticFile(canonicalRoot, req.url ?? '/');
    if (resolved.status === 308) {
      res.writeHead(308, { location: resolved.location }).end();
      return;
    }
    if (resolved.status !== 200) {
      const messages = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 413: 'Payload Too Large' } as const;
      res.writeHead(resolved.status).end(messages[resolved.status]);
      return;
    }
    try {
      let entry = assetCache.get(resolved.filePath);
      if (!entry) {
        const body = await readFile(resolved.filePath);
        const mime = MIME_TYPES[extname(resolved.filePath).toLowerCase()] ?? 'application/octet-stream';
        entry = { body, mime };
        if (
          assetCache.size < MAX_STATIC_CACHE_ENTRIES &&
          cachedBytes + body.byteLength <= MAX_STATIC_CACHE_BYTES
        ) {
          assetCache.set(resolved.filePath, entry);
          cachedBytes += body.byteLength;
        }
      }
      res.writeHead(200, { 'content-type': entry.mime, 'content-length': String(entry.body.byteLength), 'x-content-type-options': 'nosniff' }).end(req.method === 'HEAD' ? undefined : entry.body);
    } catch {
      res.writeHead(404).end('Not Found');
    }
  });

  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;

  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });

  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr.port !== 'number') {
    server.close();
    throw new Error('Failed to bind local static server on 127.0.0.1.');
  }
  return { server, origin: `http://127.0.0.1:${addr.port}` };
}

export async function runAxeWithTimeout(
  page: Page,
  axePath: string,
  timeoutMs: number,
  preloadedSource?: string,
  axeOptions?: A11yLensConfig['axe']
): Promise<RawAxeResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  // Timeout covers both script injection, axe.run(), and deterministic agent-readiness DOM inspection.
  const scanPromise = (async (): Promise<RawAxeResult> => {
    if (preloadedSource === undefined) {
      await page.addScriptTag({ path: axePath });
    }
    const runEvaluate = (axeSource?: string, skipAxe = false) =>
      page.evaluate(async ({ opts, axeSource: srcText, skipAxe: skipAxeRun }) => {
      interface DomEl {
        nodeType?: number;
        nodeValue?: string | null;
        childNodes?: ArrayLike<DomEl>;
        tagName?: string;
        textContent?: string | null;
        innerText?: string;
        hasAttribute?: (name: string) => boolean;
        getAttribute?: (name: string) => string | null;
        parentElement?: DomEl | null;
        matches?: (sel: string) => boolean;
        closest?: (sel: string) => DomEl | null;
        querySelector?: (sel: string) => DomEl | null;
        querySelectorAll?: (sel: string) => ArrayLike<DomEl>;
        disabled?: boolean;
        hidden?: boolean;
      }
      const scope = globalThis as unknown as {
        document?: {
          fonts?: { ready?: Promise<unknown> };
          title?: string;
          documentElement?: { lang?: string; outerHTML?: string };
          body?: { innerText?: string };
          getElementById?: (id: string) => DomEl | null;
          querySelector?: (sel: string) => DomEl | null;
          querySelectorAll?: (sel: string) => ArrayLike<DomEl>;
        };
        getComputedStyle?: (el: DomEl) => { display?: string; visibility?: string };
        axe?: { run: (ctx: unknown, runOpts?: Record<string, unknown>) => Promise<RawAxeResult> };
      };
      if (scope.document?.fonts?.ready) {
        await Promise.race([
          scope.document.fonts.ready,
          new Promise<void>((r) => setTimeout(r, 1500)),
        ]);
      }
      let axeResult: RawAxeResult = { violations: [], passes: [], incomplete: [], inapplicable: [] };
      if (!skipAxeRun) {
      let axeRunner: { run: (ctx: unknown, runOpts?: Record<string, unknown>) => Promise<RawAxeResult> } | undefined;
      if (typeof srcText === 'string' && srcText.length > 0) {
        try {
          const isolatedModule: { exports: Record<string, unknown> } = { exports: {} };
          const factory = new Function('module', 'exports', srcText) as (
            m: { exports: Record<string, unknown> },
            e: Record<string, unknown>
          ) => void;
          factory(isolatedModule, isolatedModule.exports);
          const exported = isolatedModule.exports as { run?: unknown; default?: { run?: unknown } };
          if (typeof exported.run === 'function') {
            axeRunner = exported as unknown as { run: (ctx: unknown, runOpts?: Record<string, unknown>) => Promise<RawAxeResult> };
          } else if (exported.default && typeof exported.default.run === 'function') {
            axeRunner = exported.default as unknown as { run: (ctx: unknown, runOpts?: Record<string, unknown>) => Promise<RawAxeResult> };
          }
        } catch {
          // Strict CSP without unsafe-eval falls back to injected global axe below.
        }
      }
      if (!axeRunner && scope.axe && typeof scope.axe.run === 'function') {
        axeRunner = scope.axe;
      }
      if (!axeRunner) {
        throw new Error('axe-core failed to initialize on the page.');
      }

      const axeContext =
        opts?.include || opts?.exclude
          ? {
              ...(opts.include ? { include: opts.include.map((s) => [s]) } : {}),
              ...(opts.exclude ? { exclude: opts.exclude.map((s) => [s]) } : {}),
            }
          : scope.document;

      const runOpts: Record<string, unknown> = {};
      if (opts?.tags && opts.tags.length > 0) {
        runOpts.runOnly = { type: 'tag', values: opts.tags };
      }
      if (opts?.disableRules && opts.disableRules.length > 0) {
        const rules: Record<string, { enabled: boolean }> = {};
        for (const id of opts.disableRules) rules[id] = { enabled: false };
        runOpts.rules = rules;
      }

      axeResult = await axeRunner.run(axeContext, Object.keys(runOpts).length > 0 ? runOpts : undefined);
      if (
        !axeResult ||
        typeof axeResult !== 'object' ||
        !Array.isArray(axeResult.violations) ||
        !Array.isArray(axeResult.passes)
      ) {
        throw new Error('axe-core returned an invalid result payload.');
      }
      }
      const doc = scope.document;
      let rawAgentDom: RawAgentDomData | undefined;

      if (doc && typeof doc.querySelector === 'function' && typeof doc.querySelectorAll === 'function') {
        const isHidden = (el: DomEl): boolean => {
          if (el.closest?.('[hidden],[inert],[aria-hidden="true"]')) return true;
          if (typeof scope.getComputedStyle === 'function') {
            const ownStyle = scope.getComputedStyle(el);
            if (
              ownStyle.display === 'none' ||
              ownStyle.visibility === 'hidden' ||
              ownStyle.visibility === 'collapse'
            ) {
              return true;
            }
          }
          let cur: DomEl | null | undefined = el;
          while (cur) {
            if (cur.hidden || cur.hasAttribute?.('inert') || cur.getAttribute?.('aria-hidden') === 'true') {
              return true;
            }
            if (typeof scope.getComputedStyle === 'function' && scope.getComputedStyle(cur).display === 'none') {
              return true;
            }
            cur = cur.parentElement;
          }
          return false;
        };

        const SKIP_TEXT_TAGS = new Set(['style', 'script', 'noscript', 'template']);
        const NESTED_CONTROL_TAGS = new Set(['select', 'textarea', 'input', 'button']);
        const extractAccessibleText = (node: DomEl, excludeControl?: DomEl): string => {
          if (!node.childNodes) {
            return (node.textContent ?? '').replace(/\s+/g, ' ').trim();
          }
          const parts: string[] = [];
          const walk = (cur: DomEl, isRoot: boolean): void => {
            if (!isRoot) {
              if (cur.nodeType === 3) {
                const txt = (cur.nodeValue ?? '').trim();
                if (txt) parts.push(txt);
                return;
              }
              if (cur.nodeType !== 1) return;
              const curTag = (cur.tagName ?? '').toLowerCase();
              if (SKIP_TEXT_TAGS.has(curTag)) return;
              if (excludeControl && (cur === excludeControl || NESTED_CONTROL_TAGS.has(curTag))) return;
              if (isHidden(cur)) return;
            }
            const children = cur.childNodes;
            if (!children) return;
            for (let i = 0; i < children.length; i += 1) {
              const child = children[i];
              if (child) walk(child, false);
            }
          };
          walk(node, true);
          return parts.join(' ').replace(/\s+/g, ' ').trim();
        };

        const escapeAttr = (v: string): string =>
          v.replace(/\0/g, '\uFFFD').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ').replace(/\r/g, '\\d ').replace(/\f/g, '\\c ');
        const cssApi = (globalThis as unknown as { CSS?: { escape?: (v: string) => string } }).CSS;
        const escapeId = (v: string): string => {
          if (cssApi && typeof cssApi.escape === 'function') {
            return cssApi.escape(v);
          }
          const chars = Array.from(v);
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
        };

        const countMatches = (selector: string): number | null => {
          try {
            return doc.querySelectorAll!(selector).length;
          } catch {
            return null;
          }
        };

        const controlSelector =
          'a[href],button,input:not([type="hidden"]),select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="combobox"],[role="textbox"],[role="switch"],[role="tab"],[role="menuitem"],[role="slider"],[role="spinbutton"],[role="searchbox"]';
        const controlEls = Array.from(doc.querySelectorAll(controlSelector)).slice(0, 5000);
        const controls: RawAgentControl[] = [];
        const regionIds = new Map<DomEl, string>();
        let nextRegionSeq = 0;
        const getRegionHint = (el: DomEl): string => {
          const regionEl = el.closest?.('main,nav,header,footer,aside,form,section,article');
          if (!regionEl) return 'body';
          const existing = regionIds.get(regionEl);
          if (existing) return existing;
          const rTag = (regionEl.tagName ?? 'region').toLowerCase();
          const rId = (regionEl.getAttribute?.('id') ?? '').trim();
          const rLabel = (regionEl.getAttribute?.('aria-label') ?? '').trim();
          nextRegionSeq += 1;
          const hint = rId
            ? `${rTag}#${rId}@${nextRegionSeq}`
            : rLabel
              ? `${rTag}[${rLabel.slice(0, 40)}]@${nextRegionSeq}`
              : `${rTag}@${nextRegionSeq}`;
          regionIds.set(regionEl, hint);
          return hint;
        };

        for (const el of controlEls) {
          const tag = (el.tagName ?? '').toLowerCase();
          const explicitRole = (el.getAttribute?.('role') ?? '').trim().toLowerCase();
          const inputType = (el.getAttribute?.('type') ?? 'text').trim().toLowerCase();
          const isButtonInput =
            tag === 'input' &&
            (inputType === 'submit' || inputType === 'button' || inputType === 'reset' || inputType === 'image');
          const role =
            explicitRole ||
            (tag === 'a'
              ? 'link'
              : tag === 'button' || tag === 'summary' || isButtonInput
                ? 'button'
                : tag === 'select'
                  ? 'combobox'
                  : tag === 'textarea'
                    ? 'textbox'
                    : tag === 'input'
                      ? inputType === 'checkbox'
                        ? 'checkbox'
                        : inputType === 'radio'
                          ? 'radio'
                          : inputType === 'range'
                            ? 'slider'
                            : inputType === 'number'
                              ? 'spinbutton'
                              : inputType === 'search'
                                ? 'searchbox'
                                : 'textbox'
                      : 'control');

          const isFormField = (tag === 'input' && !isButtonInput) || tag === 'select' || tag === 'textarea';
          const hiddenOrInert = isHidden(el);
          let matchesDisabled = false;
          try {
            matchesDisabled = Boolean(el.matches?.(':disabled'));
          } catch {
            matchesDisabled = false;
          }
          const disabled = Boolean(
            el.disabled ||
              matchesDisabled ||
              el.hasAttribute?.('disabled') ||
              el.getAttribute?.('aria-disabled') === 'true' ||
              el.closest?.('[aria-disabled="true"]')
          );

          const ariaLabel = (el.getAttribute?.('aria-label') ?? '').trim();
          const labelledByRaw = (el.getAttribute?.('aria-labelledby') ?? '').trim();
          let labelledByText = '';
          let brokenLabelledBy = false;
          if (labelledByRaw) {
            const ids = labelledByRaw.split(/\s+/).filter(Boolean);
            const parts: string[] = [];
            for (const refId of ids) {
              const target = doc.getElementById?.(refId) ?? null;
              const txt = (target?.textContent ?? '').replace(/\s+/g, ' ').trim();
              if (target && txt) parts.push(txt);
              else brokenLabelledBy = true;
            }
            labelledByText = parts.join(' ').trim();
          }

          const id = (el.getAttribute?.('id') ?? '').trim();
          let explicitLabelText = '';
          if (id) {
            let lbls: DomEl[] = [];
            try {
              lbls = Array.from(doc.querySelectorAll(`label[for="${escapeAttr(id)}"]`));
            } catch {
              lbls = [];
            }
            const labelParts: string[] = [];
            for (const lbl of lbls) {
              if (isHidden(lbl)) continue;
              const txt = extractAccessibleText(lbl, el);
              if (txt) labelParts.push(txt);
            }
            explicitLabelText = labelParts.join(' ').trim();
          }
          const wrappedLbl = el.closest?.('label');
          const wrappedLabelText =
            wrappedLbl && !isHidden(wrappedLbl) ? extractAccessibleText(wrappedLbl, el) : '';

          const inputValueText =
            tag === 'input' && (inputType === 'submit' || inputType === 'button' || inputType === 'reset')
              ? (el.getAttribute?.('value') ?? '').trim()
              : '';
          const ownText = isFormField ? '' : inputValueText || extractAccessibleText(el);
          let imgAlt = '';
          if (tag === 'input' && inputType === 'image') {
            imgAlt = (el.getAttribute?.('alt') ?? '').trim();
          } else {
            const imgs = Array.from(el.querySelectorAll?.('img[alt]') ?? []);
            for (const img of imgs) {
              if (isHidden(img)) continue;
              const alt = (img.getAttribute?.('alt') ?? '').trim();
              if (alt) {
                imgAlt = alt;
                break;
              }
            }
          }
          const titleAttr = (el.getAttribute?.('title') ?? '').trim();
          const placeholderAttr = (el.getAttribute?.('placeholder') ?? '').trim();

          let name: string | null = null;
          let nameSource: RawAgentControl['nameSource'] = 'none';
          if (labelledByText) {
            name = labelledByText;
            nameSource = 'aria-labelledby';
          } else if (ariaLabel) {
            name = ariaLabel;
            nameSource = 'aria-label';
          } else if (explicitLabelText) {
            name = explicitLabelText;
            nameSource = 'label-for';
          } else if (wrappedLabelText) {
            name = wrappedLabelText;
            nameSource = 'label-wrapped';
          } else if (ownText) {
            name = ownText;
            nameSource = 'text';
          } else if (imgAlt) {
            name = imgAlt;
            nameSource = 'img-alt';
          } else if (titleAttr) {
            name = titleAttr;
            nameSource = 'title';
          } else if (placeholderAttr) {
            name = placeholderAttr;
            nameSource = 'placeholder-only';
          }

          const hasExplicitOrWrappedLabel = Boolean(explicitLabelText || wrappedLabelText || ariaLabel || labelledByText);
          const titleOnly = isFormField && !hasExplicitOrWrappedLabel && Boolean(titleAttr);
          const placeholderOnly = isFormField && !hasExplicitOrWrappedLabel && !titleOnly && Boolean(placeholderAttr);

          const dataTestId = (el.getAttribute?.('data-testid') ?? '').trim();
          const dataTest = (el.getAttribute?.('data-test') ?? '').trim();
          const dataCy = (el.getAttribute?.('data-cy') ?? '').trim();
          const nameAttr = (el.getAttribute?.('name') ?? '').trim();

          const candidates: Array<{
            attr: NonNullable<RawAgentControl['locatorAttribute']>;
            val: string;
            sel: string;
          }> = [];
          if (id) candidates.push({ attr: 'id', val: id, sel: `#${escapeId(id)}` });
          if (dataTestId) candidates.push({ attr: 'data-testid', val: dataTestId, sel: `[data-testid="${escapeAttr(dataTestId)}"]` });
          if (dataTest) candidates.push({ attr: 'data-test', val: dataTest, sel: `[data-test="${escapeAttr(dataTest)}"]` });
          if (dataCy) candidates.push({ attr: 'data-cy', val: dataCy, sel: `[data-cy="${escapeAttr(dataCy)}"]` });
          if (nameAttr) candidates.push({ attr: 'name', val: nameAttr, sel: `${tag}[name="${escapeAttr(nameAttr)}"]` });
          if (ariaLabel) candidates.push({ attr: 'aria-label', val: ariaLabel, sel: `${tag}[aria-label="${escapeAttr(ariaLabel)}"]` });

          let locatorAttribute: RawAgentControl['locatorAttribute'] = null;
          let locatorValue: string | null = null;
          let locatorMatchCount: number | null = null;
          for (const cand of candidates) {
            const count = countMatches(cand.sel);
            if (locatorAttribute === null) {
              locatorAttribute = cand.attr;
              locatorValue = cand.val;
              locatorMatchCount = count;
            }
            if (count === 1) {
              locatorAttribute = cand.attr;
              locatorValue = cand.val;
              locatorMatchCount = 1;
              break;
            }
          }

          const regionHint = getRegionHint(el);

          controls.push({
            tag,
            role,
            name,
            nameSource,
            brokenLabelledBy,
            isFormField,
            hasExplicitOrWrappedLabel,
            placeholderOnly,
            titleOnly,
            titleHint: titleAttr || null,
            disabled,
            hiddenOrInert,
            regionHint,
            locatorAttribute,
            locatorValue,
            locatorMatchCount,
          });
        }

        const headings: RawAgentHeading[] = Array.from(doc.querySelectorAll('h1,h2,h3,h4,h5,h6')).slice(0, 1000).map((h) => ({
          level: Number((h.tagName ?? 'H1').slice(1)) || 1,
          text: (h.textContent ?? '').replace(/\s+/g, ' ').trim(),
          hidden: isHidden(h),
        }));

        const MAX_JSON_LD_BYTES = 262_144;
        const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
        const utf8ByteLength = (str: string): number =>
          utf8Encoder ? utf8Encoder.encode(str).length : str.length * 3;
        const jsonLdScripts = Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))
          .slice(0, 50)
          .map((s) => {
            const trimmed = (s.textContent ?? '').trim();
            return utf8ByteLength(trimmed) > MAX_JSON_LD_BYTES ? '__A11YLENS_JSONLD_OVERSIZED__' : trimmed;
          });
        const openGraphProperties = Array.from(doc.querySelectorAll('meta[property^="og:"][content]'))
          .map((m) => {
            const prop = (m.getAttribute?.('property') ?? '').trim();
            const content = (m.getAttribute?.('content') ?? '').trim();
            return prop && content ? prop : '';
          })
          .filter(Boolean);

        const tables = Array.from(doc.querySelectorAll('table'));
        const semanticTableCount = tables.filter((t) => Boolean(t.querySelector?.('th'))).length;

        rawAgentDom = {
          hasMainLandmark: Boolean(doc.querySelector('main,[role="main"]')),
          hasNavLandmark: Boolean(doc.querySelector('nav,[role="navigation"]')),
          hasTitle: Boolean((doc.title ?? '').trim()),
          hasLang: Boolean((doc.documentElement?.lang ?? '').trim()),
          hasMetaDescription: Boolean(doc.querySelector('meta[name="description"][content]')),
          hasCanonical: Boolean(doc.querySelector('link[rel="canonical"][href]')),
          headings,
          jsonLdScripts,
          openGraphProperties,
          tableCount: tables.length,
          semanticTableCount,
          visibleTextChars: (doc.body?.innerText ?? '').trim().length,
          markupChars: (doc.documentElement?.outerHTML ?? '').length,
          formCount: doc.querySelectorAll('form').length,
          controls,
        };
      }

      return { axeResult, rawAgentDom };
    }, { opts: axeOptions, axeSource, skipAxe });

    let evalOut: { axeResult: RawAxeResult; rawAgentDom?: RawAgentDomData } | undefined;
    const maybeCtx = typeof (page as unknown as { context?: () => unknown }).context === 'function'
      ? (page.context() as { newCDPSession?: (p: Page) => Promise<{ send: (m: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>; detach: () => Promise<void> }> })
      : undefined;

    if (preloadedSource !== undefined && maybeCtx && typeof maybeCtx.newCDPSession === 'function') {
      let cdp: { send: (m: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>; detach: () => Promise<void> } | undefined;
      try {
        cdp = await maybeCtx.newCDPSession(page);
        const frameTree = (await cdp.send('Page.getFrameTree')) as { frameTree?: { frame?: { id?: string } } };
        const frameId = frameTree?.frameTree?.frame?.id;
        if (frameId) {
          const world = (await cdp.send('Page.createIsolatedWorld', {
            frameId,
            worldName: 'a11ylens-isolated',
            grantUniveralAccess: false,
          })) as { executionContextId?: number };
          const contextId = world?.executionContextId;
          if (typeof contextId === 'number') {
            // Load axe-core inside the V8 isolated world (immune to page window.Function / window.axe tampering & page CSP)
            await cdp.send('Runtime.evaluate', {
              contextId,
              expression: preloadedSource,
              returnByValue: false,
            });
            const axeOptsJson = JSON.stringify(axeOptions ?? null);
            const isoRes = (await cdp.send('Runtime.evaluate', {
              contextId,
              awaitPromise: true,
              returnByValue: true,
              expression: `(async () => {
                const opts = ${axeOptsJson};
                if (document.fonts && document.fonts.ready) {
                  await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]);
                }
                if (!globalThis.axe || typeof globalThis.axe.run !== 'function') {
                  throw new Error('axe-core failed to initialize in isolated world.');
                }
                const axeContext = opts && (opts.include || opts.exclude)
                  ? Object.assign(
                      {},
                      opts.include ? { include: opts.include.map((s) => [s]) } : {},
                      opts.exclude ? { exclude: opts.exclude.map((s) => [s]) } : {}
                    )
                  : document;
                const runOpts = {};
                if (opts && opts.tags && opts.tags.length > 0) {
                  runOpts.runOnly = { type: 'tag', values: opts.tags };
                }
                if (opts && opts.disableRules && opts.disableRules.length > 0) {
                  const rules = {};
                  for (const id of opts.disableRules) rules[id] = { enabled: false };
                  runOpts.rules = rules;
                }
                const axeResult = await globalThis.axe.run(axeContext, Object.keys(runOpts).length > 0 ? runOpts : undefined);
                if (!axeResult || typeof axeResult !== 'object' || !Array.isArray(axeResult.violations) || !Array.isArray(axeResult.passes)) {
                  throw new Error('axe-core returned an invalid result payload.');
                }
                return axeResult;
              })()`,
            })) as { result?: { value?: RawAxeResult }; exceptionDetails?: { text?: string } };
            if (isoRes.exceptionDetails) {
              throw new Error(isoRes.exceptionDetails.text ?? 'Isolated axe-core evaluation failed.');
            }
            const isolatedAxeResult = isoRes.result?.value;
            if (isolatedAxeResult && Array.isArray(isolatedAxeResult.violations) && Array.isArray(isolatedAxeResult.passes)) {
              // Run agent-readiness DOM extraction via main evaluate without trusting main-world axe
              const domOnly = await runEvaluate(undefined, true).catch(() => undefined);
              evalOut = { axeResult: isolatedAxeResult, rawAgentDom: domOnly?.rawAgentDom };
            }
          }
        }
      } finally {
        if (cdp) await cdp.detach().catch(() => undefined);
      }
    }

    if (!evalOut) {
      try {
        evalOut = await runEvaluate(preloadedSource);
      } catch (err) {
        if (
          preloadedSource !== undefined &&
          err instanceof Error &&
          err.message.includes('axe-core failed to initialize')
        ) {
          await page.addScriptTag({ content: preloadedSource });
          evalOut = await runEvaluate(undefined);
        } else {
          throw err;
        }
      }
    }

    if (!evalOut || !evalOut.axeResult) {
      throw new Error('axe-core evaluation returned an empty result.');
    }
    if (evalOut.rawAgentDom) {
      evalOut.axeResult.agentReadiness = evaluateAgentReadiness(evalOut.rawAgentDom);
    }
    return evalOut.axeResult;
  })();

  scanPromise.catch(() => {
    if (!timedOut) return;
  });

  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new ScanError('SCAN_TIMEOUT', `axe-core scan exceeded ${timeoutMs}ms timeout.`));
      }, timeoutMs);
    });
    return await Promise.race([scanPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function runScan(
  config: A11yLensConfig,
  deps: ScanDependencies = {}
): Promise<ScanReportOutput> {
  const launchBrowser =
    deps.launchBrowser ??
    (() =>
      chromium.launch({
        headless: true,
        args: [
          '--disable-background-timer-throttling',
          '--disable-renderer-backgrounding',
          '--disable-backgrounding-occluded-windows',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1',
        ],
      }));
  const runAxeOnPage = deps.runAxeOnPage ?? runAxeWithTimeout;
  const axeScriptPath = deps.axeScriptPath ?? resolveAxeScriptPath();

  let staticServer: Server | undefined;
  let targetOrigin = config.origin;
  let browser: Browser | undefined;

  if (config.dir) {
    const resolvedDir = resolve(config.dir);
    let dirInfo;
    try {
      dirInfo = await stat(resolvedDir);
    } catch {
      throw new ConfigError(`Static directory "${config.dir}" does not exist or is not accessible.`);
    }
    if (!dirInfo.isDirectory()) {
      throw new ConfigError(`Static path "${config.dir}" is not a directory.`);
    }
  }

  try {
    const serverPromise = config.dir
      ? startStaticLoopbackServer(config.dir).catch((error) => {
          if (error instanceof ConfigError) throw error;
          throw new ScanError('NAVIGATION_FAILED', `Failed to start static server for "${config.dir}".`, error);
        })
      : Promise.resolve(undefined);

    const browserPromise = launchBrowser().catch((error) => {
      throw new ScanError(
        'BROWSER_LAUNCH_FAILED',
        'Failed to launch Chromium via Playwright. Run "npx playwright install chromium --only-shell" if Chromium is not installed.',
        error
      );
    });

    const axePreloadPromise = readFile(axeScriptPath, 'utf8').catch(() => undefined);

    const [serverResult, browserResult, preloadedAxeSource] = await Promise.all([
      serverPromise.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      ),
      browserPromise.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      ),
      axePreloadPromise,
    ]);

    if (serverResult.ok && serverResult.value) {
      staticServer = serverResult.value.server;
      targetOrigin = serverResult.value.origin;
    }
    if (browserResult.ok) {
      browser = browserResult.value;
    }
    if (!serverResult.ok) throw serverResult.error;
    if (!browserResult.ok) throw browserResult.error;
    if (!targetOrigin) {
      throw new ScanError('NAVIGATION_FAILED', 'No target origin or static directory configured.');
    }

    const pages = new Array<PageScanRecord>(config.pages.length);
    let detectedAxeVersion = deps.axeCoreVersion ?? readPackageVersion('axe-core');

    if (!browser) {
      throw new ScanError('BROWSER_LAUNCH_FAILED', 'Browser instance was not initialized.');
    }
    const activeBrowser: Browser = browser;
    const resolvedOrigin = targetOrigin;
    const externalRoutePattern = buildExternalRoutePattern(resolvedOrigin);
    const workerCount = Math.min(config.concurrency, config.pages.length);
    let nextIndex = 0;
    let firstError: unknown = undefined;
    const activeContexts = new Set<BrowserContext>();

    async function scanWorker(): Promise<void> {
      while (firstError === undefined) {
        const currentIndex = nextIndex;
        if (currentIndex >= config.pages.length) return;
        nextIndex += 1;

        const target = config.pages[currentIndex]!;
        let context: BrowserContext | undefined;
        let contextClosePromise: Promise<void> | null = null;
        const closeContextOnce = (): Promise<void> => {
          if (!context) return Promise.resolve();
          if (!contextClosePromise) {
            activeContexts.delete(context);
            contextClosePromise = context.close().catch(() => undefined);
          }
          return contextClosePromise;
        };
        let expectedTeardown = false;
        let cdpRedirectFailure: ScanError | null = null;
        let rejectCdpFailure: ((err: ScanError) => void) | null = null;
        const cdpFailurePromise = new Promise<never>((_, reject) => {
          rejectCdpFailure = reject;
        });
        cdpFailurePromise.catch(() => undefined);
        const pendingCdpCommands = new Set<Promise<void>>();
        const triggerCdpFailure = (message: string, cause: unknown): void => {
          if (expectedTeardown) return;
          if (!cdpRedirectFailure) {
            cdpRedirectFailure = new ScanError(
              'NAVIGATION_FAILED',
              `Redirect protection failed on "${target.id}": ${message}`,
              cause
            );
            void closeContextOnce();
            rejectCdpFailure?.(cdpRedirectFailure);
          }
        };
        const trackCdpCommand = (cmdPromise: Promise<unknown>, failureMessage: string): void => {
          const tracked = cmdPromise.then(
            () => undefined,
            (err) => {
              triggerCdpFailure(failureMessage, err);
            }
          );
          pendingCdpCommands.add(tracked);
          void tracked.finally(() => {
            pendingCdpCommands.delete(tracked);
          });
        };
        const raceWithCdpFailure = <T>(op: Promise<T>): Promise<T> => {
          op.catch(() => undefined);
          if (cdpRedirectFailure) return Promise.reject(cdpRedirectFailure);
          return Promise.race([op, cdpFailurePromise]);
        };
        const drainPendingCdpCommands = async (): Promise<void> => {
          while (pendingCdpCommands.size > 0) {
            await Promise.allSettled([...pendingCdpCommands]);
          }
          if (cdpRedirectFailure) {
            throw cdpRedirectFailure;
          }
        };
        const blockedMap = new Map<string, BlockedResourceSummary>();

        try {
          let page: Page;
          // Explicitly retain the Playwright defaults when no override is supplied.
          const activeViewport = target.viewport ?? config.viewport ?? { width: 1280, height: 720 };
          const activeColorScheme = target.colorScheme ?? config.colorScheme ?? 'light';
          try {
            context = await activeBrowser.newContext({
              serviceWorkers: 'block',
              reducedMotion: 'reduce',
              viewport: activeViewport,
              colorScheme: activeColorScheme,
            });
            activeContexts.add(context);
            const recordBlocked = (blockedOrigin: string, resourceType: string): void => {
              const MAX_BLOCKED_MAP_ENTRIES = 200;
              const key = `${blockedOrigin}|${resourceType}`;
              const existing = blockedMap.get(key);
              if (existing) {
                existing.count += 1;
              } else if (blockedMap.size < MAX_BLOCKED_MAP_ENTRIES) {
                blockedMap.set(key, { origin: blockedOrigin, resourceType, count: 1 });
              } else {
                const overflowKey = '(overflow)|other';
                const overflow = blockedMap.get(overflowKey);
                if (overflow) overflow.count += 1;
                else blockedMap.set(overflowKey, { origin: '(overflow)', resourceType: 'other', count: 1 });
              }
            };
            await context.route(externalRoutePattern, (route) => {
              const req = route.request();
              const reqUrl = req.url();
              if (isAllowedRequestUrl(reqUrl, resolvedOrigin)) {
                return route.continue();
              }
              recordBlocked(extractSafeOrigin(reqUrl), req.resourceType());
              return route.abort('blockedbyclient');
            });
            if (typeof (context as unknown as { routeWebSocket?: unknown }).routeWebSocket === 'function') {
              await context.routeWebSocket(/.*/, (ws) => {
                const wsUrl = ws.url();
                if (isAllowedWebSocketUrl(wsUrl, resolvedOrigin)) {
                  ws.connectToServer();
                  return;
                }
                recordBlocked(extractSafeOrigin(wsUrl), 'websocket');
                void ws.close({ code: 1008, reason: 'Blocked by A11yLens local-only policy' });
              });
            }
            if (typeof (context as unknown as { addInitScript?: unknown }).addInitScript === 'function') {
              await context.addInitScript(() => {
                type WorkerCtor = new (scriptUrl: unknown, options?: unknown) => unknown;
                const g = globalThis as unknown as {
                  Worker?: WorkerCtor;
                  SharedWorker?: WorkerCtor;
                  DOMException?: new (message: string, name: string) => Error;
                };
                const origWorker = g.Worker;
                const origSharedWorker = g.SharedWorker;
                const makeSecurityError = (msg: string): Error =>
                  typeof g.DOMException === 'function' ? new g.DOMException(msg, 'SecurityError') : new Error(msg);
                // Block Worker & SharedWorker unconditionally during local-only scans because
                // Playwright routeWebSocket / SharedWorker fetch cannot intercept worker-spawned sockets.
                if (typeof origWorker === 'function') {
                  const GuardedWorker = function () {
                    throw makeSecurityError('Blocked Worker by A11yLens local-only policy.');
                  } as unknown as WorkerCtor;
                  GuardedWorker.prototype = origWorker.prototype;
                  if (origWorker.prototype && typeof origWorker.prototype === 'object') {
                    Object.defineProperty(origWorker.prototype, 'constructor', {
                      value: GuardedWorker,
                      writable: false,
                      configurable: false,
                    });
                  }
                  Object.defineProperty(globalThis, 'Worker', { value: GuardedWorker, writable: false, configurable: false });
                }
                if (typeof origSharedWorker === 'function') {
                  const GuardedSharedWorker = function () {
                    throw makeSecurityError('Blocked SharedWorker by A11yLens local-only policy.');
                  } as unknown as WorkerCtor;
                  GuardedSharedWorker.prototype = origSharedWorker.prototype;
                  if (origSharedWorker.prototype && typeof origSharedWorker.prototype === 'object') {
                    Object.defineProperty(origSharedWorker.prototype, 'constructor', {
                      value: GuardedSharedWorker,
                      writable: false,
                      configurable: false,
                    });
                  }
                  Object.defineProperty(globalThis, 'SharedWorker', { value: GuardedSharedWorker, writable: false, configurable: false });
                }
              });
            }
            page = await context.newPage();
            page.on('popup', (popup) => { void popup.close().catch(() => undefined); });
            // LOOP-17: Fail-closed CDP Fetch Response-stage redirect protection.
            // Required for all real browser runs and any injected context exposing newCDPSession.
            const hasCdpSession = typeof (context as unknown as { newCDPSession?: unknown }).newCDPSession === 'function';
            const requireRedirectGuard = !deps?.launchBrowser || hasCdpSession;
            if (requireRedirectGuard) {
              if (!hasCdpSession) {
                throw new Error('Browser context does not expose newCDPSession() required for redirect protection.');
              }
              const fetchCdp = await (
                context as unknown as {
                  newCDPSession: (p: Page) => Promise<{
                    send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
                    on: (event: string, listener: (payload: Record<string, unknown>) => void) => void;
                    detach: () => Promise<void>;
                  }>;
                }
              ).newCDPSession(page);
              let cdpDetached = false;
              const detachCdp = (): void => {
                if (cdpDetached) return;
                cdpDetached = true;
                void fetchCdp.detach().catch(() => undefined);
              };
              try {
                await fetchCdp.send('Fetch.enable', {
                  patterns: [{ urlPattern: '*', requestStage: 'Response' }],
                });
              } catch (cdpInitErr) {
                detachCdp();
                throw new Error(
                  `Failed to enable CDP Fetch redirect protection: ${cdpInitErr instanceof Error ? cdpInitErr.message : String(cdpInitErr)}`
                );
              }
              fetchCdp.on('Fetch.requestPaused', (ev) => {
                if (expectedTeardown) return;
                const requestId = typeof ev.requestId === 'string' ? ev.requestId : '';
                if (!requestId) return;
                const status = typeof ev.responseStatusCode === 'number' ? ev.responseStatusCode : 0;
                const reqObj = ev.request as { url?: string } | undefined;
                const reqUrl = typeof reqObj?.url === 'string' ? reqObj.url : resolvedOrigin;
                const resType = typeof ev.resourceType === 'string' ? ev.resourceType.toLowerCase() : 'other';
                if (status >= 300 && status < 400 && Array.isArray(ev.responseHeaders)) {
                  const locHeader = (ev.responseHeaders as Array<{ name?: string; value?: string }>).find(
                    (h) => typeof h.name === 'string' && h.name.toLowerCase() === 'location'
                  );
                  if (locHeader && typeof locHeader.value === 'string' && locHeader.value.trim() !== '') {
                    let targetUrl = '';
                    try {
                      targetUrl = new URL(locHeader.value.trim(), reqUrl).href;
                    } catch {
                      targetUrl = '';
                    }
                    if (!targetUrl || !isAllowedRequestUrl(targetUrl, resolvedOrigin)) {
                      recordBlocked(extractSafeOrigin(targetUrl || locHeader.value), resType);
                      trackCdpCommand(
                        fetchCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }),
                        'CDP Fetch.failRequest failed during redirect block.'
                      );
                      return;
                    }
                  }
                }
                trackCdpCommand(
                  fetchCdp.send('Fetch.continueResponse', { requestId }),
                  'CDP Fetch.continueResponse failed during response handling.'
                );
              });
              if (typeof (page as unknown as { once?: unknown }).once === 'function') {
                page.once('close', detachCdp);
              }
            }
          } catch (error) {
            throw new ScanError(
              'BROWSER_LAUNCH_FAILED',
              `Failed to initialize browser context/page for "${target.id}".`,
              error
            );
          }

          const url = `${resolvedOrigin}${target.path}`;
          try {
            const response = await raceWithCdpFailure(
              page.goto(url, {
                waitUntil: 'load',
                timeout: config.navigationTimeoutMs,
              })
            );
            if (!response || !response.ok()) {
              throw new Error(`HTTP ${response ? response.status() : 'no-response'} loading ${url}`);
            }
            await drainPendingCdpCommands();
            if (typeof page.url === 'function' && !isAllowedDocumentUrl(page.url(), resolvedOrigin)) {
              throw new Error(`Blocked cross-origin redirect to ${page.url()}`);
            }
            if (target.waitForSelector && typeof page.waitForSelector === 'function') {
              await raceWithCdpFailure(
                page.waitForSelector(target.waitForSelector, {
                  state: 'attached',
                  timeout: config.navigationTimeoutMs,
                })
              );
              await drainPendingCdpCommands();
            }
          } catch (error) {
            if (cdpRedirectFailure) throw cdpRedirectFailure;
            if (error instanceof ScanError) throw error;
            throw new ScanError('NAVIGATION_FAILED', `Failed to load page "${target.id}" (${target.path}).`, error);
          }

          let rawAxe: RawAxeResult;
          try {
            rawAxe = await raceWithCdpFailure(
              runAxeOnPage(page, axeScriptPath, config.scanTimeoutMs, preloadedAxeSource, config.axe)
            );
            await drainPendingCdpCommands();
          } catch (error) {
            if (cdpRedirectFailure) throw cdpRedirectFailure;
            if (error instanceof ScanError) throw error;
            throw new ScanError('AXE_EXECUTION_FAILED', `axe-core execution failed on "${target.id}".`, error);
          }

          if (typeof rawAxe?.testEngine?.version === 'string') {
            detectedAxeVersion = rawAxe.testEngine.version;
          }

          try {
            const normalized = normalizePageResult(target, rawAxe, [...blockedMap.values()]);
            normalized.scanContext = { viewport: { ...activeViewport }, colorScheme: activeColorScheme };
            if (config.screenshots && normalized.violationNodeCount > 0 && typeof page.screenshot === 'function') {
              const shotDir = join(dirname(config.reportHtmlPath), 'screenshots');
              const safeSlug = target.id.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || `page-${currentIndex}`;
              const shotFile = `${safeSlug}-${currentIndex}.png`;
              const shotFullPath = join(shotDir, shotFile);
              assertNoSymlinkAncestors(shotFullPath);
              await mkdir(shotDir, { recursive: true });
              assertNoSymlinkAncestors(shotFullPath);
              await raceWithCdpFailure(page.screenshot({ path: shotFullPath, fullPage: true }));
              normalized.screenshotPath = `screenshots/${shotFile}`;
            }
            await drainPendingCdpCommands();
            pages[currentIndex] = normalized;
          } catch (error) {
            if (cdpRedirectFailure) throw cdpRedirectFailure;
            if (error instanceof ScanError || error instanceof ConfigError) throw error;
            throw new ScanError('NORMALIZATION_FAILED', `Failed to normalize axe results for "${target.id}".`, error);
          }
        } catch (error) {
          if (firstError === undefined) {
            firstError = error;
            for (const ctx of activeContexts) {
              if (ctx !== context) void ctx.close().catch(() => undefined);
            }
          }
          return;
        } finally {
          expectedTeardown = true;
          await closeContextOnce();
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => scanWorker()));
    if (firstError !== undefined) {
      throw firstError;
    }

    return {
      schemaVersion: SCHEMA_VERSION,
      disclaimer: AUTOMATED_ONLY_DISCLAIMER,
      runtime: {
        nodeVersion: process.version,
        playwrightVersion: deps.playwrightVersion ?? readPackageVersion('playwright'),
        chromiumVersion: activeBrowser.version(),
        axeCoreVersion: detectedAxeVersion,
      },
      ...(config.axe ? { scanScope: config.axe } : {}),
      pages,
    };
  } finally {
    let closeError: unknown;
    if (browser) {
      try {
        await browser.close();
      } catch (err) {
        closeError = err;
      }
    }
    if (staticServer) {
      const serverToClose = staticServer;
      serverToClose.closeAllConnections?.();
      await new Promise<void>((resolveClose) => serverToClose.close(() => resolveClose()));
    }
    if (closeError !== undefined) {
      throw closeError;
    }
  }
}
