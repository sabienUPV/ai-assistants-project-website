// @ts-check
import { defineConfig, fontProviders } from 'astro/config';
import { fileURLToPath } from 'node:url';
import { defaultLocale, localeRegionCodes, locales } from '../core/src/languages';
import { siteConfig } from '../core/src/site.config';

import icon from 'astro-icon';

import markdoc from '@astrojs/markdoc';
import svelte from '@astrojs/svelte';

import sitemap from '@astrojs/sitemap';

const remotePatterns = [
  ...(siteConfig.features.arasaac ? [
    // We allow loading images from the ARASAAC API, which provides pictograms for our courses
    {
      protocol: 'https',
      hostname: 'api.arasaac.org',
      port: '',
      pathname: '/api/pictograms/**',
    },
  ] : []),
  // We allow loading images from YouTube, which provides thumbnails for our YouTube videos
  {
    protocol: 'https',
    hostname: 'i.ytimg.com',
  },
];

const globalSassVariables = fileURLToPath(new URL('./src/styles/_variables.scss', import.meta.url));

// https://astro.build/config
export default defineConfig({
  compressHTML: true,
  fonts: [
    {
      name: 'Roboto',
      cssVariable: '--font-roboto',
      provider: fontProviders.fontsource(),
      weights: [400, 700], // Regular and Bold weights
      styles: ['normal'], // Only normal style, no italics for better accessibility
      subsets: ['latin', 'latin-ext'] // Only the Latin subset and latin-ext for Croatian characters, which is sufficient for our languages and helps reduce font file size
    },
    {
      // Atkinson Hyperlegible: Recommended font for accessibility (see protocol 3.1). Used for course content.
      name: 'Atkinson Hyperlegible',
      cssVariable: '--font-atkinson',
      provider: fontProviders.fontsource(),
      weights: [400, 700], // Regular and Bold weights
      styles: ['normal'], // Atkinson Hyperlegible is only available in normal style, NOT italic
      subsets: ['latin'] // Atkinson Hyperlegible ONLY has a Latin subset. It seems to support Croatian characters as well according to the Google Fonts test website (https://fonts.google.com/specimen/Atkinson+Hyperlegible?preview.script=Latn&preview.lang=hr_Latn). However, in practice it seems to have issues with Croatian characters (č, ć, đ, š, ž), so we will use the native system fonts for Croatian instead of Atkinson Hyperlegible to avoid mixed letters (ransom-note effect).
    }
  ],

  i18n: {
    // Define these languages in src/languages.ts
    // (we do this to have a single source of truth for our languages, which we can also use in our codebase)
    defaultLocale: defaultLocale,
    locales: [...locales],
    routing: {
      prefixDefaultLocale: true,
      redirectToDefaultLocale: false // We handle redirection from the root URL '/' ourselves, so that we redirect to the client's preferred language instead of always redirecting to the default language
    }
  },

  image: {
    remotePatterns,
  },

  integrations: [icon({
    // We use the "astro-icon" integration to easily use icons from various icon libraries in our components
    iconDir: 'src/assets/icons',
  }), markdoc(), svelte(), sitemap({
      // Turns out that sitemap does not automatically pick up the i18n configuration from Astro, so we have to manually specify the locales and defaultLocale here as well. Otherwise, it will only generate the sitemap for the default locale and ignore the other locales.
      i18n: {
        defaultLocale: defaultLocale,
        locales: localeRegionCodes, // Instead of a simple array of strings, sitemap needs an object with the locale as the key and the region code as the value (e.g., { en: 'en-GB', es: 'es-ES' }).
      }
  })],

  vite: {
    css: {
      preprocessorOptions: {
        scss: {
          // Import the SCSS variables file globally for all SCSS files
          // (we use "@use" instead of the deprecated "@import", and we use "as *" to make all variables available globally without a namespace)
          additionalData: `@use '${globalSassVariables}' as *;`
        }
      }
    },
    build: {
      rollupOptions: {
        onwarn(warning, warn) {
          // Silence the known false positive warning from svelte/animate when running astro build.
          // Example: [WARN] [vite] "flip" is imported from external module "svelte/animate" but never used in "src/components/client/markdoc/games/OrderGame.svelte".
          if (
            warning.code === 'UNUSED_EXTERNAL_IMPORT' &&
            warning.exporter === 'svelte/animate'
          ) {
            return;
          }
          warn(warning);
        },
      },
    },
  },
});