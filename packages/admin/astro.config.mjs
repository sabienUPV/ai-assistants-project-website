import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import markdoc from '@astrojs/markdoc';
import node from '@astrojs/node';
import keystatic from '@keystatic/astro';
import icon from 'astro-icon';

// https://astro.build/config
export default defineConfig({
  compressHTML: true,
  output: 'server',
  adapter: node({ mode: 'standalone' }),
  integrations: [react(), markdoc(), keystatic(), icon()],
  redirects: {
    '/': '/keystatic' // Redirect the root URL to the Keystatic admin interface
  },
});
