import { defineSiteConfig } from './types/site.ts';
import type { SiteConfig, SiteLegalEntity, SitePartner } from './types/site.ts';

export type { SiteConfig, SiteConfigInput, SiteLegalEntity, SiteNavItem, SitePartner } from './types/site.ts';

const partners: SitePartner[] = [
  {
    name: 'IAT',
    url: 'https://www.iat.eu',
    logo: 'partners/iat_logo.png',
    countryKey: 'country_germany',
    roleKey: 'role_coordinator',
    protectedNames: [
      'Institute Work and Technology',
      'Westphalian University of Applied Sciences',
      'Institut für Arbeit und Technik',
      'IAT',
    ],
  },
  {
    name: 'AIAS',
    url: 'https://www.aiasbo.it/',
    logo: 'partners/Logo AIAS-ETS.png',
    countryKey: 'country_italy',
    protectedNames: ['AIAS Bologna ETS', 'AIAS Bologna', 'AIAS'],
  },
  {
    name: 'CECD',
    url: 'https://www.cecd.pt/',
    logo: 'partners/CECD_institucional-horizontal-300x99.png',
    countryKey: 'country_portugal',
    protectedNames: ['CECD Mira Sintra', 'CECD'],
  },
  {
    name: 'INESC-ID',
    url: 'https://www.inesc-id.pt',
    logo: 'partners/INESC-ID-logo_01.png',
    countryKey: 'country_portugal',
    protectedNames: ['INESC-ID Lisboa', 'INESC-ID'],
  },
  {
    name: 'UPV',
    url: 'https://www.upv.es',
    logo: 'partners/logo_UPV_150.png',
    countryKey: 'country_spain',
    protectedNames: ['Universitat Politècnica de València', 'UPV'],
  },
  {
    name: 'Amica',
    url: 'https://www.amica.es',
    logo: 'partners/Amica-Logo.png',
    countryKey: 'country_spain',
    protectedNames: ['Fundación Amica', 'Amica'],
  },
  {
    name: 'ARFIE',
    url: 'https://www.arfie.info/',
    logo: 'partners/logo_ARFIE.png',
    countryKey: 'country_belgium',
    protectedNames: ['ARFIE Network', 'ARFIE'],
  },
  {
    name: 'HURT',
    url: 'https://www.hurt.hr',
    logo: 'partners/logo_hurt_350.jpg',
    countryKey: 'country_croatia',
    protectedNames: ['HURT'],
  },
];

const features: SiteConfig['features'] = {
  easyRead: true,
  arasaac: true,
  courses: true,
  aiSolutions: true,
  glossary: true,
  analytics: true,
};

const coordinator: SiteLegalEntity = {
  name: 'Institut Arbeit und Technik',
  address: 'Munscheidstraße 14, 45886 Gelsenkirchen, Deutschland',
  email: 'info@iat.eu',
  legalRepresentative: 'Prof. Dr. Stefan Gärtner, geschäftsführender Direktor',
};

const hostInstitution: SiteLegalEntity = {
  name: 'Westfälische Hochschule Gelsenkirchen Bocholt Recklinghausen',
  address: 'Neidenburger Straße 43, D-45897 Gelsenkirchen, Deutschland',
  email: 'info@w-hs.de',
  legalRepresentative: 'Prof. Dr. Bernd Kriegesmann, President',
  phone: '+49 (0) 209-9596-0',
  vatNumber: 'DE 811 358 679',
};

export const siteConfig = defineSiteConfig({
  name: 'AI-ASSISTANTS 4PID',
  nameSegments: ['AI', '-', 'ASSISTANTS 4PID'],
  subtitle: 'AI-Assisted Solutions for Enhancing the Independent Living of Persons with Intellectual Disabilities',
  nameForScreenReaders: 'A I Assistants For P I D',
  themeColor: '#3BA6BC',
  copyrightYears: '2026',
  contactEmail: 'ai4pid@upv.es',
  techProvider: {
    name: 'ITACA-SABIEN, UPV',
    urlForLocale: (locale: string) =>
      `https://www.sabien.upv.es/${locale.toLowerCase() === 'es' ? '' : 'en/'}`,
  },
  socialLinks: {
    linkedin: 'https://www.linkedin.com/company/AI-Assistants4pid',
    github: 'https://github.com/sabienUPV/ai-assistants-project-website',
  },
  legal: coordinator,
  euProject: {
    grantNumber: '2025-1-DE02-KA220-ADU-000360510',
    coordinator,
    hostInstitution,
  },
  protectedTerms: [
    'Magic ToDo',
    'Voiceitt',
    'Seeing AI',
    'Tiimo',
    'Speechify',
    'Fair Text',
    'VoiceOver',
    'Voice Control',
  ],
  translationDomainGuidelines:
    'Preserve the distinction between AI assistants, AI tools, and AI. Use clear, simple wording when the source or context indicates Easy Read content.',
  keystaticCloudProject: 'ai-assistants-4-pid/ai4pid-web',
  analyticsUrl: 'https://community.ai4pid.eu/api-visits.php',
  brandLogo: 'LOGO_AI-ASSISTANTS_NO-TEXT.svg',
  partners,
  features,
  navigation: [
    { path: '', hash: 'top', labelKey: 'nav_home' },
    { path: '', hash: 'objectives', labelKey: 'nav_objectives' },
    { path: '', hash: 'partners', labelKey: 'nav_partners', enabled: Boolean(partners?.length) },
    { path: '', hash: 'contact', labelKey: 'nav_contact' },
    { path: '', hash: 'resources', labelKey: 'nav_resources' },
    { path: 'blog', label: 'Blog' }, // "Blog" is a proper noun and is commonly left untranslated in many languages, so we can keep it as "Blog" across all locales for better recognition
    { path: 'courses', labelKey: 'nav_courses', enabled: features.courses },
    { path: 'ai-solutions', labelKey: 'nav_ai_solutions', enabled: features.aiSolutions },
  ],
});
