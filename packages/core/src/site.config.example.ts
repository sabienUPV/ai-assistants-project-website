import { defineSiteConfig } from './types/site.ts';

export type { SiteConfig, SiteConfigInput, SiteLegalEntity, SiteNavItem, SitePartner } from './types/site.ts';

export const siteConfig = defineSiteConfig({
  name: 'SABIEN Astro Template',
  subtitle: 'Multilingual Static Website & Markdoc CMS',
  nameForScreenReaders: 'SABIEN Astro Template',
  themeColor: '#24527a',
  copyrightYears: '2026',
  contactEmail: 'contact@example.org',
  socialLinks: {},
  legal: {
    name: 'Example organization',
    address: 'Example address',
    email: 'contact@example.org',
    legalRepresentative: 'Example representative',
  },
  navigation: [
    { path: '', hash: 'top', labelKey: 'nav_home' },
    { path: 'courses', labelKey: 'nav_courses' },
    { path: 'blog', labelKey: 'showcase_blog' },
    { path: 'glossary', labelKey: 'showcase_glossary' },
    { path: 'ai-solutions', labelKey: 'nav_ai_solutions' },
  ],
  features: {
    courses: true,
    glossary: true,
    easyRead: true,
    aiSolutions: true,
    // Enable these only when the corresponding content and services are configured.
    arasaac: false,
    analytics: false,
  },
});
