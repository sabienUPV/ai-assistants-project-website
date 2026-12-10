import { performance } from 'node:perf_hooks';
import type { Locale } from '@languages';
import { resolveTranslationConfig, type TranslateOptions } from './config.js';
import { chatCompletion } from './client.js';
import { createProtection } from './protection.js';
import { strictMessages } from './modes/strict.js';
import { generalMessages } from './modes/general.js';

export type { TranslateOptions } from './config.js';

const { PROTECTED_PATTERNS, PLACEHOLDER_REGEX, containsAnyLetterOrNumberRegex, protect } = createProtection();
export { PROTECTED_PATTERNS, PLACEHOLDER_REGEX, containsAnyLetterOrNumberRegex };
const MAX_SNIPPET_LENGTH = -1;

// ============================================================
// Core Translation Function
// ============================================================

/**
 * Calls an OpenAI-compatible chat completions API to translate plain text.
 *
 * This function is **format-agnostic** — it translates a raw string and
 * returns a raw string.  Protected tokens (URLs, project names, partner
 * names, hashtags, etc.) are automatically replaced with placeholders
 * before sending to the LLM and restored afterwards.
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

  const protection = await protect(coreText, text, leadingSpace, trailingSpace, sourceLang, targetLang);
  options.signal?.throwIfAborted();
  if (protection.result !== undefined) return protection.result;
  const { protectedText, restoreProtectedTokens } = protection;
  const config = resolveTranslationConfig(options);
  const messages = config.mode === 'strict'
    ? strictMessages(protectedText, sourceLang, targetLang)
    : generalMessages(protectedText, sourceLang, targetLang, options.context);

  try {
    let translatedText = await chatCompletion(config, messages, options.signal);
    for (const placeholder of protectedText.match(new RegExp(PLACEHOLDER_REGEX.source, 'g')) ?? []) {
      if (!translatedText.includes(placeholder)) throw new Error(`Translation omitted protected token ${placeholder}.`);
    }
    // Restore the protected tokens (like URLs, project names, etc.) back into the translated text
    // Glossary placeholders contain target terms, and replaceAll also handles repeated placeholders.
    // (Implemented by the restoreProtectedTokens helper, so restoration lives in one place.)
    translatedText = restoreProtectedTokens(translatedText);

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
