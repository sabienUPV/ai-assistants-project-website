export interface SitePartner {
  name: string;
  url: string;
  logo: string;
  countryKey: string;
  roleKey?: string;
  protectedNames: string[];
}

export interface SiteLegalEntity {
  name: string;
  address: string;
  email: string;
  legalRepresentative: string;
  phone?: string;
  vatNumber?: string;
}

export interface SiteNavItem {
  /** Locale-relative route path (e.g., '', 'blog', 'courses'). */
  path?: string;
  /** Optional anchor hash without '#' (e.g., 'top', 'objectives', 'contact'). */
  hash?: string;
  /** Translation key resolved via Astro.locals.t(labelKey). */
  labelKey?: string;
  /** Literal fallback label when no translation key is used (e.g., 'Blog'). */
  label?: string;
  /** Optional visibility flag; defaults to true when omitted. */
  enabled?: boolean;
}

export interface SiteConfig {
  name: string;
  nameSegments?: string[];
  subtitle: string;
  nameForScreenReaders: string;
  seoImage: string;
  themeColor: string;
  copyrightYears: string;
  contactEmail: string;
  socialLinks: Record<string, string>;
  techProvider: {
    name: string;
    urlForLocale: (locale: string) => string;
  };
  legal: SiteLegalEntity;
  euProject?: {
    grantNumber: string;
    coordinator: SiteLegalEntity;
    hostInstitution: SiteLegalEntity;
  };
  aiLlmApiUrl?: string;
  protectedTerms?: string[];
  translationDomainGuidelines?: string;
  keystaticCloudProject?: string;
  analyticsUrl?: string;
  brandLogo?: string;
  partners?: SitePartner[];
  navigation: SiteNavItem[];
  features: {
    easyRead: boolean;
    arasaac: boolean;
    courses: boolean;
    aiSolutions: boolean;
    glossary: boolean;
    analytics: boolean;
  };
}

export type SiteConfigInput = Omit<SiteConfig, 'seoImage' | 'techProvider' | 'features' | 'navigation'> &
  Partial<Pick<SiteConfig, 'seoImage' | 'techProvider' | 'navigation'>> & {
    features?: Partial<SiteConfig['features']>;
  };

const defaultFeatures: SiteConfig['features'] = {
  easyRead: false,
  arasaac: false,
  courses: false,
  aiSolutions: false,
  glossary: false,
  analytics: false,
};

export function defineSiteConfig(input: SiteConfigInput): SiteConfig {
  return {
    ...input,
    seoImage: input.seoImage ?? 'social-preview.png',
    techProvider: input.techProvider ?? {
      name: 'ITACA-SABIEN, UPV',
      urlForLocale: (locale: string) =>
        `https://www.sabien.upv.es/${locale.toLowerCase() === 'es' ? '' : 'en/'}`,
    },
    features: {
      ...defaultFeatures,
      ...input.features,
    },
    navigation: input.navigation ?? [],
  };
}
