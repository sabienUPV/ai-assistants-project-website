import type { Locale } from '@languages';

// Each listed locale's AI-solutions CSV is AI-translated. Remove a locale after
// the whole CSV has been human-reviewed; add it again after AI regeneration.
export const aiTranslatedLocales: readonly Locale[] = ['es', 'de', 'pt', 'it', 'hr', 'fr'];
