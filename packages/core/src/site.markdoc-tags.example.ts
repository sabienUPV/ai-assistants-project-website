import type { AstroMarkdocConfig } from '@astrojs/markdoc/config';
import type { MarkdocTagDefinition } from './markdoc-tags.js';

export const siteMarkdocTagAttributes = {} satisfies Record<string, MarkdocTagDefinition>;
export const siteMarkdocTags = {} satisfies NonNullable<AstroMarkdocConfig['tags']>;

export function getSiteMarkdocTags(): NonNullable<AstroMarkdocConfig['tags']> {
  return siteMarkdocTags;
}
