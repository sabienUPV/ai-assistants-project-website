// @ts-check
import { defineMarkdocConfig } from '@astrojs/markdoc/config';
import { getMarkdocTags } from '../core/src/markdoc-tags.ts';
import { getSiteMarkdocTags } from '../core/src/site.markdoc-tags.ts';

export default defineMarkdocConfig({
  tags: {
    ...getMarkdocTags('admin'),
    ...getSiteMarkdocTags('admin'),
  }
});