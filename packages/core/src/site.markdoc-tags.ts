import type { AstroMarkdocConfig } from '@astrojs/markdoc/config';
import type { SiteMarkdocTagAttributes } from './site-markdoc-contract.js';

export const siteMarkdocTagAttributes: SiteMarkdocTagAttributes = {};
export const siteMarkdocTags = {} satisfies NonNullable<AstroMarkdocConfig['tags']>;

export function getSiteMarkdocTags(_fromProject: 'web' | 'admin' = 'web'): NonNullable<AstroMarkdocConfig['tags']> {
  return siteMarkdocTags;
}
