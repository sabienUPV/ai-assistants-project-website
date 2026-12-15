import { defineCollection } from 'astro:content';
import { file } from 'astro/loaders';
import { parse as parseCsv } from 'csv-parse/sync';
import fs from 'node:fs';

import { locales, type Locale } from '@languages';
import { aiSolutionSchema } from '@schemas/ai-solutions';
import { getCsvParserOptions } from '@schemas/helpers';
import { siteConfig } from '@site-config';

export const siteCollections = locales.reduce((collections, locale) => {
  const csvPath = `src/content/ai-solutions/ai-solutions_${locale}.csv`;
  collections[`ai-solutions_${locale}`] = defineCollection({
    loader: siteConfig.features.aiSolutions && fs.existsSync(csvPath)
      ? file(csvPath, {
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
}, {} as Record<`ai-solutions_${Locale}`, ReturnType<typeof defineCollection>>);
