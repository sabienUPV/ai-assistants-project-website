import { defineCollection } from 'astro:content';
import { file, glob } from 'astro/loaders';
import { parse as parseCsv } from 'csv-parse/sync';
import fs from 'node:fs';
import { locales, type Locale } from '@languages';
import { aiSolutionSchema } from '@schemas/ai-solutions';
import { getCsvParserOptions } from '@schemas/helpers';
import { courseSchema } from '@schemas/courses';
import { postSchema } from '@schemas/posts';
import { siteConfig } from '@site-config';

const contentBaseDir = '../admin/src/content';
const hasMarkdownFiles = (dir: string) =>
  fs.existsSync(dir) && fs.readdirSync(dir).some((file) => /\.(md|mdoc)$/.test(file));

export const siteCollections = locales.reduce((collections, locale) => {
  const postsDir = `${locale}/example-posts`;
  const coursesDir = `${locale}/example-courses`;
  const solutionsPath = `src/content/example-ai-solutions/ai-solutions_${locale}.csv`;
  collections[`posts_${locale}`] = defineCollection({
    loader: hasMarkdownFiles(`${contentBaseDir}/${postsDir}`)
      ? glob({
          pattern: `${postsDir}/*.{md,mdoc}`,
          base: contentBaseDir,
          generateId: ({ entry }) => entry.replace('/example-posts/', '/posts/').replace(/\.(md|mdoc)$/i, ''),
        })
      : async () => [],
    schema: postSchema,
  });
  collections[`courses_${locale}`] = defineCollection({
    loader: siteConfig.features.courses && hasMarkdownFiles(`${contentBaseDir}/${coursesDir}`)
      ? glob({
          pattern: `${coursesDir}/*.{md,mdoc}`,
          base: contentBaseDir,
          generateId: ({ entry }) => entry.replace('/example-courses/', '/courses/').replace(/\.(md|mdoc)$/i, ''),
        })
      : async () => [],
    schema: courseSchema,
  });
  collections[`ai-solutions_${locale}`] = defineCollection({
    loader: siteConfig.features.aiSolutions && fs.existsSync(solutionsPath)
      ? file(solutionsPath, {
          parser: (text) => parseCsv<Record<string, string>>(text, {
            skip_empty_lines: true,
            trim: true,
            ...getCsvParserOptions(aiSolutionSchema),
          }),
        })
      : async () => [],
    schema: aiSolutionSchema,
  });
  return collections;
}, {} as Record<`${'posts' | 'courses' | 'ai-solutions'}_${Locale}`, ReturnType<typeof defineCollection>>);
