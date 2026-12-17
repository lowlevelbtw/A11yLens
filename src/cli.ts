#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { constants as fsConstants, existsSync, lstatSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import { open as fsOpen, readdir } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  compareAgainstBaseline,
  createBaselineFromReport,
  readBaselineFile,
  writeBaselineFile,
  type BaselineComparison,
} from './baseline.js';
import { ConfigError, loadConfigFile, parseConfig, parseViewportString, resolveContainedOutputPath, validateOutputPathCollisions, writeFileAtomic, type A11yLensConfig, type ColorScheme } from './config.js';
import { evaluateGateStatus, serializeReport } from './normalize.js';
import { APP_VERSION } from './version.js';
import { writeHtmlReport } from './report.js';
import { writeSarifReport } from './sarif.js';
import { ScanError, runScan } from './scan.js';

const DEFAULT_CONFIG_FILE = '.a11ylens.json';

const useAnsi = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string, text: string): string => (useAnsi ? `\x1b[${code}m${text}\x1b[0m` : text);


export interface ParsedCliArgs {
  command: string;
  configPath: string;
  dir?: string;
  origin?: string;
  sarifPath?: string;
  viewport?: string;
  colorScheme?: ColorScheme;
  screenshots?: boolean;
  watch?: boolean;
  force?: boolean;
  jsonStdout?: boolean;
  help: boolean;
  version: boolean;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const args = argv.slice(2);
  let command = 'scan';
  let commandSet = false;
  let configPath = DEFAULT_CONFIG_FILE;
  let configExplicit = false;
  let dir: string | undefined;
  let origin: string | undefined;
  let sarifPath: string | undefined;
  let viewport: string | undefined;
  let colorScheme: ColorScheme | undefined;
  let screenshots = false;
  let watchMode = false;
  let force = false;
  let jsonStdout = false;
  let help = false;
  let version = false;

  const KNOWN_SHORT_FLAGS = new Set(['-h', '-v', '-c']);
  const takeValue = (flag: string, i: number): [string, number] => {
    const next = args[i + 1];
    if (!next || next.startsWith('--') || KNOWN_SHORT_FLAGS.has(next)) {
      throw new ConfigError(`Flag "${flag}" requires a value.`);
    }
    return [next, i + 1];
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '-v' || arg === '--version') {
      version = true;
    } else if (arg === '--json') {
      jsonStdout = true;
    } else if (arg === '--screenshots') {
      screenshots = true;
    } else if (arg === '--watch') {
      watchMode = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--viewport') {
      [viewport, i] = takeValue(arg, i);
    } else if (arg.startsWith('--viewport=')) {
      viewport = arg.slice('--viewport='.length).trim();
      if (!viewport) throw new ConfigError('Flag "--viewport=" requires a non-empty WIDTHxHEIGHT value.');
    } else if (arg === '--color-scheme') {
      let rawScheme: string;
      [rawScheme, i] = takeValue(arg, i);
      if (rawScheme !== 'light' && rawScheme !== 'dark') {
        throw new ConfigError(`Invalid --color-scheme "${rawScheme}": expected "light" or "dark".`);
      }
      colorScheme = rawScheme;
    } else if (arg.startsWith('--color-scheme=')) {
      const rawScheme = arg.slice('--color-scheme='.length).trim();
      if (rawScheme !== 'light' && rawScheme !== 'dark') {
        throw new ConfigError(`Invalid --color-scheme "${rawScheme}": expected "light" or "dark".`);
      }
      colorScheme = rawScheme;
    } else if (arg === '-c' || arg === '--config') {
      [configPath, i] = takeValue(arg, i);
      configExplicit = true;
    } else if (arg.startsWith('--config=')) {
      const val = arg.slice('--config='.length).trim();
      if (!val) throw new ConfigError('Flag "--config=" requires a non-empty file path.');
      configPath = val;
      configExplicit = true;
    } else if (arg === '--dir') {
      [dir, i] = takeValue(arg, i);
    } else if (arg.startsWith('--dir=')) {
      dir = arg.slice('--dir='.length).trim();
      if (!dir) throw new ConfigError('Flag "--dir=" requires a non-empty directory path.');
    } else if (arg === '--origin') {
      [origin, i] = takeValue(arg, i);
    } else if (arg.startsWith('--origin=')) {
      origin = arg.slice('--origin='.length).trim();
      if (!origin) throw new ConfigError('Flag "--origin=" requires a non-empty loopback origin.');
    } else if (arg === '--sarif') {
      [sarifPath, i] = takeValue(arg, i);
    } else if (arg.startsWith('--sarif=')) {
      sarifPath = arg.slice('--sarif='.length).trim();
      if (!sarifPath) throw new ConfigError('Flag "--sarif=" requires a non-empty file path.');
    } else if (arg.startsWith('-')) {
      throw new ConfigError(`Unknown CLI flag: "${arg}". Run "a11ylens --help" for usage.`);
    } else if (!commandSet) {
      command = arg;
      commandSet = true;
    } else {
      throw new ConfigError(`Unexpected extra argument: "${arg}".`);
    }
  }
  if (dir && origin) {
    throw new ConfigError('Flags "--dir" and "--origin" are mutually exclusive.');
  }
  if (configExplicit && (dir || origin)) {
    throw new ConfigError('Flag "--config" cannot be combined with "--dir" or "--origin".');
  }
  return {
    command,
    configPath,
    ...(dir ? { dir } : {}),
    ...(origin ? { origin } : {}),
    ...(sarifPath ? { sarifPath } : {}),
    ...(viewport ? { viewport } : {}),
    ...(colorScheme ? { colorScheme } : {}),
    ...(screenshots ? { screenshots } : {}),
    ...(watchMode ? { watch: true } : {}),
    ...(force ? { force: true } : {}),
    ...(jsonStdout ? { jsonStdout } : {}),
    help,
    version,
  };
}

export interface WatchIgnoreOptions {
  ignoredFiles?: readonly string[];
  ignoredDirs?: readonly string[];
  onError?: (error: Error) => void;
}

export function collectWatchIgnorePaths(config: A11yLensConfig): { ignoredFiles: string[]; ignoredDirs: string[] } {
  const ignoredFiles = [
    resolve(config.baselinePath),
    resolve(config.reportJsonPath),
    resolve(config.reportHtmlPath),
    ...(config.reportSarifPath ? [resolve(config.reportSarifPath)] : []),
  ];
  const ignoredDirs = new Set<string>([resolve(dirname(config.reportHtmlPath), 'screenshots')]);
  if (config.dir) {
    const canonicalRoot = resolve(config.dir);
    for (const outFile of [config.reportJsonPath, config.reportHtmlPath, config.reportSarifPath]) {
      if (!outFile) continue;
      const parentDir = resolve(dirname(outFile));
      if (
        parentDir !== canonicalRoot &&
        parentDir.startsWith(`${canonicalRoot}${sep}`) &&
        basename(parentDir) === 'a11ylens-report'
      ) {
        ignoredDirs.add(parentDir);
      }
    }
  }
  return { ignoredFiles, ignoredDirs: [...ignoredDirs] };
}

export async function discoverHtmlPages(
  rootDir: string,
  limit = 25,
  ignore?: Pick<WatchIgnoreOptions, 'ignoredFiles' | 'ignoredDirs'>
): Promise<Array<{ id: string; path: string }>> {
  const ignoredFiles = new Set((ignore?.ignoredFiles ?? []).map((p) => resolve(p)));
  const ignoredDirs = (ignore?.ignoredDirs ?? []).map((d) => resolve(d));
  const isIgnoredDir = (dirPath: string): boolean =>
    ignoredDirs.some((d) => dirPath === d || dirPath.startsWith(`${d}${sep}`));

  const relPaths: string[] = [];
  const walk = async (current: string, relPrefix: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const full = resolve(current, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (isIgnoredDir(full)) continue;
        await walk(full, rel);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) {
        if (ignoredFiles.has(full)) continue;
        relPaths.push(rel);
      }
    }
  };
  await walk(resolve(rootDir), '');
  if (relPaths.length > limit) {
    throw new ConfigError(
      `Directory "${rootDir}" contains ${relPaths.length} .html files, exceeding the --dir discovery limit (${limit}). Use an explicit .a11ylens.json manifest.`
    );
  }
  const usedIds = new Set<string>();
  return relPaths.map((rel) => {
    const baseId = rel.replace(/\.html$/i, '').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'index';
    let id = baseId;
    if (usedIds.has(id)) {
      const suffix = createHash('sha256').update(rel).digest('hex').slice(0, 6);
      const candidate = `${baseId}-${suffix}`;
      id = candidate;
      for (let counter = 2; usedIds.has(id); counter += 1) {
        id = `${candidate}-${counter}`;
      }
    }
    usedIds.add(id);
    const encodedRel = rel.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    return { id, path: `/${encodedRel}` };
  });
}

export async function watchDirectoryRecursive(
  rootDir: string,
  onChange: () => void,
  maxDirs = 200,
  options?: WatchIgnoreOptions
): Promise<() => void> {
  const canonicalRoot = resolve(rootDir);
  const ignoredFiles = new Set((options?.ignoredFiles ?? []).map((p) => resolve(p)));
  const ignoredDirs = (options?.ignoredDirs ?? []).map((d) => resolve(d));
  const isIgnoredDir = (dirPath: string): boolean =>
    ignoredDirs.some((d) => dirPath === d || dirPath.startsWith(`${d}${sep}`));
  const isIgnoredPath = (targetPath: string): boolean => {
    if (isIgnoredDir(targetPath) || ignoredFiles.has(targetPath)) return true;
    if (targetPath.endsWith('.tmp')) {
      for (const file of ignoredFiles) {
        if (targetPath.startsWith(`${file}.`)) return true;
      }
    }
    return false;
  };

  const watchers = new Map<string, FSWatcher>();
  let closed = false;

  const closeAll = (): void => {
    closed = true;
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };

  const syncDirs = async (): Promise<void> => {
    if (closed) return;
    const discovered = new Set<string>();
    const walk = async (dir: string): Promise<void> => {
      if (closed) return;
      if (discovered.size >= maxDirs) {
        throw new ConfigError(
          `Directory "${rootDir}" exceeds the --watch directory limit (${maxDirs}). Watch a narrower directory or use an explicit manifest.`
        );
      }
      discovered.add(dir);
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (closed) break;
        if (!entry.isSymbolicLink() && !entry.name.startsWith('.') && entry.isDirectory()) {
          const childDir = resolve(dir, entry.name);
          if (isIgnoredDir(childDir)) continue;
          await walk(childDir);
        }
      }
    };
    await walk(canonicalRoot);

    for (const [dir, watcher] of watchers) {
      if (!discovered.has(dir)) {
        watcher.close();
        watchers.delete(dir);
      }
    }
    for (const dir of discovered) {
      if (closed || watchers.has(dir)) continue;
      try {
        const w = watch(dir, { recursive: false }, (_eventType, filename) => {
          if (closed) return;
          if (filename) {
            const changedPath = resolve(dir, String(filename));
            if (isIgnoredPath(changedPath)) return;
          }
          void syncDirs()
            .then(() => {
              if (!closed) onChange();
            })
            .catch((err) => {
              const errorObj = err instanceof Error ? err : new Error(String(err));
              closeAll();
              if (options?.onError) {
                options.onError(errorObj);
              } else {
                console.error(`[WATCH_LIMIT] ${errorObj.message}`);
              }
            });
        });
        w.on('error', () => {
          w.close();
          watchers.delete(dir);
        });
        watchers.set(dir, w);
      } catch {
        // Directory may have been removed before watcher attached.
      }
    }
  };

  await syncDirs();
  return closeAll;
}

export function determineBaselineExitCode(
  diff: BaselineComparison,
  missingWithViolations = diff.missingBaselinePages.filter((p) => p.baselineViolationCount > 0).length
): number {
  if (diff.summary.failCount > 0 || missingWithViolations > 0) {
    return 1;
  }
  return 0;
}

export function formatUsage(): string {
  return `A11yLens — local-first accessibility regression CLI

Usage:
  a11ylens init [--config .a11ylens.json]      Create a starter config file
  a11ylens scan [options]                      Scan local pages and write JSON + HTML reports
  a11ylens baseline [options] [--force]        Scan and explicitly write/update the baseline file
  a11ylens --version                           Print version

Options:
  -c, --config <path>            Path to config file (default: .a11ylens.json)
  --dir <path>                   Scan all .html files in a local static directory
  --origin <url>                 Scan a running loopback server (e.g. http://127.0.0.1:3000)
  --sarif <path>                 Write SARIF 2.1.0 report to <path>
  --viewport <WxH>               Override viewport size (e.g. 1280x720)
  --color-scheme <light|dark>    Emulate prefers-color-scheme
  --screenshots                  Capture full-page PNG screenshots for pages with violations
  --watch                        Watch static --dir and re-scan on changes (scan only)
  --force                        Overwrite an existing baseline file (baseline only)
  --json                         Print deterministic JSON report to stdout
  -v, --version                  Print version
  -h, --help                     Show this help message

Exit codes:
  0  No threshold regressions detected
  1  Accessibility violations or baseline regressions met failOnImpact threshold
  2  Configuration, browser, scan, or output error`;
}

function printUsage(): void {
  console.log(formatUsage());
}

export function sanitizeMarkdownTableCell(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/`/g, "'")
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

export async function runInit(configPath: string, baseDir = process.cwd()): Promise<number> {
  const fullPath = resolveContainedOutputPath(configPath, 'config', baseDir);
  let alreadyExists = false;
  try {
    lstatSync(fullPath);
    alreadyExists = true;
  } catch {
    alreadyExists = false;
  }
  if (alreadyExists) {
    console.error(`Config file already exists at "${fullPath}". Refusing to overwrite.`);
    return 2;
  }
  const starter = {
    configVersion: 1,
    dir: './dist',
    pages: [{ id: 'home', path: '/index.html', label: 'Home' }],
    maxPages: 25,
    concurrency: 4,
    navigationTimeoutMs: 10000,
    scanTimeoutMs: 15000,
    baselinePath: '.a11ylens-baseline.json',
    reportJsonPath: 'a11ylens-report/report.json',
    reportHtmlPath: 'a11ylens-report/report.html',
    failOnImpact: ['critical', 'serious'],
  };
  await writeFileAtomic(fullPath, `${JSON.stringify(starter, null, 2)}\n`);
  console.log(`Created starter config at ${fullPath}`);
  return 0;
}

async function main(): Promise<number> {
  const parsedArgs = parseCliArgs(process.argv);
  const { command, configPath, help, version } = parsedArgs;
  if (version) {
    console.log(`a11ylens ${APP_VERSION}`);
    return 0;
  }
  if (help || !['init', 'scan', 'baseline'].includes(command)) {
    printUsage();
    return help ? 0 : 2;
  }

  if (command === 'init') {
    return await runInit(configPath);
  }

  let config: A11yLensConfig;
  if (parsedArgs.dir || parsedArgs.origin) {
    const defaultIgnore = {
      ignoredFiles: [resolve(process.cwd(), 'a11ylens-report/report.html')],
      ignoredDirs: [resolve(process.cwd(), 'a11ylens-report')],
    };
    const pages = parsedArgs.dir
      ? await discoverHtmlPages(parsedArgs.dir, 25, defaultIgnore)
      : [{ id: 'home', path: '/' }];
    if (pages.length === 0) {
      throw new ConfigError(`No .html files found inside "${parsedArgs.dir}".`);
    }
    config = parseConfig(
      {
        configVersion: 1,
        ...(parsedArgs.dir ? { dir: parsedArgs.dir } : { origin: parsedArgs.origin }),
        pages,
        ...(parsedArgs.sarifPath ? { reportSarifPath: parsedArgs.sarifPath } : {}),
        ...(parsedArgs.viewport ? { viewport: parseViewportString(parsedArgs.viewport) } : {}),
        ...(parsedArgs.colorScheme ? { colorScheme: parsedArgs.colorScheme } : {}),
        ...(parsedArgs.screenshots ? { screenshots: true } : {}),
      },
      process.cwd()
    );
  } else {
    config = await loadConfigFile(configPath);
    if (parsedArgs.viewport || parsedArgs.colorScheme || parsedArgs.screenshots) {
      config = parseConfig(
        {
          ...config,
          ...(parsedArgs.viewport ? { viewport: parseViewportString(parsedArgs.viewport) } : {}),
          ...(parsedArgs.colorScheme ? { colorScheme: parsedArgs.colorScheme } : {}),
          ...(parsedArgs.screenshots ? { screenshots: true } : {}),
        },
        dirname(resolve(configPath))
      );
    }
    if (parsedArgs.sarifPath) {
      const cliSarifPath = resolveContainedOutputPath(parsedArgs.sarifPath, 'reportSarifPath', process.cwd());
      const allOutputs: Array<[string, string]> = [
        ['baselinePath', config.baselinePath],
        ['reportJsonPath', config.reportJsonPath],
        ['reportHtmlPath', config.reportHtmlPath],
        ['reportSarifPath', cliSarifPath],
        ...(config.screenshots === true
          ? ([['screenshots', resolve(dirname(config.reportHtmlPath), 'screenshots')]] as Array<[string, string]>)
          : []),
      ];
      validateOutputPathCollisions(allOutputs);
      config = { ...config, reportSarifPath: cliSarifPath };
    }
  }

  if (parsedArgs.watch) {
    if (command !== 'scan' || !config.dir) {
      throw new ConfigError('Flag "--watch" is only supported with "scan" and a local static "dir".');
    }
    const watchIgnore = collectWatchIgnorePaths(config);
    let running = false;
    let pending = false;
    let stopped = false;
    let watchExitCode = 0;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    const trigger = async (): Promise<void> => {
      if (stopped) return;
      if (running) {
        pending = true;
        return;
      }
      running = true;
      try {
        const started = performance.now();
        let activeConfig = config;
        if (parsedArgs.dir && config.dir) {
          const freshPages = await discoverHtmlPages(config.dir, config.maxPages, watchIgnore);
          if (freshPages.length === 0) {
            throw new ConfigError(`No .html files found inside "${config.dir}".`);
          }
          activeConfig = { ...config, pages: freshPages };
        }
        const rpt = await runScan(activeConfig);
        if (stopped) return;
        let diff: BaselineComparison | undefined;
        if (existsSync(activeConfig.baselinePath)) {
          const baseline = await readBaselineFile(activeConfig.baselinePath);
          diff = compareAgainstBaseline(baseline, rpt.pages, activeConfig.failOnImpact, activeConfig.axe);
        }
        const ms = Math.max(1, Math.round(performance.now() - started));
        const gate = evaluateGateStatus(rpt, activeConfig.failOnImpact, diff);
        await Promise.all([
          writeFileAtomic(activeConfig.reportJsonPath, serializeReport(rpt, diff)),
          writeHtmlReport(activeConfig.reportHtmlPath, rpt, diff, activeConfig.failOnImpact),
          ...(activeConfig.reportSarifPath ? [writeSarifReport(activeConfig.reportSarifPath, rpt)] : []),
        ]);
        const statusLabel =
          gate.status === 'BLOCKED'
            ? paint('1;31', `FAIL (${gate.reason})`)
            : gate.status === 'REVIEW'
              ? paint('1;33', `REVIEW (${gate.reason})`)
              : paint('1;32', `PASS (${gate.status})`);
        console.log(`${paint('1;36', 'A11Y//LENS WATCH')} ${paint('2', `[${ms}ms]`)} ${statusLabel}`);
      } catch (err) {
        console.error(`[WATCH_ERROR] ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        running = false;
        if (pending && !stopped) {
          pending = false;
          void trigger();
        }
      }
    };
    await trigger();
    console.log(paint('2', `Watching ${config.dir} (including nested directories)... (Ctrl+C to stop)`));
    let stopWatcherLoop: (() => void) | undefined;
    const closeWatchers = await watchDirectoryRecursive(
      config.dir,
      () => {
        if (stopped) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => { void trigger(); }, 250);
      },
      200,
      {
        ...watchIgnore,
        onError: (err) => {
          console.error(`[WATCH_LIMIT] ${err.message}`);
          watchExitCode = 2;
          stopWatcherLoop?.();
        },
      }
    );
    await new Promise<void>((resolveStop) => {
      const stop = (): void => {
        if (stopped) return;
        stopped = true;
        pending = false;
        if (debounceTimer) clearTimeout(debounceTimer);
        closeWatchers();
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        resolveStop();
      };
      stopWatcherLoop = stop;
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return watchExitCode;
  }
  if (command === 'baseline' && existsSync(config.baselinePath) && !parsedArgs.force) {
    throw new ConfigError(
      `Baseline already exists at "${config.baselinePath}". Re-run with "--force" to overwrite it explicitly.`
    );
  }
  const startedAt = performance.now();
  const report = await runScan(config);
  const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));

  if (command === 'baseline') {
    const baseline = createBaselineFromReport(report);
    await writeBaselineFile(config.baselinePath, baseline);
    console.log(`Wrote baseline (${report.pages.length} page(s)) to ${config.baselinePath}`);
    return 0;
  }

  let diff: BaselineComparison | undefined;
  if (existsSync(config.baselinePath)) {
    try {
      const baseline = await readBaselineFile(config.baselinePath);
      diff = compareAgainstBaseline(baseline, report.pages, config.failOnImpact, config.axe);
    } catch (error) {
      throw new ConfigError(
        `Failed to load baseline "${config.baselinePath}": ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  let jsonPayload: string;
  try {
    jsonPayload = serializeReport(report, diff);
  } catch (error) {
    throw new ScanError('SERIALIZATION_FAILED', 'Failed to serialize JSON report.', error);
  }

  try {
    await Promise.all([
      writeFileAtomic(config.reportJsonPath, jsonPayload),
      writeHtmlReport(config.reportHtmlPath, report, diff, config.failOnImpact),
      ...(config.reportSarifPath ? [writeSarifReport(config.reportSarifPath, report)] : []),
    ]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ScanError('OUTPUT_WRITE_FAILED', `Failed to write JSON/HTML/SARIF reports: ${detail}`, error);
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const summaryRows = report.pages
      .map(
        (p) =>
          `| \`${sanitizeMarkdownTableCell(p.path)}\` | ${p.violationNodeCount} | ${p.incompleteNodeCount} | ${
            p.agentReadiness ? `${p.agentReadiness.interactiveNamed}/${p.agentReadiness.interactiveTotal} named` : '—'
          } |`
      )
      .join('\n');
    const md = `### A11yLens v${APP_VERSION} (${report.pages.length} page(s) · ${elapsedMs}ms)\n\n| Route | Violations | Incomplete | Agent Controls |\n| --- | ---: | ---: | --- |\n${summaryRows}\n`;
    try {
      const summaryPath = resolve(process.env.GITHUB_STEP_SUMMARY);
      const st = lstatSync(summaryPath, { throwIfNoEntry: false });
      if (!st || (!st.isSymbolicLink() && st.isFile())) {
        const flags =
          fsConstants.O_WRONLY |
          fsConstants.O_APPEND |
          fsConstants.O_CREAT |
          (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
        const fh = await fsOpen(summaryPath, flags, 0o600);
        try {
          await fh.writeFile(md, 'utf8');
        } finally {
          await fh.close();
        }
      }
    } catch {
      // Non-fatal: ignore unwritable or symlinked GITHUB_STEP_SUMMARY paths.
    }
  }

  if (parsedArgs.jsonStdout) {
    process.stdout.write(jsonPayload);
  } else {
    console.log(
      `${paint('1;36', 'A11Y//LENS')} ${paint('2', `v${APP_VERSION}`)}  ` +
        `${paint('2', '[')}${paint('1', `${report.pages.length} page(s)`)} ${paint('2', `· ${config.concurrency}x · ${elapsedMs}ms · local-only]`)}`
    );
    if (report.pages.length <= 12) {
      for (const p of report.pages) {
        const mark = p.violationNodeCount === 0 ? paint('32', 'OK') : paint('31', `${p.violationNodeCount}v`);
        console.log(`  ${paint('2', '├─')} ${mark.padEnd(useAnsi ? 13 : 4)} ${p.path} ${paint('2', `(${p.passRuleCount} passed)`)}`);
      }
    }
    console.log(`  ${paint('2', '├─ JSON')}  ${config.reportJsonPath}`);
    if (config.reportSarifPath) console.log(`  ${paint('2', '├─ SARIF')} ${config.reportSarifPath}`);
    console.log(`  ${paint('2', '└─ HTML')}  ${config.reportHtmlPath}`);
  }

  const gate = evaluateGateStatus(report, config.failOnImpact, diff);
  const badge =
    gate.status === 'BLOCKED'
      ? paint('1;31', 'FAIL')
      : gate.status === 'REVIEW'
        ? paint('1;33', 'REVIEW')
        : paint('1;32', 'PASS');
  if (!parsedArgs.jsonStdout) {
    if (diff) {
      console.log(
        `  ${badge}  Baseline diff: ${diff.summary.failCount} fail, ${diff.summary.warnCount} below-threshold, ${diff.summary.indeterminateCount} indeterminate, ${diff.summary.missingBaselinePageCount} not-scanned`
      );
    } else {
      console.log(`  ${badge}  ${gate.reason}.`);
    }
  }
  return gate.exitCode;
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      if (error instanceof ConfigError) {
        console.error(`[CONFIG_ERROR] ${error.message}`);
      } else if (error instanceof ScanError) {
        console.error(`[${error.code}] ${error.message}`);
      } else {
        console.error(error instanceof Error ? error.stack ?? error.message : String(error));
      }
      process.exitCode = 2;
    });
}
