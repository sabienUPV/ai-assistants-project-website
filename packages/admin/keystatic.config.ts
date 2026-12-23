import { config, fields, collection, type Config, type ComponentSchema } from '@keystatic/core';
import { block, inline, repeating, wrapper } from '@keystatic/core/content-components';
import type { Post } from '@schemas/posts';
import { type Course } from '@schemas/courses';
import { markdocTagAttributes } from '@markdoc-tags';
import { siteMarkdocTagAttributes } from '@site-markdoc-tags';
import { siteConfig } from '@site-config';
import React from 'react';
import { locales, type Locale } from '@languages';
import { slideAlignValues, type SlideSchema } from '@schemas/slide';
import {
  heroAlignValues, heroCtaVariantValues, heroHeightValues, heroImageFitValues, heroLogoAnimationValues,
  heroOverlayValues, heroSlideTransitionValues, heroTransitionValues, heroVariantValues,
  type HeroCarouselSchema, type HeroSlideSchema,
} from '@schemas/hero-carousel';
import type { ImageContainerSchema } from '@schemas/image';
import type { MatchingGameSchema, OrderGameSchema } from '@schemas/games';
import type { MatchingGamePair, OrderGameItem } from '@core-types/games';
import type { Answer } from '@core-types/quiz';
import type { ActivitySchema, BibliographySchema, DecisionButtonSchema, TextInputSchema } from '@schemas/common';
import { slugReservedKeywordsRegex, slugReservedKeywordsMessage, courseUnitRegex, courseUnitValidationMessage } from '@schemas/validation';

// 1. CREATE THE MAPPED TYPE
// We require TS to ensure that this object includes every key from your Zod Post.
// We use `any` as the value type because the internal Keystatic type (fields.text, etc.) does not matter to us;
// we only care that the KEY (title, author, pubDate) exists.
type KeystaticPostSchema = {
  [K in keyof Post]: ComponentSchema; 
} & {
  content: ComponentSchema; // We add 'content' because Keystatic requires it for Markdoc
};
type KeystaticCourseSchema = {
  [K in keyof Course]: ComponentSchema; 
} & {
  content: ComponentSchema;
};

// Very useful for fixing filenames with accents, spaces, uppercase letters, etc., which can cause issues when uploading to the web
function cleanFileName(filename: string): string {
  // Separate the name from the extension
  const parts = filename.split('.');
  const ext = parts.pop();
  const name = parts.join('.');

  // Apply basic slugification using native JS regexes
  const cleanName = name
    .toLowerCase()
    .normalize('NFD')                     // Decompose accented characters
    .replace(/[\u0300-\u036f]/g, '')      // Remove diacritics
    .replace(/[^a-z0-9\s-]/g, '')         // Remove special characters
    .trim()
    .replace(/\s+/g, '-')                 // Replace spaces with hyphens
    .replace(/-+/g, '-');                 // Prevent double hyphens

  // Return the clean name with its original extension
  return `${cleanName}.${ext}`;
}

const getImageSchemaOptions = (collectionName: string) => ({
  directory: `src/assets/images/${collectionName}`, // Default directory for images in the admin
  // IMPORTANT: "@admin-assets" is an alias defined in tsconfig.json, that should be defined in BOTH the ADMIN and WEB projects, and BOTH should point to the /admin/src/assets folder. This way, when we upload an image from the admin, it will be stored in the admin's assets folder, but we can access it from the web using the @admin-assets alias.
  publicPath: `@admin-assets/images/${collectionName}/`, // Public path for the web project
  transformFilename: cleanFileName, // Clean filenames to avoid issues with special characters
});

const toOptions = <Value extends string>(values: readonly Value[]) =>
  values.map(value => ({ label: value.charAt(0).toUpperCase() + value.slice(1), value }));

// Hero banners are swapped per language. Keystatic only adds the entry slug to upload paths, and translations share
// that slug, so each locale needs its own root folder to avoid overwriting or deleting another language's files.
const createHeroComponents = (locale: Locale) => {
  const slide = markdocTagAttributes.heroSlide.attributes;
  const carousel = markdocTagAttributes.heroCarousel.attributes;
  const imageOptions = getImageSchemaOptions(`hero/${locale}`);
  const uploadHint = `Stored separately for ${locale.toUpperCase()}. Give each picture in this entry a different file name.`;
  const text = (label: string, description?: string) => fields.text({ label, description });
  const date = (label: string, description: string) => fields.text({
    label,
    description,
    validation: { pattern: { regex: /^$|^\d{4}-\d{2}-\d{2}$/, message: 'Use the format YYYY-MM-DD.' } },
  });
  const toggle = (label: string, defaultValue: boolean, description?: string) =>
    fields.checkbox({ label, defaultValue, description });

  return {
    heroCarousel: repeating({
      label: 'Hero Carousel',
      description: markdocTagAttributes.heroCarousel.description,
      children: ['heroSlide'],
      validation: { children: { min: 1 } },
      schema: {
        transition: fields.select({ label: 'Transition', options: toOptions(heroTransitionValues), defaultValue: carousel.transition.default }),
        height: fields.select({ label: 'Height', options: toOptions(heroHeightValues), defaultValue: carousel.height.default }),
        autoplay: toggle('Autoplay', carousel.autoplay.default),
        interval: fields.integer({ label: 'Seconds per slide', defaultValue: carousel.interval.default, validation: { min: 3, max: 30 } }),
        loop: toggle('Loop', carousel.loop.default),
        pauseOnHover: toggle('Pause on mouse hover', carousel.pauseOnHover.default),
        showArrows: toggle('Show arrows', carousel.showArrows.default),
        showDots: toggle('Show dots', carousel.showDots.default),
        showPause: toggle('Show pause button', carousel.showPause.default, carousel.showPause.description),
        ariaLabel: text('Accessible name (optional)', carousel.ariaLabel.description),
      } satisfies Record<keyof HeroCarouselSchema, ComponentSchema>,
    }),
    heroSlide: block({
      label: 'Hero Slide',
      forSpecificLocations: true, // only insertable inside a Hero Carousel
      description: markdocTagAttributes.heroSlide.description,
      schema: {
        // Keys stay flat so they map one-to-one to Markdoc attributes; labels group them.
        variant: fields.select({ label: 'Slide type', description: slide.variant.description, options: toOptions(heroVariantValues), defaultValue: slide.variant.default }),
        image: fields.image({ ...imageOptions, label: 'Picture · File', description: uploadHint, validation: { isRequired: true } }),
        imageAlt: fields.text({ label: 'Picture · Alternative text', description: slide.imageAlt.description, validation: { isRequired: true } }),
        eyebrow: text('Text · Eyebrow'),
        title: text('Text · Title'),
        subtitle: text('Text · Subtitle'),
        ctaLabel: text('Button · Text'),
        ctaHref: text('Button · Link'),
        ctaVariant: fields.select({ label: 'Button · Style', options: toOptions(heroCtaVariantValues), defaultValue: slide.ctaVariant.default }),
        secondaryCtaLabel: text('Second button · Text'),
        secondaryCtaHref: text('Second button · Link'),
        enabled: toggle('Schedule · Enabled', slide.enabled.default, slide.enabled.description),
        startDate: date('Schedule · First day (YYYY-MM-DD)', slide.startDate.description),
        endDate: date('Schedule · Last day (YYYY-MM-DD)', slide.endDate.description),
        logo: fields.image({ ...imageOptions, label: 'Logo · File (optional)', description: uploadHint }),
        logoAlt: text('Logo · Alternative text'),
        logoAnimation: fields.select({ label: 'Logo · Animation', options: toOptions(heroLogoAnimationValues), defaultValue: slide.logoAnimation.default }),
        align: fields.select({ label: 'Look · Alignment', options: toOptions(heroAlignValues), defaultValue: slide.align.default }),
        imageFit: fields.select({ label: 'Look · Picture fit', description: slide.imageFit.description, options: toOptions(heroImageFitValues), defaultValue: slide.imageFit.default }),
        backgroundColor: text('Look · Background color', slide.backgroundColor.description),
        overlay: fields.select({ label: 'Look · Overlay', description: slide.overlay.description, options: toOptions(heroOverlayValues), defaultValue: slide.overlay.default }),
        transition: fields.select({ label: 'Look · Transition', options: toOptions(heroSlideTransitionValues), defaultValue: slide.transition.default }),
        kenBurns: toggle('Look · Slow zoom (Ken Burns)', slide.kenBurns.default),
      } satisfies Record<keyof HeroSlideSchema, ComponentSchema>,
      ContentView: (props) => {
        const { variant, title, imageAlt, enabled, startDate, endDate } = props.value || {};
        const schedule = [startDate && `from ${startDate}`, endDate && `until ${endDate}`].filter(Boolean).join(' ');

        return React.createElement(
          'div',
          { contentEditable: false, style: { userSelect: 'none', display: 'flex', flexDirection: 'column', gap: '4px' } },
          React.createElement('strong', {}, `${variant === 'image' ? 'Poster' : 'Slide'}: ${title || imageAlt || '[Untitled]'}`),
          React.createElement('span', { style: { fontSize: '0.8em', color: '#64748b' } }, [enabled === false ? 'Disabled' : 'Enabled', schedule].filter(Boolean).join(' · ')),
        );
      },
    }),
  };
};

// Define custom components for Keystatic using shared core attributes
const createComponents = (collectionName: string) => ({
  flag: inline({
    label: 'Flag',
    description: markdocTagAttributes.flag.description,
    schema: {
      // Safely accessing the description metadata from the shared core configuration for consistency
      country: fields.text({ 
        label: 'Country Code (e.g., eu, es)', 
        description: markdocTagAttributes.flag.attributes.country.description 
      }),
    },
    // Customizing how the inline tag looks inside the editor canvas
    ContentView: (props) => {
      // 'props.value' contains the current state of our schema fields
      const countryCode = props.value?.country || '...';
      
      return React.createElement(
        'span',
        { style: { color: '#0284c7', fontWeight: 'bold' } },
        `🚩 flag: '${countryCode}'`
      );
    }
  }),
  notranslate: wrapper({
    label: 'No Translate',
    description: markdocTagAttributes.notranslate.description,
    schema: {}, // Empty, because the content is its own content
    ContentView: (props) => {
      return React.createElement('div', {}, props.children);
    }
  }),
  slideshow: repeating({
    label: 'Slideshow',
    description: markdocTagAttributes.slideshow.description,
    children: ['slide', 'quiz'],
    schema: {}, // No additional fields for the slideshow itself, just the slides
  }),
  slide: wrapper({
    label: 'Slide',
    description: markdocTagAttributes.slide.description,
    schema: {
      title: fields.text({ label: 'Title' }),
      align: fields.select({
        label: 'Alignment',
        options: slideAlignValues.map(value => ({ label: value.charAt(0).toUpperCase() + value.slice(1), value })),
        defaultValue: markdocTagAttributes.slide.attributes.align.default,
      }),
      hideNavigation: fields.checkbox({
        label: 'Hide Navigation',
        description: markdocTagAttributes.slide.attributes.hideNavigation.description,
        defaultValue: markdocTagAttributes.slide.attributes.hideNavigation.default,
      }),
    } satisfies Record<keyof SlideSchema, ComponentSchema>, // Ensure all Slide fields are present
    ContentView: (props) => {
      const { title, align } = props.value || {};
      
      return React.createElement(
        'div',
        { style: { border: '2px solid #e0e0e0', borderRadius: '8px', marginBottom: '16px', backgroundColor: '#fff', overflow: 'hidden' } },
        // 1. The header with the title (visible without needing to edit it)
        React.createElement(
          'div',
          {
            contentEditable: false, // Prevent the user from editing the title directly in the header
            style: {
              userSelect: 'none', // Prevent the user from accidentally selecting the text
              backgroundColor: '#f0f9ff',
              padding: '12px 12px',
              borderBottom: '1px solid #e0e0e0',
              fontWeight: 'bold',
              color: '#0284c7',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              lineHeight: 1.1, // Adjusted line height manually so that the title and the align metadata align vertically as centered as possible
            } 
          }, 
          // First child: The title
          React.createElement('span', {}, title || '[Untitled]'),
          // Second child: Alignment (rendered only when present)
          align && React.createElement(
            'span',
            {
              style: {
                fontWeight: 'normal', // Override the parent's bold weight
                fontStyle: 'italic',  // Italic
                fontSize: '0.8em',    // Smaller
                color: '#64748b'    // Optional: a slightly more neutral gray tone so it looks like metadata
              }
            },
            `(align: ${align})`
          )
        ),
        // 2. The content
        React.createElement('div', { style: { padding: '12px' } }, props.children)
      );
    }
  }),
  columns: repeating({
    label: 'Columns',
    description: markdocTagAttributes.columns.description,
    children: ['column'], 
    schema: {},
    // Show the Column components in actual columns (side by side) in the editor canvas, instead of stacked vertically
    ContentView: (props) => {
      return React.createElement(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px', margin: '16px 0' } },
        props.children
      );
    }
  }),
  column: wrapper({
    label: 'Column',
    description: markdocTagAttributes.column.description,
    schema: {},
  }),
  // Note: We cannot call it "image" because Keystatic already has a built-in "image" component, so we call it "customImage" just for Markdoc and Keystatic
  // (but in the UI and Astro component we still call it "Image" for clarity)
  imageContainer: wrapper({
    label: 'Image Container',
    description: markdocTagAttributes.imageContainer.description,
    schema: {
      title: fields.text({ label: 'Title' }),
      width: fields.number({ label: 'Width (px)', defaultValue: markdocTagAttributes.imageContainer.attributes.width.default }),
      height: fields.number({ label: 'Height (px)', defaultValue: markdocTagAttributes.imageContainer.attributes.height.default }),
      crop: fields.conditional( // https://keystatic.com/docs/fields/conditional
        // First, we define a checkbox to drive the yes/no condition
        fields.checkbox({ label: 'Enable Crop', defaultValue: false }),
        // Then, we provide a set of fields for both the `true` and `false` scenarios
        {
          true: fields.object({
            cropTop: fields.integer({
              label: 'Top Crop (%)',
              validation: { min: 0, max: 100 },
            }),
            cropRight: fields.integer({
              label: 'Right Crop (%)',
              validation: { min: 0, max: 100 },
            }),
            cropBottom: fields.integer({
              label: 'Bottom Crop (%)',
              validation: { min: 0, max: 100 },
            }),
            cropLeft: fields.integer({
              label: 'Left Crop (%)',
              validation: { min: 0, max: 100 },
            }),
          }),
          // Empty fields are useful to show... no fields!
          false: fields.empty(),
        }
      )
    } satisfies Record<keyof ImageContainerSchema, ComponentSchema>,
    ContentView: (props) => {
      const { title, width, height, crop } = props.value || {};

      // Get the NodeViewContentDOM element that contains the children of this component (which includes the image HTML node) from node.children
      const contentNode = React.isValidElement<{node: ParentNode}>(props.children) ? props.children?.props?.node : null;
      // Find if there is only one <img> child node that has a src attribute
      // (looking at the values while debugging, Keystatic also has an internal <img> node that is used for the editor, but it does not have a src attribute, so we can safely ignore it)
      const imageChildren = contentNode?.querySelectorAll('img[src]');
      const hasNoImageChild = !imageChildren || imageChildren.length === 0;
      const hasMoreThanOneImageChild = imageChildren && imageChildren.length > 1;
      const hasAnyText = contentNode?.textContent && contentNode.textContent.length > 0;

      return React.createElement(
        'div',
        {
          style: {
            border: '2px dashed #cbd5e1',
            padding: '1rem',
            borderRadius: '8px',
            backgroundColor: '#f8fafc',
          },
        },
        // Small text showing the title and dimensions of the image container
        React.createElement(
          'div',
          {
            style: {
              color: '#0f172a',
              fontSize: '0.875rem',
              fontWeight: '500',
              marginBottom: '0.5rem',
            },
          },
          `Image: ${title || '[Untitled]'} (${width || 300}x${height || 300}px)` + (
            crop && crop.discriminant && crop.value
              ? ` (Crop: ${crop.value?.cropTop || 0}% top, ${crop.value?.cropRight || 0}% right, ${crop.value?.cropBottom || 0}% bottom, ${crop.value?. cropLeft || 0}% left)`
              : ''
          )
        ),
        // The warning banner
        // (only show it if either there are no children, or if there are children but none of them is an image)
        hasMoreThanOneImageChild || hasAnyText
          ? React.createElement(
            'div',
            {
              contentEditable: false, // Prevent the user from editing the title directly in the header
              style: {
                userSelect: 'none', // Prevent the user from accidentally selecting the text
                marginBottom: '1rem',
                padding: '0.75rem',
                backgroundColor: '#fef2f2',
                color: '#991b1b',
                borderLeft: '4px solid #ef4444',
                borderRadius: '4px',
                fontSize: '0.875rem',
                fontWeight: '500',
              },
            },
            '⚠️ ',
            React.createElement('strong', null, 'Warning! '),
            'Place ONLY ONE IMAGE here. Anything other than a single image will be completely ignored and not rendered on the website.'
          )
          : undefined,
        // The "magic" editable area where the editor pastes the image
        React.createElement(
          'div',
          { 
            style: { 
              position: 'relative', // Required to anchor the absolute watermark
              minHeight: '150px', 
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: '#ffffff',
              border: '1px solid #e2e8f0',
              borderRadius: '4px',
            } 
          },
          // 1. The Background Watermark
          hasNoImageChild
            ? React.createElement(
              'span',
              {
                style: {
                  position: 'absolute',
                  color: '#cbd5e1', // Light slate gray
                  fontSize: '1.5rem',
                  fontWeight: '700',
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                  pointerEvents: 'none', // Vital: Lets the user click and paste *through* the text
                  userSelect: 'none', // Prevents accidentally highlighting the watermark
                  zIndex: 0,
                }
              },
              'Drop Image Here'
            )
          : undefined,
          // 2. The Editable Children Area
          React.createElement(
            'div',
            {
              style: {
                position: 'relative',
                zIndex: 1, // Ensures the pasted image stays on top of the watermark
              }
            },
            props.children
          )
        )
      );
    },
  }),
  quiz: repeating({
    label: 'Quiz',
    description: markdocTagAttributes.quiz.description,
    children: ['question'],
    schema: {
      cover: fields.checkbox({ label: 'Show Cover Slide', defaultValue: false }),
    },
  }),
  question: wrapper({
    label: 'Question',
    description: markdocTagAttributes.question.description,
    schema: {},
    ContentView: (props) => {
      return React.createElement(
        'div',
        { style: { border: '2px solid #e0e0e0', borderRadius: '8px', marginBottom: '16px', backgroundColor: '#fff', overflow: 'hidden' } },
        React.createElement(
          'div',
          {
            contentEditable: false,
            style: { userSelect: 'none', backgroundColor: '#f0f9ff', padding: '12px', borderBottom: '1px solid #e0e0e0', display: 'flex', flexDirection: 'column', gap: '8px', lineHeight: 1.1 },
          },
          React.createElement('span', { style: { fontWeight: 'bold', color: '#0284c7' } }, 'Question'),
          React.createElement('span', { style: { fontStyle: 'italic', fontSize: '0.8em', color: '#64748b' } }, '(Write the prompt below, then insert one Answer component per option)'),
        ),
        React.createElement('div', { style: { padding: '12px' } }, props.children)
      );
    }
  }),
  answer: wrapper({
    label: 'Answer',
    description: markdocTagAttributes.answer.description,
    schema: {
      isCorrect: fields.checkbox({
        label: 'Is Correct',
        description: markdocTagAttributes.answer.attributes.isCorrect.description,
        defaultValue: markdocTagAttributes.answer.attributes.isCorrect.default,
      }),
      explanation: fields.text({
        label: 'Explanation',
        description: markdocTagAttributes.answer.attributes.explanation.description,
      }),
    } satisfies Record<keyof Answer, ComponentSchema>,
    ContentView: (props) => {
      const { isCorrect, explanation } = props.value || {};

      return React.createElement(
        'div',
        { style: { border: `2px solid ${isCorrect ? '#22c55e' : '#e0e0e0'}`, borderRadius: '8px', marginBottom: '8px', backgroundColor: '#fff', overflow: 'hidden' } },
        React.createElement(
          'div',
          {
            contentEditable: false,
            style: { userSelect: 'none', backgroundColor: isCorrect ? '#dcfce7' : '#f1f5f9', padding: '8px 12px', borderBottom: '1px solid #e0e0e0', display: 'flex', flexDirection: 'column', gap: '4px', lineHeight: 1.2 },
          },
          React.createElement('span', { style: { fontWeight: 'bold' } }, isCorrect ? 'Answer (correct ✅)' : 'Answer'),
          explanation && React.createElement('span', { style: { fontSize: '0.8em', color: '#475569' } }, `Explanation: ${explanation}`),
        ),
        React.createElement('div', { style: { padding: '8px 12px' } }, props.children)
      );
    }
  }),
  ...(siteConfig.features.arasaac && siteMarkdocTagAttributes.arasaac
    ? {
        arasaac: block({
          label: 'ARASAAC Pictogram',
          description: siteMarkdocTagAttributes.arasaac.description,
          schema: {
            id: fields.text({
              label: 'ID',
              validation: { isRequired: true },
              description: siteMarkdocTagAttributes.arasaac.attributes.id.description,
            }),
            alt: fields.text({ label: 'Alternative Text', validation: { isRequired: true } }),
            size: fields.number({
              label: 'Size (px)',
              validation: { min: 1, max: 2500 },
              defaultValue: siteMarkdocTagAttributes.arasaac.attributes.size.default,
            }),
          },
          ContentView: (props) => {
            const { id, alt, size } = props.value || {};

            return React.createElement(
              'div',
              { style: { textAlign: 'center', margin: '1rem 0' } },
              React.createElement('img', {
                // ARASAAC API endpoint to fetch pictograms: https://api.arasaac.org/api/pictograms/:id
                // (see API documentation here: https://arasaac.org/developers/api)
                // (Note: The resolution is 500px by default, but we can request a higher resolution (2500px) by adding the query parameter `?resolution=2500` to the URL. However, we should only do this for sizes greater than 500px to avoid unnecessary bandwidth usage.)
                src: `https://api.arasaac.org/api/pictograms/${id}${size && size > 500 ? '?resolution=2500' : ''}`,
                alt: alt || '',
                style: {
                  width: size ? `${size}px` : '150px',
                  height: 'auto',
                  objectFit: 'contain',
                },
              }),
            );
          },
        }),
      }
    : {}),
  youtubeVideo: block({
    label: 'YouTube Video',
    description: markdocTagAttributes.youtubeVideo.description,
    schema: {
      videoId: fields.text({
        label: 'Video ID',
        description: markdocTagAttributes.youtubeVideo.attributes.videoId.description,
        validation: { length: { min: 11, max: 11 } }
      }),
      title: fields.text({
        label: 'Title (for accessibility)',
        description: markdocTagAttributes.youtubeVideo.attributes.title.description,
      }),
    },
    ContentView: (props) => {
      const { videoId, title } = props.value || {};

      // Since Keystatic is an admin-only tool, we can just use youtube's embed directly without worrying about GDPR or privacy concerns, since the final website will be using lite-youtube-embed for a GDPR compliant solution.
      return React.createElement(
        'div',
        { style: { textAlign: 'center', margin: '1rem 0' } },
        React.createElement('iframe', {
          width: 560,
          height: 315,
          src: `https://www.youtube-nocookie.com/embed/${videoId}`,
          title: title || 'YouTube video player',
          frameBorder: '0',
          allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share',
          allowFullScreen: true,
        })
      );
    }
  }),
  orderGame: block({
    label: 'Order Game',
    description: markdocTagAttributes.orderGame.description,
    schema: {
      items: fields.array(
        fields.object({
          text: fields.text({ label: 'Item Text', validation: { isRequired: true } }),
        } satisfies Record<keyof OrderGameItem, ComponentSchema>),
        {
          label: 'Items',
          itemLabel: (props) => props.fields.text.value ?? 'New Item',
          validation: { length: { min: 1 } },
        }
      ),
    } satisfies Record<keyof OrderGameSchema, ComponentSchema>,
    ContentView: (props) => {
      const { items } = props.value || {};

      return React.createElement(
        'div',
        { style: { border: '2px solid #e0e0e0', borderRadius: '8px', padding: '12px', marginBottom: '16px', backgroundColor: '#f9fafb' } },
        React.createElement('strong', {}, 'Order Game Items:'),
        React.createElement('ul', { style: { marginTop: '8px' } },
          (items || []).map((item, index) => 
            React.createElement('li', { key: index },
              item.text || 'New Item'
            )
          )
        )
      );
    }
  }),
  matchingGame: block({
    label: 'Matching Game',
    description: markdocTagAttributes.matchingGame.description,
    schema: {
      pairs: fields.array(
        fields.object({
          leftText: fields.text({ label: 'Left Text', validation: { isRequired: true } }),
          rightText: fields.text({ label: 'Right Text', validation: { isRequired: true } }),
          leftImage: fields.image({ ...getImageSchemaOptions(collectionName), label: 'Left Image (optional)' }),
          rightImage: fields.image({ ...getImageSchemaOptions(collectionName), label: 'Right Image (optional)' }),
        } satisfies Record<keyof MatchingGamePair, ComponentSchema>),
        {
          label: 'Pairs',
          itemLabel: (props) => `${props.fields.leftText.value || 'New Left Text'} ↔ ${props.fields.rightText.value || 'New Right Text'}`,
          validation: { length: { min: 1 } },
        }
      ),
    } satisfies Record<keyof MatchingGameSchema, ComponentSchema>,
    ContentView: (props) => {
      const { pairs } = props.value || {};

      return React.createElement(
        'div',
        { style: { border: '2px solid #e0e0e0', borderRadius: '8px', padding: '12px', marginBottom: '16px', backgroundColor: '#f9fafb' } },
        React.createElement('strong', {}, 'Matching Game Pairs:'),
        React.createElement('ul', { style: { marginTop: '8px' } },
          (pairs || []).map((pair, index) => 
            React.createElement('li', { key: index },
              `${pair.leftText || 'New Left Text'} ↔ ${pair.rightText || 'New Right Text'}`
            )
          )
        )
      );
    }
  }),
  decisionButton: wrapper({
    label: 'Decision Button',
    description: markdocTagAttributes.decisionButton.description,
    schema: {
      targetSlide: fields.integer({
        label: 'Target Slide Number',
        description: markdocTagAttributes.decisionButton.attributes.targetSlide.description,
        validation: {
          isRequired: true,
          min: 1
        }
      }),
    } satisfies Record<keyof DecisionButtonSchema, ComponentSchema>,
    ContentView: (props) => {
      const { targetSlide } = props.value || {};
      
      return React.createElement(
        'div',
        { style: { border: '2px solid #e0e0e0', borderRadius: '8px', marginBottom: '16px', backgroundColor: '#fff', overflow: 'hidden' } },
        // 1. The header with the title (visible without needing to edit it)
        React.createElement(
          'div', 
          {
            contentEditable: false, // Prevent the user from editing the title directly in the header
            style: {
              userSelect: 'none', // Prevent the user from accidentally selecting the text
              backgroundColor: '#f0fff1',
              padding: '12px 12px',
              borderBottom: '1px solid #e0e0e0',
              fontWeight: 'bold',
              color: '#0a6b27',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              lineHeight: 1.1, // Adjusted line height manually so that the title and the align metadata align vertically as centered as possible
            } 
          },
          React.createElement('span', {}, '[Go to Slide: ' + (targetSlide || 'NOT SET') + ']'),
          React.createElement('span', { style: { fontWeight: 'normal', fontStyle: 'italic', fontSize: '0.8em', color: '#64748b' } }, '(Place text or any content you want inside this button below)'),
        ),
        // 2. The content
        React.createElement('div', { style: { padding: '12px' } }, props.children)
      );
    }
  }),
  textInput: block({
    label: 'Text Input',
    description: markdocTagAttributes.textInput.description,
    schema: {
      label: fields.text({ label: 'Accessible label' }),
      maxCharacters: fields.integer({ label: 'Maximum characters', defaultValue: 500, validation: { min: 1 } }),
    } satisfies Record<keyof TextInputSchema, ComponentSchema>,
    ContentView: (props) => {
      const { label } = props.value || {};
      return React.createElement(
        'div',
        {
          contentEditable: false,
          style: {
            userSelect: 'none',
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
            color: '#64748b',
          }
        },
        React.createElement('span', { style: { fontWeight: 'bold' } }, 'Text input:'),
        React.createElement('span', {}, label || '[No accessible label provided]'),
      );
    }
  }),
  activity: wrapper({
    label: 'Activity',
    description: markdocTagAttributes.activity.description,
    schema: {
      contextForAI: fields.text({
        label: 'Context for AI',
        multiline: true,
        validation: { isRequired: true },
      }),
    } satisfies Record<keyof ActivitySchema, ComponentSchema>,
  }),
  bibliography: wrapper({
    label: 'Bibliography',
    description: markdocTagAttributes.bibliography.description,
    schema: {
      title: fields.text({
        label: 'Title',
        description: markdocTagAttributes.bibliography.attributes.title.description,
      }),
    } satisfies Record<keyof BibliographySchema, ComponentSchema>,
    ContentView: (props) => {
      const { title } = props.value || {};

      return React.createElement(
        'div',
        { style: { border: '2px solid #e0e0e0', borderRadius: '8px', marginBottom: '16px', backgroundColor: '#fff', overflow: 'hidden' } },
        React.createElement(
          'div',
          {
            contentEditable: false,
            style: { userSelect: 'none', backgroundColor: '#f0f9ff', padding: '12px', borderBottom: '1px solid #e0e0e0', fontWeight: 'bold', color: '#0284c7' },
          },
          title || 'Bibliography (default heading)'
        ),
        React.createElement('div', { style: { padding: '12px', overflowWrap: 'anywhere' } }, props.children)
      );
    }
  }),
  flashcard: wrapper({
    label: 'Flashcard',
    description: markdocTagAttributes.flashcard.description,
    schema: {
      icon: fields.text({
        label: 'Icon / Emoji',
        description: 'Examples: ✋, 💡, 🙋‍♂️',
      }),
      color: fields.text({
        label: 'Border Color',
        description: 'Examples: green, #16a34a or var(--color-primary)',
        defaultValue: 'var(--color-primary)',
      }),
    },
  }),
});

// Select storage kind based on environment variable:
// - In local development, we default to 'local' storage for simplicity.
// - In production, we default to 'cloud' storage (Keystatic Cloud) to deploy directly to the production environment (the GitHub repository).
// If we manually set the environment variable KEYSTATIC_STORAGE_LOCAL to 'true' or 'false', it will override the defaults.
const isLocal = import.meta.env.KEYSTATIC_STORAGE_LOCAL 
  ? import.meta.env.KEYSTATIC_STORAGE_LOCAL === 'true'
  : import.meta.env.DEV;
const cloudProject = siteConfig.keystaticCloudProject;

if (!isLocal && !cloudProject) {
  throw new Error('Production Keystatic requires keystaticCloudProject in site.config.ts.');
}

// Create a collection for each locale dynamically, using the same post schema definition
// FACTORY FUNCTION: We wrap the collection creation in a function to preserve strict TypeScript inference for the schema fields
const createPostCollection = (locale: Locale) => {
  return collection({
    label: `Posts (${locale.toUpperCase()})`,
    slugField: 'title',
    path: `src/content/${locale}/posts/*`,
    format: { contentField: 'content' },
    schema: {
      title: fields.slug({
        name: { label: 'Title' }, 
        slug: {
          validation: {
            pattern: {
              regex: slugReservedKeywordsRegex, 
              message: slugReservedKeywordsMessage
            }
          }
        }
      }),
      pubDate: fields.date({ label: 'Date', defaultValue: { kind: 'today' } }),
      description: fields.text({ label: 'Description' }),
      author: fields.text({ label: 'Author' }),
      aiGenerated: fields.checkbox({
        label: '🤖 AI Generated Translation',
        description: 'Check this if the content was translated automatically. Uncheck it after manual review.',
        defaultValue: false,
      }),
      content: fields.markdoc({
        label: 'Content',
        options: {
          image: getImageSchemaOptions('posts'),
        },
        // Register custom components in Markdoc options
        components: { ...createComponents('posts'), ...createHeroComponents(locale) },
      }),
    } satisfies KeystaticPostSchema, // 2. We tell TS that this object must satisfy the mapped type. If "satisfies" is highlighted in red, a Post field is missing. Check packages/core/src/schemas/posts.ts and make sure all fields are included here.
  });
};

const createCourseCollection = (locale: Locale) => {
  return collection({
    label: `Courses (${locale.toUpperCase()})`,
    slugField: 'unit',
    parseSlugForSort: (slug) => {
      // We need to parse the slug to ensure proper sorting of course units. For example, "1-11" should come after "1-2", but lexicographically it would come before. To fix this, we will pad each part of the slug with leading zeros to ensure correct sorting.
      // 1. We split the slug by dashes: "1-11" -> ["1", "11"]
      // 2. We pad each part with leading zeros to ensure each part has at least 4 characters: ["1", "11"] -> ["0001", "0011"]
      // 3. We join the parts back together with dashes
      // Note: We use 4 digits because we don't expect to have more than 9999 units in a course, and this ensures correct sorting for all reasonable cases. If you ever need more than 9999 units, you can increase the padding to 5 or more digits.
      return slug
        .split('-')
        .map(part => part.padStart(4, '0'))
        .join('-');
    },
    path: `src/content/${locale}/courses/*`,
    format: { contentField: 'content' },
    schema: {
      unit: fields.slug({
        name: {
          label: 'Unit',
          validation: {
            pattern: {
              regex: courseUnitRegex,
              message: courseUnitValidationMessage,
            }
          }
        },
        slug: {
          generate: (unit) => unit.replace(/\./g, '-'), // Replace dots with dashes for the slug (e.g. "1.2" becomes "1-2")
          validation: {
            pattern: {
              regex: slugReservedKeywordsRegex, 
              message: slugReservedKeywordsMessage
            }
          }
        }
      }),
      title: fields.text({ label: 'Title' }),
      description: fields.text({ label: 'Description' }),
      content: fields.markdoc({
        label: 'Content',
        options: {
          image: getImageSchemaOptions('courses'),
        },
        components: createComponents('courses'),
      }),
    } satisfies KeystaticCourseSchema,
  });
};

// 2. DYNAMIC GENERATION
// Generate the collections object by mapping over the available locales
const postCollections = locales.reduce((acc, locale) => {
  acc[`posts_${locale}`] = createPostCollection(locale);
  return acc;
}, {} as Record<`posts_${Locale}`, ReturnType<typeof createPostCollection>>);

const courseCollections = siteConfig.features.courses
  ? locales.reduce((acc, locale) => {
    acc[`courses_${locale}`] = createCourseCollection(locale);
    return acc;
  }, {} as Record<`courses_${Locale}`, ReturnType<typeof createCourseCollection>>)
  : {};

export default config({
  storage: isLocal ? {
    kind: 'local'
  } : {
    kind: 'cloud',
    pathPrefix: 'packages/admin'
  },
  // This block is only required (and evaluated) if kind is 'cloud'
  ...(!isLocal && {
    cloud: {
      project: cloudProject!,
    } satisfies Config['cloud']
  }),
  collections: {
    ...postCollections,
    ...courseCollections,
  },
});
