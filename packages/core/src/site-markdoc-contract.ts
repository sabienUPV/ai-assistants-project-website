import type { MarkdocTagDefinition } from './markdoc-tags.js';

type ArasaacTag = MarkdocTagDefinition & {
  description: string;
  attributes: {
    id: { description: string };
    size: { default: number };
  };
};

export type SiteMarkdocTagAttributes = Record<string, MarkdocTagDefinition> & { arasaac?: ArasaacTag };
