import { defineCollection } from 'astro:content';
import { z } from 'astro/zod';
import { glob } from 'astro/loaders';

import fs from 'node:fs';

import { postSchema } from '@schemas/posts';
import { courseSchema } from '@schemas/courses';
import { siteConfig } from '@site-config';
import { siteCollections } from './site.collections';
import { mergedCsvLoader } from './utils/mergedCsvLoader';

// 1. Import the supported languages and their types
// from a single source of truth
import { locales } from '@languages';
import type { Locale } from '@languages';

// 2. Dynamically create the shape for the translations
// We want: { en: z.string(), es: z.string(), ... }
const langFields = locales.reduce((acc, locale) => {
  acc[locale] = z.string();
  return acc;
}, {} as Record<Locale, z.ZodString>);

const i18n = defineCollection({
  loader: mergedCsvLoader('src/content/translations.csv', 'src/content/site.translations.csv'),
  schema: z.object({
    id: z.string(),
    ...langFields, // Spread the dynamic language fields into the schema
  }).strict(), // Ensure no extra fields are present
});

// 3. Dynamically create the shape for the glossary
const glossaryFields = locales.reduce((acc, locale) => {
  acc[`term_${locale}`] = z.string();
  acc[`def_${locale}`] = z.string();
  return acc;
}, {} as Record<`term_${Locale}` | `def_${Locale}`, z.ZodString>);

const glossary = defineCollection({
  loader: siteConfig.features.glossary
    ? mergedCsvLoader('src/content/glossary.csv', 'src/content/site.glossary.csv')
    : async () => [],
  schema: z.object({
    id: z.string(),
    ...glossaryFields, // Spread the dynamic language fields into the schema
  }),
});

// Helper function to check if a directory contains any Markdown or Markdoc files
function hasMarkdownFiles(dirPath: string): boolean {
  if (!fs.existsSync(dirPath)) return false;
  return fs.readdirSync(dirPath).some((file) => /\.(md|mdoc)$/.test(file));
}

// Content base directory, relative to the web package
const contentBaseDir = '../admin/src/content'

// Create one posts_<locale> collection for each supported locale
const posts = locales.reduce((acc, locale) => {
  const relativeDir = `${locale}/posts`, dir = `${contentBaseDir}/${relativeDir}`;
  acc[`posts_${locale}`] = defineCollection({
    // Load all .md and .mdoc files in the locale-specific posts directory
    loader: hasMarkdownFiles(dir)
      ? glob({ pattern: `${relativeDir}/*.{md,mdoc}`, base: contentBaseDir })
      : async () => [], // Return an empty array if no Markdown files are found
    // Type-check frontmatter using the shared postSchema from core
    schema: postSchema,
  });
  return acc;
}, {} as Record<`posts_${Locale}`, ReturnType<typeof defineCollection>>); // Type assertion for strict typing

// Create one courses_<locale> collection for each supported locale
const courses = locales.reduce((acc, locale) => {
  const relativeDir = `${locale}/courses`, dir = `${contentBaseDir}/${relativeDir}`;
  acc[`courses_${locale}`] = defineCollection({
    // Load all .md and .mdoc files in the locale-specific courses directory
    loader: siteConfig.features.courses && hasMarkdownFiles(dir)
      ? glob({ pattern: `${relativeDir}/*.{md,mdoc}`, base: contentBaseDir })
      : async () => [], // Return an empty array when courses are disabled or no Markdown files are found
    // Type-check frontmatter using the shared courseSchema from core
    schema: courseSchema,
  });
  return acc;
}, {} as Record<`courses_${Locale}`, ReturnType<typeof defineCollection>>); // Type assertion for strict typing

// Export the created collections for use in the Astro project
export const collections = { i18n, glossary, ...posts, ...courses, ...siteCollections };