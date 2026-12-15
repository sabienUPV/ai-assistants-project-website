import { defineSiteConfig } from './types/site.js';

export type { SiteConfig, SiteConfigInput, SiteLegalEntity, SiteNavItem, SitePartner } from './types/site.js';

export const siteConfig = defineSiteConfig({
  name: 'Example site',
  subtitle: 'A new site',
  nameForScreenReaders: 'Example site',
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
    { path: 'blog', label: 'Blog' },
  ],
});
