import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as csvParse } from 'csv-parse/sync';
import { stringify as csvStringify } from 'csv-stringify/sync';
import { performance } from 'node:perf_hooks';
import { z } from 'astro/zod';

import { localeEnglishNames, type Locale } from '@languages';
import { getCsvColumnNames, getCsvSchemaMetadata } from '@schemas/helpers';
import {
  translateText,
  containsAnyLetterOrNumberRegex,
  DEFAULT_OLLAMA_URL,
  DEFAULT_LLM_MODEL,
  type TranslateOptions,
} from '../translator.js';

// ============================================================
// CSV-Specific Options
// ============================================================

export interface CsvTranslateOptions extends TranslateOptions {
  /**
   * Explicit list of column headers whose values should be translated.
   * When omitted **all** text columns are translated except those whose
   * lower-cased, trimmed header matches one of the entries in
   * {@link DEFAULT_SKIP_COLUMNS} or {@link CsvTranslateOptions.skipColumns}.
   */
  columnsToTranslate?: string[];

  /**
   * Additional column headers to skip/exclude from translation.
   * Matching is performed case-insensitively after trimming whitespace.
   */
  skipColumns?: string[];

  /** Schema describing CSV fields and their translation metadata. */
  schema?: z.ZodObject;
}

/**
 * Column headers that are skipped by default because they contain
 * identifiers, URLs, booleans, or other non-translatable data.
 *
 * Matching is performed case-insensitively after trimming whitespace.
 */
export const DEFAULT_SKIP_COLUMNS = new Set([
  'id',
  'link',
  'url',
  'slug',
]);

// ============================================================
// Public API
// ============================================================

/**
 * Reads a CSV file, translates the requested columns row-by-row via the
 * Ollama LLM, and writes the result to `outputPath`.
 *
 * The output CSV preserves the exact same headers, column order, and
 * quoting style as the input.
 */
export async function processCsvDocument(
  inputPath: string,
  outputPath: string,
  sourceLang: Locale,
  targetLang: Locale,
  options: CsvTranslateOptions = {},
): Promise<void> {
  const ollamaUrl = options.ollamaUrl ?? DEFAULT_OLLAMA_URL;
  const llmModel = options.llmModel ?? DEFAULT_LLM_MODEL;

  console.log(`🌐 Using Ollama URL: ${ollamaUrl}`);
  console.log(`🤖 Using LLM model: ${llmModel}`);

  const fileStart = performance.now();
  console.log(`\n📄 Processing CSV: ${path.basename(inputPath)} -> Target: ${targetLang.toUpperCase()} (${localeEnglishNames[targetLang]})`);

  // 1. Read the raw CSV (handle optional BOM)
  let rawCsv = await fs.readFile(inputPath, 'utf-8');
  // Strip UTF-8 BOM if present
  if (rawCsv.charCodeAt(0) === 0xFEFF) {
    rawCsv = rawCsv.slice(1);
  }

  if (options.schema) {
    await processSchemaCsv(rawCsv, outputPath, sourceLang, targetLang, options.schema, options);
    return;
  }

  // 2. Parse into an array of objects keyed by header name
  const records: Record<string, string>[] = csvParse(rawCsv, {
    columns: true,       // first row = headers
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
    bom: true,
  });

  if (records.length === 0) {
    console.warn('⚠️  CSV file is empty or contains only headers — nothing to translate.');
    // Still write the (potentially empty) output so the locale file exists
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, rawCsv, 'utf-8');
    return;
  }

  // 3. Determine which columns to translate
  const allHeaders = Object.keys(records[0]);
  const translatableHeaders = resolveTranslatableHeaders(allHeaders, options.columnsToTranslate, options.skipColumns);
  console.log(`🔤 Translatable columns: [${translatableHeaders.join(', ')}]`);

  // 4. Translate row-by-row, field-by-field
  const totalRows = records.length;
  for (let i = 0; i < totalRows; i++) {
    const row = records[i];
    console.log(`\n📝 Row ${i + 1}/${totalRows} (id: ${row['ID'] ?? row['id'] ?? i})`);

    for (const header of translatableHeaders) {
      const value = row[header];
      if (!value || !containsAnyLetterOrNumberRegex.test(value)) continue;

      row[header] = await translateCsvValue(value, undefined, sourceLang, targetLang, ollamaUrl, llmModel);
    }
  }

  // 5. Stringify back to CSV, preserving header order and quoting all fields
  const outputCsv = csvStringify(records, {
    header: true,
    columns: allHeaders, // preserve original header order
    quoted: true,        // quote all fields to match original formatting
  });

  // 6. Write the translated CSV
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, outputCsv, 'utf-8');

  const fileEnd = performance.now();
  const fileDuration = ((fileEnd - fileStart) / 1000).toFixed(2);
  console.log(`\n✅ CSV successfully saved to: ${outputPath} (Total time: ${fileDuration}s)`);
}

// ============================================================
// Internal Helpers
// ============================================================

async function processSchemaCsv(
  rawCsv: string,
  outputPath: string,
  sourceLang: Locale,
  targetLang: Locale,
  schema: z.ZodObject,
  options: CsvTranslateOptions,
): Promise<void> {
  const { skipRows, headerMode, translateSkippedRows } = getCsvSchemaMetadata(schema);
  const records: string[][] = csvParse(rawCsv, {
    relax_column_count: true,
    bom: true,
  });
  if (records.length === 0) {
    console.warn('⚠️  CSV file is empty — nothing to translate.');
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, rawCsv, 'utf-8');
    return;
  }

  const schemaNames = Object.keys(schema.shape);
  const hasHeader = headerMode === 'named' || skipRows > 0;
  const headers = hasHeader ? [...records[0]] : schemaNames;
  const fieldNames = headerMode === 'positional' ? schemaNames : getCsvColumnNames(schema, headers);
  const translatableHeaders = new Set(resolveTranslatableHeaders(headers, options.columnsToTranslate, options.skipColumns));
  const explicitHeaders = options.columnsToTranslate?.length ? new Set(options.columnsToTranslate) : undefined;
  const skippedHeaders = new Set(options.skipColumns?.map(header => header.trim().toLowerCase()));
  const ollamaUrl = options.ollamaUrl ?? DEFAULT_OLLAMA_URL;
  const llmModel = options.llmModel ?? DEFAULT_LLM_MODEL;
  const categoryCache = new Map<string, string>();

  const isDataColumnSelected = (columnIndex: number): boolean => {
    const header = headers[columnIndex];
    const fieldName = fieldNames[columnIndex];
    if (headerMode === 'positional' && fieldName !== undefined) {
      return !(explicitHeaders && (header === undefined || !explicitHeaders.has(header))) &&
        !(header !== undefined && skippedHeaders.has(header.trim().toLowerCase())) &&
        !DEFAULT_SKIP_COLUMNS.has(fieldName.trim().toLowerCase());
    }
    return header === undefined ? !explicitHeaders : translatableHeaders.has(header);
  };
  console.log(`🔤 Translatable columns: [${headers.filter((_, index) => isDataColumnSelected(index)).join(', ')}]`);
  for (let rowIndex = 0; rowIndex < records.length; rowIndex++) {
    const row = records[rowIndex];
    const isSkipped = rowIndex < skipRows;
    const translateSkipped = translateSkippedRows === true ||
      translateSkippedRows === rowIndex ||
      (Array.isArray(translateSkippedRows) && translateSkippedRows.includes(rowIndex));
    if (isSkipped && !translateSkipped) continue;
    if (!isSkipped && headerMode === 'named' && rowIndex === 0) continue;

    console.log(`\n📝 Row ${rowIndex + 1}/${records.length}`);
    for (let columnIndex = 0; columnIndex < row.length; columnIndex++) {
      const value = row[columnIndex];
      if (!value || !containsAnyLetterOrNumberRegex.test(value)) continue;
      const header = headers[columnIndex];
      if (isSkipped) {
        if (header !== undefined && (skippedHeaders.has(header.trim().toLowerCase()) ||
          (explicitHeaders && !explicitHeaders.has(header)))) continue;
        if (header === undefined && explicitHeaders) continue;
        row[columnIndex] = await translateText(value, sourceLang, targetLang, ollamaUrl, llmModel);
      } else {
        const fieldName = fieldNames[columnIndex];
        if (!isDataColumnSelected(columnIndex)) continue;
        const field: z.ZodType | undefined = schema.shape[fieldName];
        row[columnIndex] = await translateCsvValue(value, field, sourceLang, targetLang, ollamaUrl, llmModel, fieldName, categoryCache);
      }
    }
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, csvStringify(records, { quoted: true }), 'utf-8');
  console.log(`\n✅ CSV successfully saved to: ${outputPath}`);
}

async function translateCsvValue(
  value: string,
  field: z.ZodType | undefined,
  sourceLang: Locale,
  targetLang: Locale,
  ollamaUrl: string,
  llmModel: string,
  fieldName?: string,
  categoryCache?: Map<string, string>,
): Promise<string> {
  const meta = field?.meta();
  if (meta?.translate === false || (field && isUrlSchema(field))) return value;
  const separator = typeof meta?.separator === 'string' ? meta.separator : undefined;
  const delimiter = separator?.trim();
  const translateItem = async (item: string, listItem: boolean): Promise<string> => {
    const trimmed = item.trim();
    if (!trimmed) return item;
    const leading = item.match(/^\s*/)?.[0] ?? '';
    const trailing = item.match(/\s*$/)?.[0] ?? '';
    const key = meta?.category === true && fieldName !== undefined && categoryCache
      ? JSON.stringify([fieldName, sourceLang, targetLang, trimmed.toLowerCase()])
      : undefined;
    let translated = key === undefined ? undefined : categoryCache?.get(key);
    if (translated === undefined) {
      translated = await translateText(trimmed, sourceLang, targetLang, ollamaUrl, llmModel);
      if (listItem && delimiter && translated.includes(delimiter)) {
        const sanitized = translated.replaceAll(delimiter, delimiter === ';' ? ':' : ';');
        console.warn(`Sanitized delimiter in field "${fieldName ?? '(unknown)'}" (${sourceLang} -> ${targetLang}): source ${JSON.stringify(trimmed)}, translation ${JSON.stringify(translated)}, sanitized ${JSON.stringify(sanitized)}.`);
        translated = sanitized;
      }
      if (key !== undefined) categoryCache?.set(key, translated);
    }
    return `${leading}${translated}${trailing}`;
  };
  const parsed = field?.safeParse(value);
  if (parsed?.success) {
    if (typeof parsed.data === 'boolean') return value;
    if (Array.isArray(parsed.data) && parsed.data.every((item: unknown) => typeof item === 'string')) {
      const parsedItems: string[] = parsed.data;
      // Use the original items when possible so whitespace survives the schema's trimming transform.
      const originalItems = delimiter ? value.split(delimiter) : [];
      const preserveItems = originalItems.length === parsedItems.length &&
        originalItems.every((item, index) => item.trim() === parsedItems[index]);
      const items = preserveItems ? originalItems : parsedItems.map(item => item.trim());
      const translated: string[] = [];
      for (const item of items) {
        translated.push(await translateItem(item, true));
      }
      return translated.join(preserveItems ? delimiter : separator ?? ', ');
    }
  }
  return translateItem(value, false);
}

function isUrlSchema(schema: z.core.$ZodType): boolean {
  if (schema instanceof z.ZodURL) return true;
  if (schema instanceof z.ZodPipe) return isUrlSchema(schema.in);
  if (
    schema instanceof z.ZodOptional || schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodNonOptional || schema instanceof z.ZodCatch ||
    schema instanceof z.ZodReadonly
  ) return isUrlSchema(schema.unwrap());
  return false;
}

/**
 * Given all headers, returns the subset that should be translated.
 *
 * Combines {@link DEFAULT_SKIP_COLUMNS} with any supplied `skipColumns`.
 * If `explicit` is provided (non-empty array) those headers are used
 * (excluding any in the skip set). Otherwise every header *not* in
 * the combined skip set is selected.
 */
export function resolveTranslatableHeaders(
  allHeaders: string[],
  explicit?: string[],
  skipColumns?: string[],
): string[] {
  const combinedSkip = new Set(DEFAULT_SKIP_COLUMNS);
  if (skipColumns) {
    for (const col of skipColumns) {
      combinedSkip.add(col.trim().toLowerCase());
    }
  }

  if (explicit && explicit.length > 0) {
    // Validate that the caller-supplied names actually exist in the file
    // and are not in the combined skip set
    const headerSet = new Set(allHeaders);
    const valid = explicit.filter(h => {
      if (!headerSet.has(h)) {
        console.warn(`⚠️  Requested column "${h}" not found in CSV headers — skipping.`);
        return false;
      }
      if (combinedSkip.has(h.trim().toLowerCase())) {
        return false;
      }
      return true;
    });
    return valid;
  }

  // Auto-detect: include every column whose normalised name is NOT in the skip-list
  return allHeaders.filter(h => !combinedSkip.has(h.trim().toLowerCase()));
}
