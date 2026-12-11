#!/usr/bin/env node
/**
 * Unified CLI runner for LLM translation.
 *
 * Supports both `.mdoc` and `.csv` files. File format is auto-detected
 * from the extension and routed to the appropriate processor.
 *
 * Usage:
 *   npx tsx packages/core/src/utils/llm-translator/cli.ts -g "*.mdoc" -l es de -i ./content/en/posts
 *   npx tsx packages/core/src/utils/llm-translator/cli.ts -g "ai-solutions_en.csv" -l es pt -i ./content/ai-solutions
 *   npm run translate -- -i ./data_en.csv --schema aiSolutionSchema
 *
 * A schema maps CSV headers using property names or `csvHeader` metadata.
 * Fields marked `translate: false`, URLs, and boolean outputs are preserved;
 * string-array outputs are translated element by element using `separator`
 * metadata (default: ", "). Unmatched columns use the normal CSV rules.
 * Fields marked `category: true` reuse translations within each CSV run.
 * Delimiters introduced into list items are replaced and logged as warnings.
 * General mode translates each row as JSON, falling back to individual fields
 * with source-row context if the structured request or response fails.
 * Object metadata can set `skipRows`, `headerMode` ("named" or "positional"),
 * and `translateSkippedRows` (false, true, a row index, or an array of indices).
 * Skipped-row indices are zero-based; selected rows are translated as plain text.
 * CSV progress is saved atomically after each row. A shorter existing target is
 * resumed by row position; keep the source and schema unchanged between runs.
 * A first SIGINT/SIGTERM cancels the current request and preserves completed
 * CSV rows and Markdoc translation units; a second signal exits immediately.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { z } from 'astro/zod';

import { locales, defaultLocale, type Locale } from '@languages';
import { resolveTranslationConfig, type TranslateOptions, type TranslationMode } from './config.js';
import { chatCompletionsUrl } from './client.js';
import { processMarkdocDocument } from './processors/process-markdoc.js';
import { processCsvDocument } from './processors/process-csv.js';

// ============================================================
// CLI Definition & Types
// ============================================================

export interface CliOptions {
  debug: boolean;
  url?: string;
  model?: string;
  mode?: TranslationMode;
  glob?: string;
  source: Locale;
  locales: Locale[];
  inputDir: string;
  columns?: string[];
  skipColumns?: string[];
  schema?: string;
  overwrite?: boolean;
}

export interface RunCliOptions {
  defaultInputDir?: string;
}

/** Supported file extensions and their corresponding processors. */
type FileProcessor = (
  inputPath: string,
  outputPath: string,
  sourceLang: Locale,
  targetLang: Locale,
  options: TranslateOptions & {
    columnsToTranslate?: string[];
    skipColumns?: string[];
    schema?: z.ZodObject;
    overwrite?: boolean;
  },
) => Promise<void>;

const PROCESSORS: Record<string, FileProcessor> = {
  '.mdoc': processMarkdocDocument,
  '.csv': processCsvDocument,
};

function getProcessor(filePath: string): FileProcessor | undefined {
  const ext = path.extname(filePath).toLowerCase();
  return PROCESSORS[ext];
}

// ============================================================
// Main Runner Function
// ============================================================

export async function runCli(argv: string[] = process.argv, overrides: RunCliOptions = {}): Promise<void> {
  const controller = new AbortController();
  const onSignal = (signal: 'SIGINT' | 'SIGTERM') => {
    const exitCode = signal === 'SIGINT' ? 130 : 143;
    if (controller.signal.aborted) {
      console.error(`Received ${signal} again; exiting immediately.`);
      process.exit(exitCode);
    }
    console.warn(`Received ${signal}; stopping translation and preserving completed progress.`);
    process.exitCode = exitCode;
    controller.abort(new Error(`Translation interrupted by ${signal}.`));
  };
  const onInterrupt = () => onSignal('SIGINT');
  const onTerminate = () => onSignal('SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  try {
    await runCliWithSignal(argv, overrides, controller.signal);
  } catch (error) {
    if (!controller.signal.aborted || error !== controller.signal.reason) throw error;
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
  }
}

async function runCliWithSignal(argv: string[], overrides: RunCliOptions, signal: AbortSignal): Promise<void> {
  try {
    process.loadEnvFile(fileURLToPath(new URL('.env', import.meta.url)));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const program = new Command();

  program
    .name('llm-translate')
    .description('Translate .mdoc and .csv files using an OpenAI-compatible LLM.')
    .option('-d, --debug', 'enable debug logs', false)
    .option('--mode <mode>', 'translation mode: strict or general')
    .option('--url <url>', 'OpenAI-compatible API base URL')
    .option('-m, --model <model>', 'LLM model name')
    .option('-g, --glob <glob-pattern>', 'glob pattern or filename to match files (optional)')
    .option('-s, --source <source>', `source locale (default: "${defaultLocale}")`, defaultLocale)
    .option(
      '-l, --locales <locales...>',
      '(Optional) Specify target locales separated by spaces (e.g. "-l es de"). Unsupported locales will be ignored.',
      [...locales],
    )
    .option('-i, --input-dir <path>', 'source directory or file containing the files to translate', overrides.defaultInputDir ?? '.')
    .option('--columns <columns...>', 'specific columns to translate for CSV files (optional)')
    .option('--skip-columns <columns...>', 'additional columns to skip/exclude from translation for CSV files (optional)')
    .option('--schema <name>', 'exported Zod object schema to guide CSV translation')
    .option('--overwrite', 'discard CSV progress and Markdoc checkpoints and start from the beginning', false)
    .addHelpText('after', `
By default, complete CSV targets and Markdoc targets without checkpoints are
regenerated. Shorter CSV targets, or targets with missing translatable cells,
resume by row position, preserving populated target cells. Keep the source, row
order, and schema unchanged when resuming.
Markdoc checkpoints are resumed even if a target file exists, provided the source,
locales, and translation configuration are unchanged. The target is replaced
only after translation completes. --overwrite discards CSV progress and removes
the Markdoc checkpoint, forcing a fresh translation.
Transient request failures are retried with backoff for up to approximately two
hours of scheduled waits.
SIGINT/SIGTERM cancels the current request and preserves completed progress;
a second signal exits immediately.
`);

  program.parse(argv);

  const options = program.opts<CliOptions>();
  const config = resolveTranslationConfig({ mode: options.mode, endpoint: options.url, model: options.model });
  chatCompletionsUrl(config.endpoint);
  console.log(`Translation mode: ${config.mode}; endpoint: ${config.endpoint}; model: ${config.model}`);
  const schema = options.schema ? await loadSchema(options.schema) : undefined;

  // Filter locales to only include those that are actually supported
  options.locales = options.locales.filter(locale => locales.includes(locale));

  if (options.debug) {
    console.log('🔍 Debug mode enabled');
  } else {
    console.debug = () => {}; // Disable debug logs if not in debug mode
  }

  console.debug('CLI Options:', options);

  // Use the original execution directory (or cwd as a fallback)
  // Note: INIT_CWD is set by npm/yarn when running scripts, but not when running directly with tsx.
  // This ensures that relative paths are resolved correctly regardless of how the script is invoked.
  // (e.g., when running it from the monorepo's root package.json scripts section,
  // INIT_CWD will point to the root, not the package,
  // making relative paths resolve from the root instead of this script's directory)
  const baseDir = process.env.INIT_CWD || process.cwd();
  const targetPath = path.resolve(baseDir, options.inputDir);

  let inputDir: string;
  let candidateFiles: string[];

  try {
    const stat = await fs.stat(targetPath);
    if (stat.isFile()) {
      inputDir = path.dirname(targetPath);
      candidateFiles = [path.basename(targetPath)];
    } else {
      inputDir = targetPath;
      candidateFiles = await fs.readdir(inputDir);
    }
  } catch (err) {
    console.error(`❌ Cannot access path: ${targetPath}`, err);
    return;
  }

  // Convert the glob pattern to a regex pattern (simple glob support)
  let globToRegex: RegExp | undefined;
  if (options.glob) {
    console.log(`🎯 Using glob pattern: ${options.glob}`);
    const escapedPattern = options.glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    globToRegex = new RegExp(`^${escapedPattern}$`, 'i');
  }

  // Filter to supported file types + apply glob
  const supportedExtensions = Object.keys(PROCESSORS);
  const matchedFiles = candidateFiles.filter(file => {
    const ext = path.extname(file).toLowerCase();
    if (!supportedExtensions.includes(ext)) return false;
    if (globToRegex && !globToRegex.test(file)) return false;
    return true;
  });

  // Log the locales being processed
  console.log(`🌐 Translating from "${options.source}" to locales: [${options.locales.join(', ')}]`);
  console.log(`📄 Found ${matchedFiles.length} file${matchedFiles.length === 1 ? '' : 's'} to process.\n`);

  if (matchedFiles.length === 0) {
    console.warn('⚠️  No matching files found. Check your --input-dir and --glob options.');
    return;
  }

  const sharedOpts = {
    ...config,
    signal,
    columnsToTranslate: options.columns,
    skipColumns: options.skipColumns,
    schema,
    overwrite: options.overwrite,
  };

  for (const filename of matchedFiles) {
    signal.throwIfAborted();
    const inputFile = path.join(inputDir, filename);
    const processor = getProcessor(filename)!;

    for (const lang of options.locales) {
      signal.throwIfAborted();
      // Prevent translating the base language into itself
      if (lang === options.source) continue;

      // Build the output path
      const outputFile = resolveOutputPath(inputFile, lang, options.source);

      await processor(inputFile, outputFile, options.source, lang, sharedOpts);
    }
  }
}

export async function loadSchema(name: string): Promise<z.ZodObject> {
  const schemasDir = fileURLToPath(new URL('../../schemas/', import.meta.url));
  const entries = await fs.readdir(schemasDir, { withFileTypes: true });
  const schemas = new Map<string, z.ZodObject>();
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:ts|js|mjs)$/.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
    const exports: Record<string, unknown> = await import(pathToFileURL(path.join(schemasDir, entry.name)).href);
    for (const [exportName, value] of Object.entries(exports)) {
      if (!(value instanceof z.ZodObject)) continue;
      if (schemas.has(exportName) && schemas.get(exportName) !== value) {
        throw new Error(`Duplicate schema export "${exportName}" in ${schemasDir}`);
      }
      schemas.set(exportName, value);
    }
  }
  const schema = schemas.get(name);
  if (!schema) {
    throw new Error(`Unknown schema "${name}". Available schemas: ${[...schemas.keys()].sort().join(', ')}`);
  }
  return schema;
}

/**
 * Determine the output path for a translated file.
 *
 * - `.mdoc` files follow the directory-per-locale convention:
 *   `…/en/posts/file.mdoc` → `…/es/posts/file.mdoc`
 *
 * - `.csv` files follow the filename-suffix convention:
 *   `…/ai-solutions_en.csv` → `…/ai-solutions_es.csv`
 */
export function resolveOutputPath(inputFile: string, targetLocale: Locale, sourceLocale: Locale = defaultLocale): string {
  const ext = path.extname(inputFile).toLowerCase();

  if (ext === '.csv') {
    const dir = path.dirname(inputFile);
    const basename = path.basename(inputFile, ext);
    // Match trailing _<sourceLocale> (e.g., "ai-solutions_en")
    const localePattern = new RegExp(`_${sourceLocale}$`, 'i');
    const newBasename = localePattern.test(basename)
      ? basename.replace(localePattern, `_${targetLocale}`)
      : `${basename}_${targetLocale}`;
    return path.join(dir, `${newBasename}${ext}`);
  }

  // Default (.mdoc): replace the locale directory segment (handles both / and \)
  const sepPattern = new RegExp(`([/\\\\])${sourceLocale}([/\\\\])`);
  if (sepPattern.test(inputFile)) {
    return inputFile.replace(sepPattern, `$1${targetLocale}$2`);
  }

  // Fallback if no locale segment was found in the directory path:
  const dir = path.dirname(inputFile);
  const basename = path.basename(inputFile, ext);
  return path.join(dir, `${basename}_${targetLocale}${ext}`);
}

// ============================================================
// Auto-run if executed directly as a script
// ============================================================

const currentScript = process.argv[1];
if (
  currentScript &&
  (currentScript === fileURLToPath(import.meta.url) ||
    currentScript.endsWith('cli.ts') ||
    currentScript.endsWith('cli.js'))
) {
  runCli().catch((error: unknown) => {
    console.error('❌ Translation failed:', error);
    process.exitCode = 1;
  });
}
