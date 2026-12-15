import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import fs from 'node:fs';
import { locales, type Locale } from '@languages';
import { aiSolutionSchema } from '@schemas/ai-solutions';
import { courseSchema } from '@schemas/courses';
import { postSchema } from '@schemas/posts';
import { siteConfig } from '@site-config';

const contentBaseDir = '../admin/src/content';
const hasMarkdownFiles = (dir: string) =>
  fs.existsSync(dir) && fs.readdirSync(dir).some((file) => /\.(md|mdoc)$/.test(file));

export const siteCollections = locales.reduce((collections, locale) => {
  const postsDir = `${locale}/example-posts`;
  const coursesDir = `${locale}/example-courses`;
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
    loader: async () => [],
    schema: aiSolutionSchema,
  });
  return collections;
}, {} as Record<`${'posts' | 'courses' | 'ai-solutions'}_${Locale}`, ReturnType<typeof defineCollection>>);
