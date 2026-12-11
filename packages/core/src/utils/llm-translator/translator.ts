import { performance } from 'node:perf_hooks';
import type { Locale } from '@languages';
import { resolveTranslationConfig, type TranslateOptions } from './config.js';
import { chatCompletion } from './client.js';
import { createProtection } from './protection.js';
import { strictMessages } from './modes/strict.js';
import { generalMessages } from './modes/general.js';

export type { TranslateOptions } from './config.js';

const { PROTECTED_PATTERNS, PLACEHOLDER_REGEX, containsAnyLetterOrNumberRegex, protect, loadGlossary } = createProtection();
export { PROTECTED_PATTERNS, PLACEHOLDER_REGEX, containsAnyLetterOrNumberRegex };
const MAX_SNIPPET_LENGTH = -1;

export type StructuredTranslationValue = string | string[];

// ============================================================
// Core Translation Function
// ============================================================

/**
 * Calls an OpenAI-compatible chat completions API to translate plain text.
 *
 * This function is **format-agnostic** — it translates a raw string and
 * returns a raw string. Strict mode protects tokens with placeholders;
 * general mode sends natural text with glossary and context instructions.
 *
 * Request and response failures are propagated to the caller.
 */
export async function translateText(
  text: string,
  sourceLang: Locale,
  targetLang: Locale,
  options: TranslateOptions = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  // Capture leading and trailing whitespace to preserve formatting after translation
  const leadingSpace = text.match(/^\s*/)?.[0] || '';
  const trailingSpace = text.match(/\s*$/)?.[0] || '';

  // Trim the text for processing, but we'll reattach whitespace later
  const coreText = text.trim();

  // Ignore empty strings, whitespace, or single line breaks
  if (!coreText) return text;

  // Start the high-resolution stopwatch
  const startTime = performance.now();

  const config = resolveTranslationConfig(options);
  let protectedText = coreText;
  let restoreProtectedTokens = (value: string) => value;
  if (config.mode === 'strict') {
    const protection = await protect(coreText, text, leadingSpace, trailingSpace, sourceLang, targetLang);
    options.signal?.throwIfAborted();
    if (protection.result !== undefined) return protection.result;
    protectedText = protection.protectedText;
    restoreProtectedTokens = protection.restoreProtectedTokens;
  }
  options.signal?.throwIfAborted();
  const glossary = config.mode === 'general' ? await formatGlossary(sourceLang, targetLang) : undefined;
  options.signal?.throwIfAborted();
  const messages = config.mode === 'strict'
    ? strictMessages(protectedText, sourceLang, targetLang)
    : generalMessages(protectedText, sourceLang, targetLang, options.context, glossary);

  try {
    let translatedText = await chatCompletion(config, messages, options.signal);
    if (config.mode === 'strict') {
      for (const placeholder of protectedText.match(new RegExp(PLACEHOLDER_REGEX.source, 'g')) ?? []) {
        if (!translatedText.includes(placeholder)) throw new Error(`Translation omitted protected token ${placeholder}.`);
      }
      translatedText = restoreProtectedTokens(translatedText);
    }

    // Stop the stopwatch and calculate elapsed seconds
    const endTime = performance.now();
    const duration = ((endTime - startTime) / 1000).toFixed(2);

    const textSnippet = MAX_SNIPPET_LENGTH > 0 && coreText.length > MAX_SNIPPET_LENGTH ? `${coreText.substring(0, MAX_SNIPPET_LENGTH)}...` : coreText;
    const translatedSnippet = MAX_SNIPPET_LENGTH > 0 && translatedText.length > MAX_SNIPPET_LENGTH ? `${translatedText.substring(0, MAX_SNIPPET_LENGTH)}...` : translatedText;

    console.log(`   🔹 [${duration}s] Translated: "${textSnippet}" -> "${translatedSnippet}"`);

    if (leadingSpace) console.debug(`       🔸 Added back leading whitespace: "${leadingSpace}" (length: ${leadingSpace.length})`);
    if (trailingSpace) console.debug(`       🔸 Added back trailing whitespace: "${trailingSpace}" (length: ${trailingSpace.length})`);

    // Return the translated text with the original leading and trailing whitespace preserved
    return `${leadingSpace}${translatedText}${trailingSpace}`;
  } catch (error) {
    if (options.signal?.aborted && error === options.signal.reason) throw error;
    const endTime = performance.now();
    const duration = ((endTime - startTime) / 1000).toFixed(2);
    const textSnippet = MAX_SNIPPET_LENGTH > 0 && coreText.length > MAX_SNIPPET_LENGTH ? `${coreText.substring(0, MAX_SNIPPET_LENGTH)}...` : coreText;
    console.error(`❌ [${duration}s] Translation error for: "${textSnippet}"`, error);
    throw error;
  }
}

/**
 * Translates a structured CSV row without masking terms, preserving its JSON shape.
 */
export async function translateStructuredObject(
  value: Record<string, StructuredTranslationValue>,
  sourceLang: Locale,
  targetLang: Locale,
  options: TranslateOptions = {},
): Promise<Record<string, StructuredTranslationValue>> {
  options.signal?.throwIfAborted();
  const config = resolveTranslationConfig(options);
  if (config.mode !== 'general') {
    throw new Error('Structured row translation is available only in general mode.');
  }

  const glossary = await formatGlossary(sourceLang, targetLang);
  options.signal?.throwIfAborted();
  const messages = generalMessages(
    JSON.stringify(value),
    sourceLang,
    targetLang,
    options.context,
    glossary,
    true,
  );
  const response = await chatCompletion(config, messages, options.signal);
  let parsed: unknown;
  try {
    const trimmed = response.trim();
    const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    parsed = JSON.parse(fenced ? fenced[1] : trimmed);
  } catch (error) {
    throw new Error('General CSV translation did not return valid JSON.', { cause: error });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('General CSV translation must return a JSON object.');
  }

  const inputKeys = Object.keys(value).sort();
  const output = parsed as Record<string, unknown>;
  const outputKeys = Object.keys(output).sort();
  if (JSON.stringify(outputKeys) !== JSON.stringify(inputKeys)) {
    throw new Error(`General CSV translation changed row keys; expected ${JSON.stringify(inputKeys)} but received ${JSON.stringify(outputKeys)}.`);
  }

  const translated: Record<string, StructuredTranslationValue> = {};
  for (const key of inputKeys) {
    const original = value[key];
    const result = output[key];
    if (typeof original === 'string') {
      if (typeof result !== 'string') {
        throw new Error(`General CSV translation changed the value type for "${key}".`);
      }
      translated[key] = result;
    } else {
      if (!Array.isArray(result) || result.length !== original.length ||
        !result.every(item => typeof item === 'string')) {
        throw new Error(`General CSV translation changed the array length or item type for "${key}".`);
      }
      translated[key] = result;
    }
  }
  return translated;
}

async function formatGlossary(sourceLang: Locale, targetLang: Locale): Promise<string> {
  const entries = await loadGlossary(sourceLang, targetLang);
  return entries.map(({ source, sourceDefinition, target, targetDefinition }) =>
    `- ${source}${sourceDefinition ? ` (${sourceDefinition})` : ''} -> ${target}${targetDefinition ? ` (${targetDefinition})` : ''}`,
  ).join('\n');
}
