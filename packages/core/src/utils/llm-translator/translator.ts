import { performance } from 'node:perf_hooks';
import fs from 'node:fs/promises';
import { parse as csvParse } from 'csv-parse/sync';

import { localeEnglishNames, type Locale } from '@languages';
import { PROJECT_NAME, PARTNER_NAMES, PROTECTED_TERMS } from '@constants';

// ============================================================
// LLM Engine Configuration
// ============================================================

export const DEFAULT_OLLAMA_URL = 'http://localhost:11434';
const OLLAMA_GENERATE_ENDPOINT = '/api/generate';
export const DEFAULT_LLM_MODEL = 'translategemma:4b'; // A model optimized for translation tasks

/** Options bag shared by all processors and the CLI. */
export interface TranslateOptions {
  ollamaUrl?: string;
  llmModel?: string;
  debug?: boolean;
}

// Maximum length of snippets to log for translation feedback
//const MAX_SNIPPET_LENGTH = 20;
const MAX_SNIPPET_LENGTH = -1; // Set to -1 to disable snippet truncation in logs

// ============================================================
// Protected Patterns
// ============================================================

function escapeRegExp(string: string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
const escapedProjectNameRegex = escapeRegExp(PROJECT_NAME).replace(/\s+/g, '\\s+');

const PROJECT_NAME_WORDS = PROJECT_NAME.split(/\s+/);

// Protected patterns include URLs, hashtags, and mentions. These will be ignored by the LLM translation process.
// Note: We use \p{L} and \p{N}, combined with the 'u' flag, to ensure that we capture letters and numbers from any language, including accented characters and special letters like 'ñ'.

const protectedPatternsBeforeGlossary = [
  /(https?:\/\/[^\s)\]"']+)/g, // URLs
  /(#[\p{L}\p{N}_]+)/gu,        // Hashtags (e.g. #AIforGood, #Inclusion)
  /(@[\p{L}\p{N}_]+)/gu,         // Mentions (e.g. @HURT)
  /([\p{L}\p{N}._-]+@[\p{L}\p{N}._-]+\.[\p{L}\p{N}_-]+)/gu, // Email addresses
  /(&[a-zA-Z0-9#]+;)/g,          // HTML entities (e.g., &nbsp;, &amp;, &#160;)
  new RegExp(`(${escapedProjectNameRegex})`, 'gi'), // Project name (e.g., "AI-ASSISTANTS 4PID") in any case (lowercase, uppercase, etc.), with flexible whitespace (note: order is important! This regex should come before the individual words of the project name, to avoid partial matches)
  ...(PROJECT_NAME_WORDS.length > 1 ? [new RegExp(`(${PROJECT_NAME_WORDS.map(word => escapeRegExp(word)).join('|')})`, 'gi')] : []), // Individual words of the project name (e.g., "AI-ASSISTANTS" and "4PID") in any case, with flexible whitespace
];

const protectedPatternsAfterGlossary = [
  ...[...PROTECTED_TERMS].sort((a, b) => b.length - a.length).map(term =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(term)}(?![\\p{L}\\p{N}])`, 'gu')),
];

const protectedPartnerPatterns = [
  ...([...PARTNER_NAMES].sort((a, b) => b.length - a.length).map(partner => new RegExp(`(${escapeRegExp(partner)})`, 'g'))), // Partner names, sorted from longest to shortest to avoid partial matches (e.g., "Westphalian University of Applied Sciences" should be matched before "Westphalian University"). Note: We use the 'g' flag for global matching, but not 'i' for case-insensitive, since partner names are usually proper nouns and should be matched in their original case. For example, "HURT" is a partner name, but "hurt" is a common English word, so we want to avoid false positives.
];

export const PROTECTED_PATTERNS = [...protectedPatternsBeforeGlossary, ...protectedPatternsAfterGlossary, ...protectedPartnerPatterns];

// Regular expression to check if the text contains at least one alphanumeric character
// \p{L} matches any letter from any language, \p{N} matches any number
export const containsAnyLetterOrNumberRegex = /[\p{L}\p{N}]/u;

// ============================================================
// Core Translation Function
// ============================================================

/**
 * Calls the local Ollama API to translate plain text.
 *
 * This function is **format-agnostic** — it translates a raw string and
 * returns a raw string.  Protected tokens (URLs, project names, partner
 * names, hashtags, etc.) are automatically replaced with placeholders
 * before sending to the LLM and restored afterwards.
 *
 * On failure the original text is returned unchanged so that callers
 * never receive a partial or broken translation.
 */
export async function translateText(
  text: string,
  sourceLang: Locale,
  targetLang: Locale,
  ollamaUrl: string = DEFAULT_OLLAMA_URL,
  llmModel: string = DEFAULT_LLM_MODEL,
): Promise<string> {
  // Capture leading and trailing whitespace to preserve formatting after translation
  const leadingSpace = text.match(/^\s*/)?.[0] || '';
  const trailingSpace = text.match(/\s*$/)?.[0] || '';

  // Trim the text for processing, but we'll reattach whitespace later
  const coreText = text.trim();

  // Ignore empty strings, whitespace, or single line breaks
  if (!coreText) return text;

  // Start the high-resolution stopwatch
  const startTime = performance.now();

  // Extract and replace protected content (like URLs) with placeholders to prevent the LLM from altering them
  let protectedText = coreText;
  const protectedTokens: string[] = [];

  // Create a unique placeholder token for each protected content match
  // (Note: just in case, we use the word "TOKENPLACEHOLDER" without its vowels as "TKNPLCHLDR" to prevent the LLM from accidentally translating the placeholder itself, which could happen if it were a real word. We have not seen this behavior happen with "TOKENPLACEHOLDER", but we want to be extra cautious.)
  const createProtectedToken = (index: number) => `TKNPLCHLDR${index}X`;

  const protectPatterns = (patterns: RegExp[]) => {
    for (const pattern of patterns) {
      protectedText = protectedText.replace(pattern, (match) => {
        protectedTokens.push(match);
        // Note: We use a purely alphanumeric placeholder to avoid any special characters that might confuse the LLM. The index ensures uniqueness for multiple URLs.
        return createProtectedToken(protectedTokens.length - 1);
      });
    }
  };

  protectPatterns(protectedPatternsBeforeGlossary);
  protectPatterns(protectedPartnerPatterns);

  // Protect glossary acronyms before translation, storing their target terms for restoration.
  // URLs, project names, and partner names take precedence; configured protected terms follow.
  let hasGlossaryMatch = false;
  for (const { pattern, target } of await loadGlossaryAcronyms(sourceLang, targetLang)) {
    protectedText = protectedText.replace(pattern, (_match, plural: string | undefined) => {
      hasGlossaryMatch = true;
      protectedTokens.push(plural && !target.endsWith('s') ? `${target}s` : target);
      return createProtectedToken(protectedTokens.length - 1);
    });
  }
  protectPatterns(protectedPatternsAfterGlossary);

  // Check if the text is only composed of protected content (e.g., URLs, hashtags, mentions), without additional text, and skip translation for such cases
  if (!hasGlossaryMatch && isOnlyProtectedContent(coreText)) {
    return text; // Return the original text as-is, including any leading/trailing whitespace
  }

  const sourceLangName = localeEnglishNames[sourceLang];
  const targetLangName = localeEnglishNames[targetLang];

  // Strict user prompt for TranslateGemma (with the two required line breaks)
  // (see prompt guide here: https://ollama.com/library/translategemma)
  // (Note: This prompt is straight from the TranslateGemma documentation, so we cannot really change it without risking the quality of the translation, since the model was trained with this prompt in mind.)
  const prompt = `You are a professional ${sourceLangName} (${sourceLang}) to ${targetLangName} (${targetLang}) translator. Your goal is to accurately convey the meaning and nuances of the original ${sourceLangName} text while adhering to ${targetLangName} grammar, vocabulary, and cultural sensitivities. Produce only the ${targetLangName} translation, without any additional explanations or commentary. Please translate the following ${sourceLangName} text into ${targetLangName}:


${protectedText}`;

  try {
    const response = await fetch(ollamaUrl.replace(/\/$/, '') + OLLAMA_GENERATE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: llmModel,
        prompt: prompt,
        stream: false,
        options: {
          temperature: 0.1, // Lower temperature for more deterministic translations
          top_k: 10, // Take only the top 10 most likely next words at each step, which helps reduce randomness
          top_p: 0.5 // Consider only the top 50% of the probability mass for the next word (this means, if option 1 has a probability of 0.3 and option 2 has a probability of 0.2, since their sum is 0.5, only those first two options are considered, and the rest are ignored), which also helps reduce randomness
        }
      }),
    });

    const data = await response.json();
    if (!data.response) throw new Error('No response from Ollama API');

    let translatedText = data.response.trim();

    // Restore the protected tokens (like URLs, project names, etc.) back into the translated text
    // Glossary placeholders contain target terms, and replaceAll also handles repeated placeholders.
    protectedTokens.forEach((token, index) => {
      translatedText = translatedText.replaceAll(createProtectedToken(index), () => token);
    });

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
    const endTime = performance.now();
    const duration = ((endTime - startTime) / 1000).toFixed(2);
    const textSnippet = MAX_SNIPPET_LENGTH > 0 && coreText.length > MAX_SNIPPET_LENGTH ? `${coreText.substring(0, MAX_SNIPPET_LENGTH)}...` : coreText;
    console.error(`❌ [${duration}s] Ollama translation error for: "${textSnippet}"`, error);
    return text; // Fallback: return original text if the request fails (it already includes original whitespace)
  }
}

// ============================================================
// Helpers
// ============================================================

async function loadGlossaryAcronyms(sourceLang: Locale, targetLang: Locale): Promise<{ pattern: RegExp; target: string }[]> {
  try {
    const csv = await fs.readFile(new URL('../../../../web/src/content/glossary.csv', import.meta.url), 'utf-8');
    const rows: string[][] = csvParse(csv, { bom: true, skip_empty_lines: true });
    const headers = rows[0];
    const sourceColumn = headers?.indexOf(`term_${sourceLang}`) ?? -1;
    const targetColumn = headers?.indexOf(`term_${targetLang}`) ?? -1;
    if (sourceColumn < 0 || targetColumn < 0) {
      throw new Error(`Missing glossary columns for ${sourceLang} or ${targetLang}`);
    }
    if (new Set(headers).size !== headers.length) {
      throw new Error('Duplicate glossary columns');
    }

    return rows.slice(1)
      .map(row => ({ source: row[sourceColumn].trim(), target: row[targetColumn].trim() }))
      // Only all-caps terms with at least one uppercase letter are eligible; ordinary words are left to the LLM.
      .filter(({ source, target }) => target && /\p{Lu}/u.test(source) && !/[\p{Ll}\p{Lt}]/u.test(source))
      .sort((a, b) => b.source.length - a.source.length)
      .map(({ source, target }) => ({
        // Unicode letter/number boundaries prevent matches inside words; capture only an optional lowercase plural s.
        pattern: new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(source)}(s)?(?![\\p{L}\\p{N}])`, 'gu'),
        target,
      }));
  } catch (error) {
    console.warn(`Glossary unavailable for ${sourceLang} to ${targetLang}; translating without acronym normalization.`, error);
    return [];
  }
}

// Generic function to determine if the text should be ignored by the LLM because it contains only protected content (like URLs, hashtags, or mentions) and no translatable text.
function isOnlyProtectedContent(text: string): boolean {
  let tempText = text;

  // We remove all protected patterns from the text
  for (const pattern of PROTECTED_PATTERNS) {
    tempText = tempText.replace(pattern, '');
  }

  // We trim the text to remove any leading or trailing whitespace
  tempText = tempText.trim();

  // If after removing URLs, hashtags and mentions, the text is empty
  // or only contains whitespace and isolated punctuation, we return true
  return tempText.length === 0 || /^[\s\p{P}]+$/u.test(tempText);
}
