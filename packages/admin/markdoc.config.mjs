// @ts-check
import { defineMarkdocConfig } from '@astrojs/markdoc/config';
import { getMarkdocTags } from '@sabien-astro-template/core/markdoc-tags';
import { getSiteMarkdocTags } from '@sabien-astro-template/core/site-markdoc-tags';

export default defineMarkdocConfig({
  tags: {
    ...getMarkdocTags('admin'),
    ...getSiteMarkdocTags('admin'),
  }
});