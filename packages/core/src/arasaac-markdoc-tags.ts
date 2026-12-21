import { component, type AstroMarkdocConfig } from '@astrojs/markdoc/config';
import { siteConfig } from './site.config.ts';
import type { TagAttributes, MarkdocTagDefinition } from './markdoc-tags.ts';

type Project = 'web' | 'admin';

export type ArasaacSchema = {
  /**
   * The ID of the pictogram from the ARASAAC website URL (e.g., '39705'). [How to find the ID: Go to https://arasaac.org/pictograms/search, search for the pictogram you want, click on it, and look at the URL in your browser. Example: For https://arasaac.org/pictograms/en/39705/AI, '39705' is the ID you need to use]
   */
  id: string;
  /**
   * Alternative text for accessibility (e.g., 'AI brain pictogram').
   */
  alt: string;
  /**
   * The width and height of the pictogram in pixels (default: 300) (min: 1, max: 2500).
   */
  size?: number;
};

const arasaacTag = {
  description: "Render an ARASAAC pictogram dynamically from its catalog ID, with accessible alternative text.",
  attributes: {
    id: {
      type: String,
      required: true,
      description: "The ID of the pictogram from the ARASAAC website URL (e.g., '39705'). [How to find the ID: Go to https://arasaac.org/pictograms/search, search for the pictogram you want, click on it, and look at the URL in your browser. Example: For https://arasaac.org/pictograms/en/39705/AI, '39705' is the ID you need to use]",
    },
    alt: {
      type: String,
      required: true,
      description: "Alternative text for accessibility (e.g., 'AI brain pictogram').",
    },
    size: {
      type: Number,
      description: "The width and height of the pictogram in pixels.",
      default: 300,
      validate: (value: number) => {
        if (value <= 0 || value > 2500) {
          return [{
            id: 'invalid-arasaac-size',
            level: 'error',
            message: 'Size must be between 1 and 2500 pixels.',
          }];
        }
        return []; // An empty array means no validation errors
      },
    },
  } satisfies TagAttributes<ArasaacSchema>,
} satisfies MarkdocTagDefinition;

export const siteMarkdocTagAttributes = {
  arasaac: arasaacTag,
} satisfies Record<string, MarkdocTagDefinition>;

export function getSiteMarkdocTags(fromProject: Project = 'web'): AstroMarkdocConfig['tags'] {
  if (!siteConfig.features.arasaac) return {};

  const pathPrefix = fromProject === 'web' ? './' : '../web/';
  return {
    arasaac: {
      ...arasaacTag,
      render: component(`${pathPrefix}src/components/markdoc/shared/ArasaacPictogram.astro`),
    },
  };
}
