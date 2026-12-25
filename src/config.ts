import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { dirname, resolve, sep } from 'node:path';

export type ImpactLevel = 'critical' | 'serious' | 'moderate' | 'minor';
export type ColorScheme = 'light' | 'dark';

export interface ViewportSize {
  width: number;
  height: number;
}

export interface PageTarget {
  id: string;
  path: string;
  label?: string;
  waitForSelector?: string;
  viewport?: ViewportSize;
  colorScheme?: ColorScheme;
}

export interface A11yLensConfig {
  configVersion: 1;
  origin?: string;
  dir?: string;
  pages: PageTarget[];
  maxPages: number;
  concurrency: number;
  navigationTimeoutMs: number;
  scanTimeoutMs: number;
  baselinePath: string;
  reportJsonPath: string;
  reportHtmlPath: string;
  reportSarifPath?: string;
  failOnImpact: ImpactLevel[];
  viewport?: ViewportSize;
  colorScheme?: ColorScheme;
  screenshots?: boolean;
  axe?: {
    tags?: string[];
    include?: string[];
    exclude?: string[];
    disableRules?: string[];
  };
}

const VALID_IMPACTS = new Set<ImpactLevel>(['critical', 'serious', 'moderate', 'minor']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const MAX_ALLOWED_PAGES = 100;
const MAX_CONCURRENCY = 16;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function validateLoopbackOrigin(rawOrigin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new ConfigError(`Invalid origin URL: "${rawOrigin}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`Origin must use http: or https:, got "${parsed.protocol}".`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new ConfigError(
      `Only local loopback origins (localhost, 127.0.0.1, ::1) are allowed in v1. Got "${parsed.hostname}".`
    );
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new ConfigError(`Origin must not include a path, query, or hash: "${rawOrigin}".`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ConfigError('Origin must not include credentials.');
  }
  return parsed.origin;
}

export function validatePagePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) {
    throw new ConfigError(`Page path must start with "/": got "${String(rawPath)}".`);
  }
  if (rawPath.startsWith('//') || rawPath.includes('\\') || /[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new ConfigError(`Invalid page path: "${rawPath}".`);
  }
  const pathname = rawPath.split(/[?#]/)[0] ?? '/';
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch {
    throw new ConfigError(`Invalid percent-encoding in page path: "${rawPath}".`);
  }
  if (
    decodedPathname.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(decodedPathname) ||
    pathname.split('/').some((seg) => seg === '..') ||
    decodedPathname.split('/').some((seg) => seg === '..')
  ) {
    throw new ConfigError(`Page path must not contain parent-directory traversal (".."): "${rawPath}".`);
  }
  return rawPath;
}

function isWithinCanonicalBase(candidate: string, base: string): boolean {
  return candidate === base || candidate.startsWith(`${base}${sep}`);
}

const DARWIN_SYSTEM_ROOT_SYMLINKS = new Set(['/tmp', '/var', '/etc']);

export function assertNoSymlinkAncestors(targetPath: string): void {
  const resolvedTarget = resolve(targetPath);
  try {
    if (lstatSync(resolvedTarget).isSymbolicLink()) {
      throw new ConfigError(`Output path "${resolvedTarget}" cannot be a symbolic link.`);
    }
  } catch (e) {
    if (e instanceof ConfigError) throw e;
  }

  let cur = dirname(resolvedTarget);
  while (true) {
    const isDarwinSysLink = process.platform === 'darwin' && DARWIN_SYSTEM_ROOT_SYMLINKS.has(cur);
    if (!isDarwinSysLink) {
      try {
        if (lstatSync(cur).isSymbolicLink()) {
          throw new ConfigError(`Output ancestor directory "${cur}" cannot be a symbolic link.`);
        }
      } catch (e) {
        if (e instanceof ConfigError) throw e;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const resolvedTarget = resolve(filePath);
  const parentDir = dirname(resolvedTarget);
  assertNoSymlinkAncestors(resolvedTarget);
  await mkdir(parentDir, { recursive: true });
  assertNoSymlinkAncestors(resolvedTarget);
  const nonce = randomBytes(8).toString('hex');
  const tmpPath = `${resolvedTarget}.${process.pid}.${Date.now()}.${nonce}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    assertNoSymlinkAncestors(resolvedTarget);
    await rename(tmpPath, resolvedTarget);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export function resolveContainedOutputPath(raw: unknown, field: string, baseDir: string, allowDirectory = false): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ConfigError(`"${field}" must be a non-empty path string.`);
  }
  if (raw.includes('\0')) {
    throw new ConfigError(`"${field}" contains invalid null bytes.`);
  }
  const normalizedBase = resolve(baseDir);
  const canonicalBase = existsSync(normalizedBase) ? realpathSync(normalizedBase) : normalizedBase;
  const resolvedTarget = resolve(normalizedBase, raw.trim());
  if (!isWithinCanonicalBase(resolvedTarget, normalizedBase)) {
    throw new ConfigError(`"${field}" must stay inside the project directory ("${normalizedBase}").`);
  }

  // Use lstatSync (not existsSync) so dangling/broken symlinks are also detected and rejected.
  let targetLstat: ReturnType<typeof lstatSync> | null = null;
  try {
    targetLstat = lstatSync(resolvedTarget);
  } catch {
    targetLstat = null;
  }

  if (targetLstat) {
    if (targetLstat.isSymbolicLink()) {
      throw new ConfigError(`"${field}" cannot point to a symbolic link.`);
    }
    if (!allowDirectory && targetLstat.isDirectory()) {
      throw new ConfigError(`"${field}" cannot point to an existing directory.`);
    }
    const canonicalTarget = realpathSync(resolvedTarget);
    if (!isWithinCanonicalBase(canonicalTarget, canonicalBase)) {
      throw new ConfigError(`"${field}" resolves outside the project directory via symlink.`);
    }
  }

  // Check every existing ancestor up to normalizedBase for symlinks (including dangling symlinks).
  let ancestor = dirname(resolvedTarget);
  while (isWithinCanonicalBase(ancestor, normalizedBase)) {
    let ancLstat: ReturnType<typeof lstatSync> | null = null;
    try {
      ancLstat = lstatSync(ancestor);
    } catch {
      ancLstat = null;
    }
    if (ancLstat) {
      if (ancLstat.isSymbolicLink()) {
        throw new ConfigError(`"${field}" parent directory cannot be a symbolic link.`);
      }
      const canonicalAnc = realpathSync(ancestor);
      if (!isWithinCanonicalBase(canonicalAnc, canonicalBase)) {
        throw new ConfigError(`"${field}" parent directory resolves outside the project directory via symlink.`);
      }
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }

  return resolvedTarget;
}



export function validateOutputPathCollisions(outputEntries: ReadonlyArray<readonly [string, string]>): void {
  for (let i = 0; i < outputEntries.length; i += 1) {
    for (let j = i + 1; j < outputEntries.length; j += 1) {
      const [nameA, pathA] = outputEntries[i]!;
      const [nameB, pathB] = outputEntries[j]!;
      if (pathA === pathB || pathA.startsWith(`${pathB}${sep}`) || pathB.startsWith(`${pathA}${sep}`)) {
        throw new ConfigError(`Output path collision between "${nameA}" and "${nameB}": "${pathA}" overlaps "${pathB}".`);
      }
    }
  }
}

export function validateConfigOutputPaths(config: A11yLensConfig, configPath: string): void {
  const entries: Array<[string, string]> = [
    ['configPath', resolve(configPath)],
    ['baselinePath', config.baselinePath],
    ['reportJsonPath', config.reportJsonPath],
    ['reportHtmlPath', config.reportHtmlPath],
  ];
  if (config.reportSarifPath) entries.push(['reportSarifPath', config.reportSarifPath]);
  if (config.screenshots) entries.push(['screenshots', resolve(dirname(config.reportHtmlPath), 'screenshots')]);
  validateOutputPathCollisions(entries);
  // The manifest may be read through a symlink or another existing path alias.
  validateOutputPathCollisions(entries.map(([name, path]) => [name, existsSync(path) ? realpathSync(path) : path]));
}

export function parseViewportString(raw: string): ViewportSize {
  const m = raw.trim().match(/^(\d+)x(\d+)$/i);
  if (!m) throw new ConfigError(`Invalid viewport "${raw}": expected WIDTHxHEIGHT (e.g. 1280x800).`);
  const parsed = parseViewportObject({ width: Number(m[1]), height: Number(m[2]) }, 'viewport');
  if (!parsed) throw new ConfigError(`Invalid viewport "${raw}": expected WIDTHxHEIGHT (e.g. 1280x800).`);
  return parsed;
}

function parseViewportObject(raw: unknown, field: string): ViewportSize | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string') return parseViewportString(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError(`"${field}" must be an object { width, height } or "WIDTHxHEIGHT".`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.width !== 'number' || !Number.isInteger(obj.width) || obj.width < 320 || obj.width > 3840) {
    throw new ConfigError(`"${field}.width" must be an integer between 320 and 3840.`);
  }
  if (typeof obj.height !== 'number' || !Number.isInteger(obj.height) || obj.height < 240 || obj.height > 2160) {
    throw new ConfigError(`"${field}.height" must be an integer between 240 and 2160.`);
  }
  return { width: obj.width, height: obj.height };
}

function parseColorScheme(raw: unknown, field: string): ColorScheme | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'light' || raw === 'dark') return raw;
  throw new ConfigError(`"${field}" must be "light" or "dark".`);
}

function parseStringList(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string' || v.trim() === '')) {
    throw new ConfigError(`"${field}" must be an array of non-empty strings.`);
  }
  return raw.map((v) => v.trim());
}

function parseAxeOptions(raw: unknown): A11yLensConfig['axe'] | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('"axe" must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  const tags = parseStringList(obj.tags, 'axe.tags');
  const include = parseStringList(obj.include, 'axe.include');
  const exclude = parseStringList(obj.exclude, 'axe.exclude');
  const disableRules = parseStringList(obj.disableRules, 'axe.disableRules');
  if (!tags && !include && !exclude && !disableRules) return undefined;
  return {
    ...(tags ? { tags } : {}),
    ...(include ? { include } : {}),
    ...(exclude ? { exclude } : {}),
    ...(disableRules ? { disableRules } : {}),
  };
}

export function parseConfig(raw: unknown, baseDir: string): A11yLensConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('Configuration must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;

  if (obj.configVersion !== 1) {
    throw new ConfigError(`Unsupported configVersion: expected 1, got ${String(obj.configVersion)}.`);
  }

  if (obj.origin !== undefined && typeof obj.origin !== 'string') {
    throw new ConfigError('"origin" must be a loopback URL string.');
  }
  if (obj.dir !== undefined && typeof obj.dir !== 'string') {
    throw new ConfigError('"dir" must be a local directory path string.');
  }
  const hasOrigin = typeof obj.origin === 'string' && obj.origin.trim() !== '';
  const hasDir = typeof obj.dir === 'string' && obj.dir.trim() !== '';
  if (hasOrigin === hasDir) {
    throw new ConfigError('Specify exactly one of "origin" (local server) or "dir" (static folder).');
  }

  const origin = hasOrigin ? validateLoopbackOrigin(String(obj.origin).trim()) : undefined;
  let dir: string | undefined;
  if (hasDir) {
    const rawDir = String(obj.dir).trim();
    if (rawDir.includes('\0')) {
      throw new ConfigError('"dir" contains invalid null bytes.');
    }
    dir = resolve(baseDir, rawDir);
    if (dir === dirname(dir)) {
      throw new ConfigError('"dir" cannot be the filesystem root directory.');
    }
  }

  if (obj.maxPages !== undefined && typeof obj.maxPages !== 'number') {
    throw new ConfigError(`"maxPages" must be an integer between 1 and ${MAX_ALLOWED_PAGES}.`);
  }
  const maxPages = obj.maxPages === undefined ? 25 : obj.maxPages;
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_ALLOWED_PAGES) {
    throw new ConfigError(`"maxPages" must be an integer between 1 and ${MAX_ALLOWED_PAGES}.`);
  }

  if (!Array.isArray(obj.pages) || obj.pages.length === 0) {
    throw new ConfigError('"pages" must be a non-empty array of page targets.');
  }
  if (obj.pages.length > maxPages) {
    throw new ConfigError(`"pages" count (${obj.pages.length}) exceeds maxPages (${maxPages}).`);
  }

  const seenIds = new Set<string>();
  const pages: PageTarget[] = obj.pages.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new ConfigError(`pages[${idx}] must be an object.`);
    }
    const item = entry as Record<string, unknown>;
    if (typeof item.path !== 'string') {
      throw new ConfigError(`pages[${idx}].path must be a string.`);
    }
    const path = validatePagePath(item.path);
    if (item.id !== undefined && (typeof item.id !== 'string' || item.id.trim() === '')) {
      throw new ConfigError(`pages[${idx}].id must be a non-empty string.`);
    }
    const id = typeof item.id === 'string' ? item.id.trim() : path;
    if (seenIds.has(id)) {
      throw new ConfigError(`Duplicate page id "${id}" in config.`);
    }
    seenIds.add(id);
    if (item.label !== undefined && (typeof item.label !== 'string' || item.label.trim() === '')) {
      throw new ConfigError(`pages[${idx}].label must be a non-empty string.`);
    }
    const label = typeof item.label === 'string' ? item.label.trim() : undefined;
    let waitForSelector: string | undefined;
    if (item.waitForSelector !== undefined) {
      if (typeof item.waitForSelector !== 'string' || item.waitForSelector.trim() === '') {
        throw new ConfigError(`pages[${idx}].waitForSelector must be a non-empty CSS selector string.`);
      }
      waitForSelector = item.waitForSelector.trim();
    }
    const pageViewport = parseViewportObject(item.viewport, `pages[${idx}].viewport`);
    const pageColorScheme = parseColorScheme(item.colorScheme, `pages[${idx}].colorScheme`);
    return {
      id,
      path,
      ...(label ? { label } : {}),
      ...(waitForSelector ? { waitForSelector } : {}),
      ...(pageViewport ? { viewport: pageViewport } : {}),
      ...(pageColorScheme ? { colorScheme: pageColorScheme } : {}),
    };
  });

  const defaultConcurrency = Math.min(4, Math.max(1, availableParallelism()));
  if (obj.concurrency !== undefined && typeof obj.concurrency !== 'number') {
    throw new ConfigError(`"concurrency" must be an integer between 1 and ${MAX_CONCURRENCY}.`);
  }
  const concurrency = obj.concurrency === undefined ? defaultConcurrency : obj.concurrency;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new ConfigError(`"concurrency" must be an integer between 1 and ${MAX_CONCURRENCY}.`);
  }

  if (obj.navigationTimeoutMs !== undefined && typeof obj.navigationTimeoutMs !== 'number') {
    throw new ConfigError('"navigationTimeoutMs" must be an integer between 500 and 120000.');
  }
  if (obj.scanTimeoutMs !== undefined && typeof obj.scanTimeoutMs !== 'number') {
    throw new ConfigError('"scanTimeoutMs" must be an integer between 500 and 120000.');
  }
  const navigationTimeoutMs = obj.navigationTimeoutMs === undefined ? 10_000 : obj.navigationTimeoutMs;
  const scanTimeoutMs = obj.scanTimeoutMs === undefined ? 15_000 : obj.scanTimeoutMs;
  if (!Number.isInteger(navigationTimeoutMs) || navigationTimeoutMs < 500 || navigationTimeoutMs > 120_000) {
    throw new ConfigError('"navigationTimeoutMs" must be an integer between 500 and 120000.');
  }
  if (!Number.isInteger(scanTimeoutMs) || scanTimeoutMs < 500 || scanTimeoutMs > 120_000) {
    throw new ConfigError('"scanTimeoutMs" must be an integer between 500 and 120000.');
  }

  const failOnRaw = obj.failOnImpact === undefined ? ['critical', 'serious'] : obj.failOnImpact;
  if (!Array.isArray(failOnRaw)) {
    throw new ConfigError('"failOnImpact" must be an array of impact levels.');
  }
  const failOnImpact: ImpactLevel[] = [];
  for (const level of failOnRaw) {
    if (typeof level !== 'string' || !VALID_IMPACTS.has(level as ImpactLevel)) {
      throw new ConfigError(`Invalid impact level in "failOnImpact": "${String(level)}".`);
    }
    failOnImpact.push(level as ImpactLevel);
  }

  const baselinePath = resolveContainedOutputPath(
    obj.baselinePath === undefined ? '.a11ylens-baseline.json' : obj.baselinePath,
    'baselinePath',
    baseDir
  );
  const reportJsonPath = resolveContainedOutputPath(
    obj.reportJsonPath === undefined ? 'a11ylens-report/report.json' : obj.reportJsonPath,
    'reportJsonPath',
    baseDir
  );
  const reportHtmlPath = resolveContainedOutputPath(
    obj.reportHtmlPath === undefined ? 'a11ylens-report/report.html' : obj.reportHtmlPath,
    'reportHtmlPath',
    baseDir
  );
  const reportSarifPath =
    obj.reportSarifPath !== undefined
      ? resolveContainedOutputPath(obj.reportSarifPath, 'reportSarifPath', baseDir)
      : undefined;

  const outputEntries: Array<[string, string]> = [
    ['baselinePath', baselinePath],
    ['reportJsonPath', reportJsonPath],
    ['reportHtmlPath', reportHtmlPath],
    ...(reportSarifPath ? ([['reportSarifPath', reportSarifPath]] as Array<[string, string]>) : []),
  ];
  if (obj.screenshots !== undefined && typeof obj.screenshots !== 'boolean') {
    throw new ConfigError('"screenshots" must be a boolean.');
  }
  if (obj.screenshots === true) {
    const screenshotsDir = resolveContainedOutputPath(
      resolve(dirname(reportHtmlPath), 'screenshots'),
      'screenshots',
      baseDir,
      true
    );
    outputEntries.push(['screenshots', screenshotsDir]);
  }
  validateOutputPathCollisions(outputEntries);

  const viewport = parseViewportObject(obj.viewport, 'viewport');
  const colorScheme = parseColorScheme(obj.colorScheme, 'colorScheme');
  const axe = parseAxeOptions(obj.axe);

  return {
    configVersion: 1,
    origin,
    dir,
    pages,
    maxPages,
    concurrency,
    navigationTimeoutMs,
    scanTimeoutMs,
    baselinePath,
    reportJsonPath,
    reportHtmlPath,
    ...(reportSarifPath ? { reportSarifPath } : {}),
    failOnImpact,
    ...(viewport ? { viewport } : {}),
    ...(colorScheme ? { colorScheme } : {}),
    ...(obj.screenshots === true ? { screenshots: true } : {}),
    ...(axe ? { axe } : {}),
  };
}

export async function loadConfigFile(configPath: string): Promise<A11yLensConfig> {
  const fullPath = resolve(configPath);
  let text: string;
  try {
    text = await readFile(fullPath, 'utf8');
  } catch (error) {
    throw new ConfigError(
      `Could not read config file "${fullPath}": ${error instanceof Error ? error.message : String(error)}`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(
      `Invalid JSON in "${fullPath}": ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const config = parseConfig(parsed, dirname(fullPath));
  validateConfigOutputPaths(config, fullPath);
  return config;
}
