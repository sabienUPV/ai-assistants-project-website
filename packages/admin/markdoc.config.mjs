// @ts-check
import { defineMarkdocConfig } from '@astrojs/markdoc/config';
import { getMarkdocTags } from '@markdoc-tags';
import { getSiteMarkdocTags } from '@site-markdoc-tags';

export default defineMarkdocConfig({
  tags: {
    ...getMarkdocTags('admin'),
    ...getSiteMarkdocTags('admin'),
  }
});