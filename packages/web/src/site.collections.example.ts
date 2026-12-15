import { defineCollection } from 'astro:content';
import { locales, type Locale } from '@languages';
import { aiSolutionSchema } from '@schemas/ai-solutions';

// Keep the collection names available to shared routes even when the feature is disabled.
export const siteCollections = locales.reduce((collections, locale) => {
  collections[`ai-solutions_${locale}`] = defineCollection({
    loader: async () => [],
    schema: aiSolutionSchema,
  });
  return collections;
}, {} as Record<`ai-solutions_${Locale}`, ReturnType<typeof defineCollection>>);
