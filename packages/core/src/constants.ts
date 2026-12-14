import { siteConfig } from './site.config.js';

export const PROJECT_NAME = siteConfig.name;
export const PROJECT_SUBTITLE = siteConfig.subtitle;
export const PROJECT_NUMBER_EU = siteConfig.euProject?.grantNumber;

/**
 * Relative path to the social preview image for social media sharing (place it in the public/ folder)
 */
export const SEO_IMAGE = siteConfig.seoImage;

/**
 * Theme color, set as the primary color for the website, used in the "theme-color" meta tag for the address bar color on mobile devices
 */
export const THEME_COLOR = siteConfig.themeColor;

/**
 * This is the same as {@link PROJECT_NAME} but with spaces for screen readers to read it correctly
 */
export const PROJECT_NAME_FOR_SCREEN_READERS = siteConfig.nameForScreenReaders;

export const COPYRIGHT_YEARS = siteConfig.copyrightYears; // Update with the actual year(s) of the project

export const CONTACT_EMAIL = siteConfig.contactEmail;

// Social media links for the project
export const SOCIAL_LINKS = siteConfig.socialLinks;

// AI / LLM related constants
// Note: If AI_LLM_API_URL is set to null, it indicates that the actual API URL for the AI/LLM service is not available or not provided. In such cases, the application should handle this gracefully, possibly by disabling features that rely on the AI/LLM service or providing alternative functionality.
export const AI_LLM_API_URL = siteConfig.aiLlmApiUrl ?? null; // Set to the actual API URL if available, otherwise null

// Info for the Imprint ("Aviso Legal" in Spanish)

// Coordinator: Info IAT
export const IAT_NAME = siteConfig.euProject?.coordinator.name;
export const IAT_ADDRESS = siteConfig.euProject?.coordinator.address;
export const IAT_EMAIL = siteConfig.euProject?.coordinator.email;
export const IAT_LEGAL_REP = siteConfig.euProject?.coordinator.legalRepresentative;

// Coordinator: Info main university from IAT (Westfälische Hochschule)
export const WH_NAME = siteConfig.euProject?.hostInstitution.name;
export const WH_ADDRESS = siteConfig.euProject?.hostInstitution.address;
export const WH_PHONE = siteConfig.euProject?.hostInstitution.phone;
export const WH_EMAIL = siteConfig.euProject?.hostInstitution.email;
export const WH_VAT = siteConfig.euProject?.hostInstitution.vatNumber;
export const WH_LEGAL_REP = siteConfig.euProject?.hostInstitution.legalRepresentative;

export const TECH_PROVIDER_NAME = siteConfig.techProvider.name;
export const getTechProviderUrlForLocale = siteConfig.techProvider.urlForLocale;


// List of protected terms to be preserved during translation, to avoid altering them in the translated text. This is important for proper nouns, organization names, and other specific terms that should remain unchanged across languages.
export const PROTECTED_TERMS: string[] = siteConfig.protectedTerms ?? [];

export const TRANSLATION_DOMAIN_GUIDELINES = siteConfig.translationDomainGuidelines ?? '';

// List of partner names (and all their variations) to be preserved during translation, to avoid altering them in the translated text. This is important for proper nouns, organization names, and other specific terms that should remain unchanged across languages.
// Note: This is used for the LLM translation process to ensure that these names are not modified or mistranslated, which could lead to confusion or misrepresentation of the project and its partners.
export const PARTNER_NAMES = siteConfig.partners?.flatMap((partner) => partner.protectedNames) ?? [];