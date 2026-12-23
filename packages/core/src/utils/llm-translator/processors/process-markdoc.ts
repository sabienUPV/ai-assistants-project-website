import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import matter from 'gray-matter';
import Markdoc, { type Node as MarkdocNode } from '@markdoc/markdoc';
import { performance } from 'node:perf_hooks';
import { z } from 'astro/zod';

import { localeEnglishNames, type Locale } from '@languages';
import { writeFileAtomically } from '../atomic-write.js';
import { resolveTranslationConfig } from '../config.js';
import { formatDuration, preview, previewPair } from '../logging.js';
import {
  translateText,
  containsAnyLetterOrNumberRegex,
  type TranslateOptions,
} from '../translator.js';

// Keys in the YAML frontmatter that should be translated
const keysToTranslate = ['title', 'description'];

const checkpointSchema = z.object({
  version: z.literal(1),
  fingerprint: z.string(),
  items: z.array(z.object({
    source: z.string(),
    context: z.string().optional(),
    translation: z.string(),
  })),
});

// Human-readable tag attributes. Anything not listed (paths, links, colors, dates, enums) is preserved.
const translatableTagAttributes: Record<string, string[]> = {
  heroCarousel: ['ariaLabel'],
  heroSlide: ['imageAlt', 'logoAlt', 'eyebrow', 'title', 'subtitle', 'ctaLabel', 'secondaryCtaLabel'],
};

type TranslateUnit = (text: string, context?: string) => Promise<string>;

// ============================================================
// Public API
// ============================================================

/**
 * Core function to parse, translate, and rebuild a `.mdoc` (Markdoc) file.
 *
 * This is the Markdoc-specific processing logic that was formerly the
 * `processDocument` function in the admin package.
 */
export async function processMarkdocDocument(
  inputPath: string,
  outputPath: string,
  sourceLang: Locale,
  targetLang: Locale,
  options: TranslateOptions & { overwrite?: boolean } = {},
): Promise<void> {
  const fileStart = performance.now();
  console.log(`\n📄 Processing: ${path.basename(inputPath)} -> Target: ${targetLang.toUpperCase()} (${localeEnglishNames[targetLang]})`);

  // 1. Read the original file
  const rawFile = await fs.readFile(inputPath, 'utf-8');
  options.signal?.throwIfAborted();
  const config = resolveTranslationConfig(options);
  const fingerprint = createHash('sha256').update(JSON.stringify([
    rawFile, sourceLang, targetLang, config.mode, config.endpoint, config.model, options.context,
  ])).digest('hex');
  const checkpointPath = `${outputPath}.translation-checkpoint.json`;
  let checkpoint: z.infer<typeof checkpointSchema> = { version: 1, fingerprint, items: [] };
  let saved: string | undefined;
  if (options.overwrite) {
    await fs.rm(checkpointPath, { force: true });
    console.log('Starting Markdoc from the first segment (--overwrite discards checkpoint progress).');
  } else {
    try {
      saved = await fs.readFile(checkpointPath, 'utf-8');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  if (saved !== undefined) {
    let data: unknown;
    try {
      data = JSON.parse(saved);
    } catch (error) {
      throw new Error(`Invalid Markdoc checkpoint ${checkpointPath}; remove it to restart.`, { cause: error });
    }
    const parsed = checkpointSchema.safeParse(data);
    if (!parsed.success || parsed.data.fingerprint !== fingerprint) {
      throw new Error(`Markdoc checkpoint ${checkpointPath} is invalid or does not match the source or translation settings; remove it to restart.`);
    }
    checkpoint = parsed.data;
    console.log(`Resuming Markdoc with ${checkpoint.items.length} completed translation units.`);
  } else if (!options.overwrite) {
    console.log('Starting Markdoc from the first segment (no checkpoint).');
  }
  const { data: frontmatter, content: mdocContent } = matter(rawFile);
  const documentContext = keysToTranslate
    .filter(key => typeof frontmatter[key] === 'string' && frontmatter[key].trim())
    .map(key => `${key}: ${frontmatter[key]}`)
    .join('\n');
  let cursor = 0;
  const translate: TranslateUnit = async (text, context) => {
    const segmentStart = performance.now();
    options.signal?.throwIfAborted();
    const previous = checkpoint.items[cursor];
    if (previous) {
      if (previous.source !== text || previous.context !== context) {
        throw new Error(`Markdoc checkpoint ${checkpointPath} does not match document traversal; remove it to restart.`);
      }
      cursor++;
      console.log(`   ⏭️ Skipped segment (checkpoint; ${formatDuration(segmentStart)}): ${previewPair(text, previous.translation)}`);
      return previous.translation;
    }
    const translationContext = [options.context, documentContext, context].filter(Boolean).join('\n');
    const translation = await translateText(text, sourceLang, targetLang, {
      ...options,
      context: translationContext || undefined,
    });
    checkpoint.items.push({ source: text, context, translation });
    await writeFileAtomically(checkpointPath, JSON.stringify(checkpoint));
    cursor++;
    return translation;
  };

  // 3. Translate specific Frontmatter values
  console.log('🔄 Translating YAML Frontmatter...');
  const translatedFrontmatter = { ...frontmatter };

  for (const key of keysToTranslate) {
    if (translatedFrontmatter[key]) {
      translatedFrontmatter[key] = await translate(translatedFrontmatter[key], `Markdoc frontmatter: ${key}`);
    }
  }

  // 3.5 Mark the document as AI-generated (aiGenerated: true), since this script translates the content through an LLM (AI).
  translatedFrontmatter['aiGenerated'] = true;

  // 4. Parse the body into an Abstract Syntax Tree (AST)
  console.log('🌳 Generating Markdoc AST...');
  const ast = Markdoc.parse(mdocContent);

  console.log('🤖 Sending block nodes to LLM...');

  // 5. Recursively process the AST nodes, translating text and safe blocks
  await processNode(ast, translate, options);
  if (cursor !== checkpoint.items.length) {
    throw new Error(`Markdoc checkpoint ${checkpointPath} has extra translation units; remove it to restart.`);
  }

  console.log('🏗️ Rebuilding the document...');
  // Markdoc.format() converts the mutated AST back to a markdown string
  const translatedMdocContent = Markdoc.format(ast);

  // Re-attach the translated YAML Frontmatter to the top
  const finalFileContent = matter.stringify(translatedMdocContent, translatedFrontmatter);

  // 7. Save the output file to the localized directory
  options.signal?.throwIfAborted();
  await writeFileAtomically(outputPath, finalFileContent);
  await fs.rm(checkpointPath, { force: true });

  console.log(`✅ Finished ${targetLang.toUpperCase()} (${localeEnglishNames[targetLang]}) for ${path.basename(inputPath)} in ${formatDuration(fileStart)}; saved to ${outputPath}`);
}

// ============================================================
// Internal Helpers — AST Traversal
// ============================================================

// Helper function to get both slots and children of a Markdoc node, since some nodes may have content in either or both.
// Note: logic for processing both slots and children in for loop comes directly from the Markdoc Node class's walk() method, which yields all child nodes in both slots and children arrays, with added null checks just in case
function getSlotsAndChildren(node: MarkdocNode): MarkdocNode[] {
  const slots = node.slots ? Object.values(node.slots) : [];
  const children = node.children || [];
  return [...slots, ...children];
}

async function processNode(node: MarkdocNode, translate: TranslateUnit, options: TranslateOptions): Promise<void> {
  const nodeStart = performance.now();
  options.signal?.throwIfAborted();
  // Special case: If the node is a "tag" type with the custom name "notranslate", we skip translating this node and all its children, since it's explicitly marked to be ignored by the LLM translation process.
  if (node.type === 'tag' && node.tag === 'notranslate') {
    console.log(`   ⏭️ Skipped {% notranslate %} tag and its children` +
      (node.location ? ` at line ${node.location.start.line}` : '') + ` (${formatDuration(nodeStart)})`);
    return;
  }

  if (node.type === 'tag' && node.tag === 'textInput' && typeof node.attributes.label === 'string'
      && containsAnyLetterOrNumberRegex.test(node.attributes.label)) {
    node.attributes.label = await translate(node.attributes.label, 'Markdoc text input label');
  }
  if (node.type === 'tag' && node.tag === 'answer' && typeof node.attributes.explanation === 'string'
      && containsAnyLetterOrNumberRegex.test(node.attributes.explanation)) {
    node.attributes.explanation = await translate(node.attributes.explanation, 'Markdoc quiz answer explanation');
  }

  if (node.type === 'tag' && node.tag === 'bibliography' && typeof node.attributes.title === 'string'
      && containsAnyLetterOrNumberRegex.test(node.attributes.title)) {
    node.attributes.title = await translate(node.attributes.title, 'Markdoc bibliography title');
  }

  if (node.type === 'tag' && node.tag) {
    for (const name of translatableTagAttributes[node.tag] ?? []) {
      const value = node.attributes[name];
      if (typeof value === 'string' && containsAnyLetterOrNumberRegex.test(value)) {
        node.attributes[name] = await translate(value, `Markdoc ${node.tag} ${name}`);
      }
    }
  }

  // First, check if the node is a safe block node (like a paragraph or heading) that can be translated as a whole
  if (isSafeMarkdownBlockNode(node)) {
    await processSafeMarkdownBlockNode(node, translate);
    return;
  }

  // If the node is not a safe block, we check if it's a text node that can be translated individually
  if (isTextNode(node)) {
    await processTextNode(node, translate, options.context);
    return;
  }

  // If the node is neither a safe block nor a text node, we recursively process its slots and children (if any)
  const childNodes = getSlotsAndChildren(node);
  for (const child of childNodes) {
    await processNode(child, translate, options);
  }
}

// Safe nodes for flattening and translating entire blocks (like paragraphs and headings) without risking the loss of inline formatting or Markdoc components.
const safeMarkdownBlockTypes = ['paragraph', 'heading'];
function isSafeMarkdownBlockNode(node: MarkdocNode): boolean {
  return safeMarkdownBlockTypes.includes(node.type) // Ensure the node is a recognized safe block type
    && !containsUnsafeNode(node) // Ensure the node does not contain any custom tags (like {% flag country="eu" /%});
}

// Recursive search for unsafe nodes such as custom tags, links, images, and code blocks.
// We consider these nodes "unsafe" because the LLM may not understand them and could potentially remove or alter them during translation, which would break the document's structure or meaning.
const unsafeNodeTypes: MarkdocNode['type'][] = ['tag', 'link', 'image', 'code'];
function containsUnsafeNode(node: MarkdocNode): boolean {
  if (unsafeNodeTypes.includes(node.type)) return true;
  return getSlotsAndChildren(node).some(child => containsUnsafeNode(child));
}

async function processSafeMarkdownBlockNode(node: MarkdocNode, translate: TranslateUnit): Promise<void> {
  const segmentStart = performance.now();
  // Convert the sub-tree to Markdown (preserving **bold**, _italics_, etc.)
  const rawMarkdown = Markdoc.format(node).trim();

  if (!containsAnyLetterOrNumberRegex.test(rawMarkdown)) {
    if (rawMarkdown) console.log(`   ⏭️ Skipped segment (no translatable text; ${formatDuration(segmentStart)}): ${JSON.stringify(preview(rawMarkdown))}`);
    return;
  }

  const translatedMarkdown = await translate(rawMarkdown, `Markdoc ${node.type}`);

  // Parse the translated markdown back into a sub-tree AST
  const translatedAst = Markdoc.parse(translatedMarkdown);

  // Markdoc.parse() returns Document -> Paragraph/Heading -> [inline children]
  // We replace the children of the original node with the new translated children
  if (translatedAst.children.length > 0) {
    node.children = translatedAst.children[0].children;
  }
}

function isTextNode(node: MarkdocNode): boolean {
  return node.type === 'text' && typeof node.attributes.content === 'string';
}
async function processTextNode(node: MarkdocNode, translate: TranslateUnit, context?: string): Promise<void> {
  const segmentStart = performance.now();
  const originalText = node.attributes.content;

  if (!containsAnyLetterOrNumberRegex.test(originalText)) {
    if (originalText.trim()) console.log(`   ⏭️ Skipped segment (no translatable text; ${formatDuration(segmentStart)}): ${JSON.stringify(preview(originalText))}`);
    return;
  }

  const translatedText = await translate(originalText, context);

  // Update the node's content with the translated text
  node.attributes.content = translatedText;
}
