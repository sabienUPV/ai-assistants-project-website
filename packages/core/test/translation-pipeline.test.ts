import assert from 'node:assert';
import type { PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { mock } from 'node:test';
import { z } from 'astro/zod';
import matter from 'gray-matter';
import Markdoc from '@markdoc/markdoc';
import { getMarkdocTags, markdocTagAttributes } from '../src/markdoc-tags.js';
import { parse as csvParse } from 'csv-parse/sync';
import { stringify as csvStringify } from 'csv-stringify/sync';
import { siteConfig } from '../src/site.config.js';
import { locales } from '../src/languages.js';
import { defineSiteConfig } from '../src/types/site.js';
import { aiSolutionSchema } from '../src/schemas/ai-solutions.js';
import { postSchema } from '../src/schemas/posts.js';
import { commaSeparatedList, getCsvParserOptions, getCsvSchemaMetadata, withMeta } from '../src/schemas/helpers.js';
import { resolveTranslationConfig } from '../src/utils/llm-translator/config.js';
import { chatCompletion, chatCompletionsUrl, RETRY_DELAYS_MS, retryTransient, TransientRequestError } from '../src/utils/llm-translator/client.js';
import { strictMessages } from '../src/utils/llm-translator/modes/strict.js';

const originalSiteConfig = {
  name: siteConfig.name,
  partners: siteConfig.partners,
  protectedTerms: siteConfig.protectedTerms,
  translationDomainGuidelines: siteConfig.translationDomainGuidelines,
};
siteConfig.name = 'Orchid Portal';
siteConfig.partners = [{ name: 'Cedar Partner', url: '', logo: '', countryKey: '', protectedNames: ['Cedar Partner'] }];
siteConfig.protectedTerms = ['Nebula Brand'];
siteConfig.translationDomainGuidelines = 'Use fixture terminology.';
const protectedTerms = siteConfig.protectedTerms;
const partnerNames = siteConfig.partners.flatMap((partner) => partner.protectedNames);
const emptyGlossary = `${locales.map(locale => `term_${locale}`).join(',')}\n`;
let glossaryFixture: string | Error = emptyGlossary;

const { PROTECTED_PATTERNS, PLACEHOLDER_REGEX, DEFAULT_SKIP_COLUMNS, resolveTranslatableHeaders, translateText } =
  await import('../src/utils/llm-translator/index.js');
const { processCsvDocument } = await import('../src/utils/llm-translator/processors/process-csv.js');
const { processMarkdocDocument } = await import('../src/utils/llm-translator/processors/process-markdoc.js');
const { loadSchema, resolveOutputPath, runCli } = await import('../src/utils/llm-translator/cli.js');
const { translateStructuredObject } = await import('../src/utils/llm-translator/translator.js');

function testSiteConfigDefaults() {
  const config = defineSiteConfig({
    name: 'Template',
    subtitle: 'A template site',
    nameForScreenReaders: 'Template',
    themeColor: '#000000',
    copyrightYears: '2026',
    contactEmail: 'contact@example.com',
    socialLinks: {},
    legal: {
      name: 'Example Entity',
      address: 'Example Address',
      email: 'legal@example.com',
      legalRepresentative: 'Example Representative',
    },
    features: { courses: true },
  });

  assert.strictEqual(config.seoImage, 'social-preview.png');
  assert.strictEqual(config.techProvider.name, 'Example provider');
  assert.strictEqual(config.techProvider.urlForLocale('es'), 'https://example.org/');
  assert.strictEqual(config.techProvider.urlForLocale('fr'), 'https://example.org/');
  assert.deepStrictEqual(config.features, {
    easyRead: false,
    arasaac: false,
    courses: true,
    aiSolutions: false,
    glossary: false,
    analytics: false,
  });
  assert.deepStrictEqual(config.navigation, []);
}

async function testAll() {
  testSiteConfigDefaults();
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-translator-test-'));
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  const originalDebug = console.debug;
  const originalReadFile = fs.readFile.bind(fs);
  const glossaryPath = fileURLToPath(new URL('../../web/src/content/glossary.csv', import.meta.url));
  const readFileMock = mock.method(fs, 'readFile', async (...[file, options]: Parameters<typeof fs.readFile>) => {
    if (file instanceof URL && fileURLToPath(file) === glossaryPath) {
      if (glossaryFixture instanceof Error) throw glossaryFixture;
      return glossaryFixture;
    }
    return originalReadFile(file, options);
  });
  try {
    process.env.TRANSLATION_MODE = 'strict';
    process.env.TRANSLATION_STRICT_URL = 'http://localhost:11434/v1';
    process.env.TRANSLATION_STRICT_MODEL = 'test-model';
    process.env.TRANSLATION_STRICT_API_KEY = '';
    process.env.TRANSLATION_GENERAL_API_KEY = '';
    process.env.TRANSLATION_TIMEOUT_MS = '1000';
    await runTests(testDir, originalFetch);
    await testChatPipeline();
    await testGeneralCsvFallback(testDir);
    await testResilience(testDir);
    await testMarkdocResume(testDir);
    await testObservability(testDir);
    await testHeroCarousel(testDir);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    Object.assign(siteConfig, originalSiteConfig);
    readFileMock.mock.restore();
    console.debug = originalDebug;
    await fs.rm(testDir, { recursive: true, force: true });
  }
}

async function testHeroCarousel(testDir: string) {
  const { heroCarousel, heroSlide } = getMarkdocTags('web')!;
  const validate = (source: string) => Markdoc.validate(Markdoc.parse(source), { tags: { heroCarousel, heroSlide } as never })
    .map(({ error }) => error.id);
  const slide = '{% heroSlide image="a.png" imageAlt="A" /%}';
  const wrap = (body: string) => `{% heroCarousel %}\n${body}\n{% /heroCarousel %}\n`;
  assert.deepStrictEqual(validate(wrap(`${slide}\n${slide}`)), []);
  assert(validate(`${slide}\n`).includes('hero-slide-outside-carousel'), 'Standalone slide rejected');
  assert(validate(wrap(`${slide}\n\nLoose text`)).includes('invalid-hero-carousel-children'), 'Invalid child rejected');
  assert(validate(wrap('')).includes('invalid-hero-carousel-children'), 'Empty carousel rejected');
  assert(validate(wrap('{% heroSlide image="a.png" imageAlt="A" endDate="2026-02-30" /%}')).includes('invalid-hero-slide-date'));
  assert(validate(wrap('{% heroSlide image="a.png" /%}')).includes('attribute-missing-required'), 'Alt text required');

  const transformed = Markdoc.transform(Markdoc.parse(wrap([
    '{% heroSlide image="a.png" imageAlt="A" enabled=false /%}',
    '{% heroSlide image="b.png" imageAlt="B" endDate="2000-01-01" /%}',
    slide,
  ].join('\n'))), { tags: { heroCarousel, heroSlide } as never });
  const findCarousels = (node: unknown): { attributes: Record<string, unknown> }[] => {
    if (Array.isArray(node)) return node.flatMap(findCarousels);
    if (!Markdoc.Tag.isTag(node as never)) return [];
    const tag = node as { attributes: Record<string, unknown>; children: unknown[] };
    return 'slideCount' in tag.attributes ? [tag] : findCarousels(tag.children);
  };
  const rendered = findCarousels(transformed);
  assert.strictEqual(rendered[0].attributes.slideCount, 2, 'Disabled slides are omitted at build time');
  assert.strictEqual(rendered[0].attributes.initialIndex, 1, 'Expired slides are not shown first');

  const translatable = {
    ariaLabel: 'Label', imageAlt: 'Alt', logoAlt: 'Logo alt', eyebrow: 'Eyebrow', title: 'Title',
    subtitle: 'Subtitle', ctaLabel: 'Go', secondaryCtaLabel: 'More',
  };
  const { ariaLabel, ...slideText } = translatable;
  const preserved = {
    variant: 'content', image: '@admin-assets/images/hero/en/a.png', imageFit: 'contain', backgroundColor: '#123047',
    overlay: 'strong', logo: '@admin-assets/images/hero/en/logo.png', logoAnimation: 'zoom', align: 'right',
    ctaHref: '/en/blog/', ctaVariant: 'outline', secondaryCtaHref: 'https://example.org/page', transition: 'tiles',
    kenBurns: true, enabled: false, startDate: '2026-12-01', endDate: '2026-12-31',
  };
  const attributes = (values: Record<string, unknown>) =>
    Object.entries(values).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join(' ');
  const input = path.join(testDir, 'hero_en.mdoc');
  const output = path.join(testDir, 'hero_es.mdoc');
  await fs.writeFile(input, `{% heroCarousel ${attributes({ ariaLabel, transition: 'cycle', autoplay: false, interval: 8 })} %}\n{% heroSlide ${attributes({ ...preserved, ...slideText })} /%}\n{% /heroCarousel %}\n`, 'utf-8');

  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: `Traducido ${++requests}` } }] }));
  try {
    await processMarkdocDocument(input, output, 'en', 'es');
  } finally {
    globalThis.fetch = originalFetch;
  }
  const ast = Markdoc.parse(matter(await fs.readFile(output, 'utf-8')).content);
  const [carousel, translatedSlide] = [...ast.walk()].filter((node) => node.type === 'tag');
  assert.strictEqual(requests, Object.keys(translatable).length, 'Only human-readable attributes are sent');
  assert.match(carousel.attributes.ariaLabel, /^Traducido/);
  for (const name of Object.keys(slideText)) assert.match(translatedSlide.attributes[name], /^Traducido/, name);
  for (const [name, value] of Object.entries(preserved)) assert.strictEqual(translatedSlide.attributes[name], value, name);
  assert.deepStrictEqual({ ...carousel.attributes, ariaLabel }, { ariaLabel, transition: 'cycle', autoplay: false, interval: 8 });
}

async function testObservability(testDir: string) {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const logs: string[] = [];
  const requests: string[] = [];
  const duration = /\d+(?:\.\d+)?(?:ms|s)/;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const text = body.messages.at(-1)!.content;
    requests.push(text);
    const structured = body.messages[0].content.includes('JSON object for one CSV row');
    const content = structured
      ? JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text) as Record<string, string>)
        .map(([key, value]) => [key, `Translated ${value}`])))
      : `Translated ${text.split('\n\n\n').at(-1)}`;
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
  };
  try {
    const input = path.join(testDir, 'observability_en.csv');
    const output = path.join(testDir, 'observability_es.csv');
    const longText = `First\n${'word '.repeat(30)}`;
    await fs.writeFile(input, csvStringify([
      ['ID', 'Name', 'Description'],
      ['1', 'Keep name', longText],
      ['2', 'Already done', 'Already complete'],
      ['3', '', '---'],
    ]));
    await fs.writeFile(output, csvStringify([
      ['ID', 'Name', 'Description'],
      ['1', 'Nombre guardado', ''],
      ['2', 'Ya hecho', 'Ya completo'],
      ['3', '', '---'],
    ]));
    await processCsvDocument(input, output, 'en', 'es', { mode: 'general' });
    assert.deepEqual(csvParse(await fs.readFile(output, 'utf8')), [
      ['ID', 'Name', 'Description'],
      ['1', 'Nombre guardado', `Translated ${longText}`],
      ['2', 'Ya hecho', 'Ya completo'],
      ['3', '', '---'],
    ]);
    assert.equal(requests.length, 1);
    assert.deepEqual(Object.keys(JSON.parse(requests[0])), ['Description']);
    assert(logs.some(line => /Row 1\/3 translated \(1 field, \d+(?:\.\d+)?(?:ms|s)\)/.test(line)));
    const fieldLog = logs.find(line => line.includes('• Description:'))!;
    assert(fieldLog.includes('"First word word') && fieldLog.includes('..." -> "Translated First word'));
    assert(!fieldLog.includes('\n') && fieldLog.length < 180);
    assert(logs.some(line => /Row 2\/3 skipped \(already translated; preserved during resume/.test(line)));
    assert(logs.some(line => /Row 3\/3 skipped \(no translatable cells/.test(line)));
    assert(logs.some(line => line.includes('Finished ES (Spanish) for observability_en.csv in ') && duration.test(line)));

    logs.length = 0;
    requests.length = 0;
    await processCsvDocument(input, output, 'en', 'es', { mode: 'general' });
    assert.equal(requests.length, 2);
    assert.equal(csvParse(await fs.readFile(output, 'utf8'))[1][1], 'Translated Keep name');
    assert(logs.some(line => line.includes('Regenerating CSV from the first row')));

    logs.length = 0;
    requests.length = 0;
    await fs.writeFile(output, csvStringify([
      ['ID', 'Name', 'Description'],
      ['1', 'Nombre guardado', ''],
      ['2', 'Ya hecho', 'Ya completo'],
      ['3', '', '---'],
    ]));
    await processCsvDocument(input, output, 'en', 'es', { mode: 'strict', overwrite: true });
    assert(requests.length > 1);
    assert.equal(csvParse(await fs.readFile(output, 'utf8'))[1][1], 'Translated Keep name');
    assert(logs.some(line => line.includes('--overwrite discards partial progress')));
    assert(logs.some(line => /Translated \(\d+(?:\.\d+)?(?:ms|s)\): "Keep name" -> "Translated Keep name"/.test(line)));
    assert(logs.some(line => /Row 1\/3 translated \(2 fields, \d+(?:\.\d+)?(?:ms|s)\)/.test(line)));

    await fs.writeFile(output, csvStringify([
      ['ID', 'Name', 'Description'],
      ['1', 'Nombre guardado', ''],
      ['2', 'Ya hecho', 'Ya completo'],
      ['3', '', '---'],
    ]));
    requests.length = 0;
    await runCli(['node', 'cli', '-i', input, '-l', 'es', '--mode', 'general', '--overwrite']);
    assert.equal(requests.length, 2);
    assert.equal(csvParse(await fs.readFile(output, 'utf8'))[1][1], 'Translated Keep name');

    const schemaInput = path.join(testDir, 'observability-schema_en.csv');
    const schemaOutput = path.join(testDir, 'observability-schema_es.csv');
    await fs.writeFile(schemaInput, 'id,name,description\n1,First,Second\n2,Third,Fourth\n');
    await fs.writeFile(schemaOutput, 'id,name,description\n1,Primero,\n2,Tercero,Cuarto\n');
    logs.length = 0;
    requests.length = 0;
    await processCsvDocument(schemaInput, schemaOutput, 'en', 'es', {
      mode: 'general', schema: z.object({ id: z.string(), name: z.string(), description: z.string() }),
    });
    assert.deepEqual(csvParse(await fs.readFile(schemaOutput, 'utf8')), [
      ['id', 'name', 'description'], ['1', 'Primero', 'Translated Second'], ['2', 'Tercero', 'Cuarto'],
    ]);
    assert.deepEqual(Object.keys(JSON.parse(requests[0])), ['description']);
    assert(logs.some(line => line.includes('• description: "Second" -> "Translated Second"')));
    assert(logs.some(line => line.includes('Row 3/3 skipped (already translated')));
    assert(logs.some(line => line.includes('Finished ES (Spanish) for observability-schema_en.csv in ') && duration.test(line)));

    logs.length = 0;
    requests.length = 0;
    await processCsvDocument(schemaInput, schemaOutput, 'en', 'es', {
      mode: 'general', schema: z.object({ id: z.string(), name: z.string(), description: z.string() }),
    });
    assert.equal(requests.length, 2);
    assert.equal(csvParse(await fs.readFile(schemaOutput, 'utf8'))[1][1], 'Translated First');
    assert(logs.some(line => line.includes('Regenerating CSV from the first row')));
    await fs.writeFile(schemaOutput, 'id,name,description\n1,Primero,\n2,Tercero,Cuarto\n');
    requests.length = 0;
    await processCsvDocument(schemaInput, schemaOutput, 'en', 'es', {
      mode: 'general', schema: z.object({ id: z.string(), name: z.string(), description: z.string() }), overwrite: true,
    });
    assert.equal(requests.length, 2);
    assert.equal(csvParse(await fs.readFile(schemaOutput, 'utf8'))[1][1], 'Translated First');

    const interruptedInput = path.join(testDir, 'observability-interrupted_en.csv');
    const interruptedOutput = path.join(testDir, 'observability-interrupted_es.csv');
    await fs.writeFile(interruptedInput, 'id,name\n1,First\n2,Second\n3,Third\n');
    await fs.writeFile(interruptedOutput, 'id,name\n1,\n2,\n3,Guardado\n');
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const text = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
      if (text === 'Second') return new Response('', { status: 401 });
      return new Response(JSON.stringify({ choices: [{ message: { content: `Translated ${text}` } }] }));
    };
    const originalError = console.error;
    console.error = () => {};
    try {
      await assert.rejects(processCsvDocument(interruptedInput, interruptedOutput, 'en', 'es', { mode: 'strict' }), /HTTP 401/);
    } finally {
      console.error = originalError;
    }
    assert.deepEqual(csvParse(await fs.readFile(interruptedOutput, 'utf8')), [
      ['id', 'name'], ['1', 'Translated First'], ['2', ''], ['3', 'Guardado'],
    ]);

    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const text = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
      requests.push(text);
      return new Response(JSON.stringify({ choices: [{ message: { content: `Translated ${text}` } }] }));
    };
    const mdocInput = path.join(testDir, 'observability_en.mdoc');
    const mdocOutput = resolveOutputPath(mdocInput, 'es', 'en');
    await fs.writeFile(mdocInput, `---\ntitle: "${'Long title '.repeat(12)}"\n---\n\nExample paragraph.\n`);
    await fs.writeFile(mdocOutput, 'Existing document');
    logs.length = 0;
    requests.length = 0;
    await runCli(['node', 'cli', '-i', mdocInput, '-l', 'es', '--debug']);
    assert.equal(requests.length, 2);
    assert.notEqual(await fs.readFile(mdocOutput, 'utf8'), 'Existing document');
    assert(logs.some(line => line.includes('Starting Markdoc from the first segment (no checkpoint)')));
    assert(logs.some(line => /Translated \(\d+(?:\.\d+)?(?:ms|s)\): "Long title.*\.\.\." -> "Translated Long title.*\.\.\."/.test(line)));
    assert(logs.some(line => line.includes('Finished ES (Spanish) for observability_en.mdoc in ') && duration.test(line)));

    await fs.writeFile(mdocOutput, 'Existing document');
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const text = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
      if (text === 'Example paragraph.') return new Response('', { status: 401 });
      return new Response(JSON.stringify({ choices: [{ message: { content: `Translated ${text}` } }] }));
    };
    console.error = () => {};
    try {
      await assert.rejects(runCli(['node', 'cli', '-i', mdocInput, '-l', 'es', '--debug']), /HTTP 401/);
    } finally {
      console.error = originalError;
    }
    const checkpointPath = `${mdocOutput}.translation-checkpoint.json`;
    const checkpoint = await fs.readFile(checkpointPath, 'utf8');
    assert.equal(await fs.readFile(mdocOutput, 'utf8'), 'Existing document');
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const text = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
      requests.push(text);
      return new Response(JSON.stringify({ choices: [{ message: { content: `Translated ${text}` } }] }));
    };
    requests.length = 0;
    logs.length = 0;
    await runCli(['node', 'cli', '-i', mdocInput, '-l', 'es', '--debug']);
    assert.deepEqual(requests, ['Example paragraph.']);
    assert(logs.some(line => line.includes('Resuming Markdoc with 1 completed translation units')));
    assert(logs.some(line => line.includes('Skipped segment (checkpoint;')));
    await fs.writeFile(checkpointPath, checkpoint);
    logs.length = 0;
    requests.length = 0;
    await runCli(['node', 'cli', '-i', mdocInput, '-l', 'es', '--debug', '--overwrite']);
    assert.equal(requests.length, 2);
    assert(requests[0].startsWith('Long title '));
    assert(logs.some(line => line.includes('--overwrite discards checkpoint progress')));
    assert(!logs.some(line => line.includes('Skipped segment (checkpoint;')));
    await assert.rejects(fs.stat(checkpointPath), { code: 'ENOENT' });
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
}

async function testMarkdocResume(testDir: string) {
  const originalFetch = globalThis.fetch;
  const originalExitCode = process.exitCode;
  const input = path.join(testDir, 'resume-markdoc_en.mdoc');
  const output = resolveOutputPath(input, 'es', 'en');
  const checkpoint = `${output}.translation-checkpoint.json`;
  const originalOutput = '---\ntitle: Existing title\ndescription: Existing description\n---\n\nExisting content.\n';
  const source = `---
title: Original title
description: Original description
---

# Welcome heading

Repeated sentence.

{% activity contextForAI="Keep these instructions" %}
Use [this link](https://example.test) now.

{% textInput label="My answer" /%}
{% /activity %}

Repeated sentence.

Final paragraph.

{% notranslate %}
Keep this unchanged.
{% /notranslate %}
`;
  await fs.writeFile(input, source);
  await fs.writeFile(output, originalOutput);
  const requests: string[] = [];
  let started!: () => void;
  const requestStarted = new Promise<void>(resolve => { started = resolve; });
  const requestText = (init?: RequestInit): string => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    return body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
  };
  const response = (value: string): Response =>
    new Response(JSON.stringify({ choices: [{ message: { content: `${value} translated` } }] }));
  try {
    globalThis.fetch = async (_url, init) => {
      const value = requestText(init);
      requests.push(value);
      if (value !== 'Repeated sentence.') return response(value);
      started();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    };
    const run = runCli(['node', 'cli', '-i', input, '-l', 'es', '--debug']);
    await requestStarted;
    process.emit('SIGINT', 'SIGINT');
    const exitMock = mock.method(process, 'exit', ((code?: number) => {
      throw new Error(`forced exit ${code}`);
    }) as typeof process.exit);
    try {
      assert.throws(() => process.emit('SIGTERM', 'SIGTERM'), /forced exit 143/);
      assert.equal(exitMock.mock.calls.length, 1);
    } finally {
      exitMock.mock.restore();
    }
    await run;
    assert.equal(process.exitCode, 130);
    assert.equal(await fs.readFile(output, 'utf8'), originalOutput);
    assert(postSchema.safeParse(matter(await fs.readFile(output, 'utf8')).data).success);
    assert.deepEqual(requests, ['Original title', 'Original description', '# Welcome heading', 'Repeated sentence.']);
    const savedCheckpoint = await fs.readFile(checkpoint, 'utf8');
    assert.equal(JSON.parse(savedCheckpoint).items.length, 3);

    await fs.writeFile(input, `${source}\nChanged source.\n`);
    await assert.rejects(processMarkdocDocument(input, output, 'en', 'es'), /does not match the source or translation settings/);
    await fs.writeFile(input, source);
    await assert.rejects(processMarkdocDocument(input, output, 'en', 'es', { model: 'different-model' }),
      /does not match the source or translation settings/);
    await fs.writeFile(checkpoint, '{invalid');
    await assert.rejects(processMarkdocDocument(input, output, 'en', 'es'), /Invalid Markdoc checkpoint/);
    const mismatchedCheckpoint = JSON.parse(savedCheckpoint) as { items: { source: string }[] };
    mismatchedCheckpoint.items[1].source = 'Different description';
    await fs.writeFile(checkpoint, JSON.stringify(mismatchedCheckpoint));
    await assert.rejects(processMarkdocDocument(input, output, 'en', 'es'), /does not match document traversal/);
    await fs.writeFile(checkpoint, savedCheckpoint);

    requests.length = 0;
    globalThis.fetch = async (_url, init) => {
      const value = requestText(init);
      requests.push(value);
      return value === 'My answer' ? new Response('', { status: 503 }) : response(value);
    };
    const retryDelays = [...RETRY_DELAYS_MS];
    RETRY_DELAYS_MS.fill(0);
    try {
      await assert.rejects(processMarkdocDocument(input, output, 'en', 'es'), /HTTP 503/);
      assert.equal(requests.filter(value => value === 'My answer').length, retryDelays.length + 1);
    } finally {
      RETRY_DELAYS_MS.splice(0, RETRY_DELAYS_MS.length, ...retryDelays);
    }
    assert(!requests.includes('Original title') && !requests.includes('Original description') && !requests.includes('# Welcome heading'));
    assert(requests.includes('Repeated sentence.') && requests.includes('My answer'));
    assert.equal(await fs.readFile(output, 'utf8'), originalOutput);
    const afterFailure = JSON.parse(await fs.readFile(checkpoint, 'utf8')) as { items: { source: string }[] };
    assert(afterFailure.items.some(item => item.source === '# Welcome heading'));
    assert(!afterFailure.items.some(item => item.source === 'My answer'));

    requests.length = 0;
    globalThis.fetch = async (_url, init) => {
      const value = requestText(init);
      requests.push(value);
      return response(value);
    };
    await processMarkdocDocument(input, output, 'en', 'es');
    assert(!requests.includes('Original title') && !requests.includes('# Welcome heading'));
    assert(requests.includes('My answer') && requests.includes('Final paragraph.'));
    assert.equal(requests.filter(value => value === 'Repeated sentence.').length, 1);
    await assert.rejects(fs.stat(checkpoint), { code: 'ENOENT' });
    const completed = await fs.readFile(output, 'utf8');
    assert(postSchema.safeParse(matter(completed).data).success);
    assert(completed.includes('aiGenerated: true'));
    assert(completed.includes('label="My answer translated"'));
    assert(completed.includes('https://example.test'));
    assert(completed.includes('Keep this unchanged.'));

    const freshOutput = path.join(testDir, 'markdoc-fresh.mdoc');
    await processMarkdocDocument(input, freshOutput, 'en', 'es');
    assert.equal(await fs.readFile(freshOutput, 'utf8'), completed);

    const writeFailureOutput = path.join(testDir, 'markdoc-write-failure.mdoc');
    await fs.writeFile(writeFailureOutput, originalOutput);
    const realRename = fs.rename.bind(fs);
    const renameMock = mock.method(fs, 'rename', async (from: PathLike, to: PathLike) => {
      if (to === writeFailureOutput) throw new Error('simulated publication failure');
      return realRename(from, to);
    });
    try {
      await assert.rejects(processMarkdocDocument(input, writeFailureOutput, 'en', 'es'), /simulated publication failure/);
      assert.equal(await fs.readFile(writeFailureOutput, 'utf8'), originalOutput);
      await fs.stat(`${writeFailureOutput}.translation-checkpoint.json`);
    } finally {
      renameMock.mock.restore();
    }
    requests.length = 0;
    await processMarkdocDocument(input, writeFailureOutput, 'en', 'es');
    assert.deepEqual(requests, []);
    assert.equal(await fs.readFile(writeFailureOutput, 'utf8'), completed);
    await assert.rejects(fs.stat(`${writeFailureOutput}.translation-checkpoint.json`), { code: 'ENOENT' });

    const failedOutput = path.join(testDir, 'markdoc-failed.mdoc');
    globalThis.fetch = async () => new Response('', { status: 401 });
    await assert.rejects(processMarkdocDocument(input, failedOutput, 'en', 'es'), /HTTP 401/);
    await assert.rejects(fs.stat(failedOutput), { code: 'ENOENT' });
  } finally {
    globalThis.fetch = originalFetch;
    process.exitCode = originalExitCode;
  }
}

async function testResilience(testDir: string) {
  const originalFetch = globalThis.fetch;
  const originalExitCode = process.exitCode;
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
  try {
    const waits: number[] = [];
    let attempts = 0;
    await assert.rejects(retryTransient(async () => {
      attempts++;
      throw new TransientRequestError('temporary');
    }, undefined, async delay => { waits.push(delay); }), /temporary/);
    assert.equal(attempts, RETRY_DELAYS_MS.length + 1);
    assert.deepEqual(waits, RETRY_DELAYS_MS);
    assert(RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0) <= 2 * 60 * 60 * 1000);
    assert(RETRY_DELAYS_MS.at(-1)! >= 60 * 60 * 1000);

    attempts = 0;
    const config = resolveTranslationConfig({}, {});
    globalThis.fetch = async () => {
      attempts++;
      if (attempts === 1) throw new TypeError('network down');
      if (attempts === 2) return new Response('', { status: 429 });
      if (attempts === 3) return new Response('', { status: 503 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'done' } }] }));
    };
    assert.equal(await chatCompletion(config, []), 'done');
    assert.equal(attempts, 4);
    attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      if (attempts === 1) {
        return new Response(new ReadableStream({
          start(controller) { controller.error(new TypeError('response stream failed')); },
        }));
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'recovered' } }] }));
    };
    assert.equal(await chatCompletion(config, []), 'recovered');
    assert.equal(attempts, 2);
    globalThis.fetch = async () => { attempts++; return new Response('', { status: 401 }); };
    attempts = 0;
    await assert.rejects(translateText('A translatable sentence', 'en', 'es'), /HTTP 401/);
    assert.equal(attempts, 1);

    const abort = new AbortController();
    globalThis.fetch = async () => new Response('', { status: 503 });
    const retrying = chatCompletion(config, [], abort.signal);
    await new Promise(resolve => setImmediate(resolve));
    abort.abort(new Error('stop waiting'));
    await assert.rejects(retrying, /stop waiting/);

    const input = path.join(testDir, 'resume_en.csv');
    const output = path.join(testDir, 'resume_es.csv');
    await fs.writeFile(input, 'ID,description,extra\n1,First,One\n2,Second,Two\n3,Third,Three\n');
    const requests: string[] = [];
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const value = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
      requests.push(value);
      if (value === 'Two') return new Response('', { status: 401 });
      return new Response(JSON.stringify({ choices: [{ message: { content: `translated ${value}` } }] }));
    };
    await assert.rejects(processCsvDocument(input, output, 'en', 'es'), /HTTP 401/);
    assert.deepEqual(csvParse(await fs.readFile(output, 'utf8')), [
      ['ID', 'description', 'extra'], ['1', 'translated First', 'translated One'],
    ]);
    requests.length = 0;
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const value = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
      requests.push(value);
      return new Response(JSON.stringify({ choices: [{ message: { content: `translated ${value}` } }] }));
    };
    await processCsvDocument(input, output, 'en', 'es');
    assert.deepEqual(requests, ['Second', 'Two', 'Third', 'Three']);
    assert.equal(csvParse(await fs.readFile(output, 'utf8')).length, 4);

    const categoryInput = path.join(testDir, 'resume-categories_en.csv');
    const categoryOutput = path.join(testDir, 'resume-categories_es.csv');
    const categorySchema = z.object({
      list: commaSeparatedList({ category: true }),
      country: z.string().meta({ category: true }),
      description: z.string(),
    });
    await fs.writeFile(categoryInput, csvStringify([
      ['list', 'country', 'description'],
      ['Health, Mobility', 'Belgium', 'First'],
      ['health, MOBILITY', 'BELGIUM', 'Second'],
    ]));
    await fs.writeFile(categoryOutput, csvStringify([
      ['list', 'country', 'description'],
      ['Salud, Movilidad', 'Belgica', 'translated First'],
    ]));
    requests.length = 0;
    await processCsvDocument(categoryInput, categoryOutput, 'en', 'es', { schema: categorySchema });
    assert.deepEqual(requests, ['Second']);
    assert.deepEqual(csvParse(await fs.readFile(categoryOutput, 'utf8'))[2],
      ['Salud, Movilidad', 'Belgica', 'translated Second']);
    await fs.writeFile(categoryOutput, csvStringify([
      ['list', 'country', 'description'],
      ['Salud', 'Belgica', 'translated First'],
    ]));
    await assert.rejects(processCsvDocument(categoryInput, categoryOutput, 'en', 'es', { schema: categorySchema }),
      /category list "list" has inconsistent item counts/);

    const customCategorySchema = z.object({ list: commaSeparatedList({ category: true, separator: ' | ' }) });
    await fs.writeFile(categoryInput, csvStringify([['list'], ['Health, Mobility'], ['health, MOBILITY']]));
    await fs.writeFile(categoryOutput, csvStringify([['list'], ['Salud | Movilidad']]));
    requests.length = 0;
    await processCsvDocument(categoryInput, categoryOutput, 'en', 'es', { schema: customCategorySchema });
    assert.deepEqual(requests, []);
    assert.deepEqual(csvParse(await fs.readFile(categoryOutput, 'utf8'))[2], ['Salud | Movilidad']);

    await fs.writeFile(output, '"Wrong","description","extra"\n');
    await assert.rejects(processCsvDocument(input, output, 'en', 'es'), /headers do not match/);

    const signalInput = path.join(testDir, 'signal_en.csv');
    const signalOutput = path.join(testDir, 'signal_es.csv');
    await fs.writeFile(signalInput, 'ID,description\n1,First\n2,Second\n3,Third\n');
    let requestStarted!: () => void;
    const started = new Promise<void>(resolve => { requestStarted = resolve; });
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const value = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
      if (value === 'First') return new Response(JSON.stringify({ choices: [{ message: { content: 'Primero' } }] }));
      requestStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    };
    const run = runCli(['node', 'cli', '-i', signalInput, '-l', 'es', '--debug']);
    await started;
    assert.deepEqual(csvParse(await fs.readFile(signalOutput, 'utf8')), [['ID', 'description'], ['1', 'Primero']]);
    process.emit('SIGINT', 'SIGINT');
    await run;
    assert.equal(process.exitCode, 130);
    assert.deepEqual(csvParse(await fs.readFile(signalOutput, 'utf8')), [['ID', 'description'], ['1', 'Primero']]);

    let secondStarted!: () => void;
    const startedAgain = new Promise<void>(resolve => { secondStarted = resolve; });
    globalThis.fetch = async (_url, init) => {
      secondStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    };
    const exitMock = mock.method(process, 'exit', ((code?: number) => {
      throw new Error(`forced exit ${code}`);
    }) as typeof process.exit);
    try {
      const secondRun = runCli(['node', 'cli', '-i', signalInput, '-l', 'es', '--debug']);
      await startedAgain;
      process.emit('SIGTERM', 'SIGTERM');
      assert.throws(() => process.emit('SIGTERM', 'SIGTERM'), /forced exit 143/);
      await secondRun;
      assert.equal(process.exitCode, 143);
      assert.equal(exitMock.mock.calls.length, 1);
    } finally {
      exitMock.mock.restore();
    }
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    process.exitCode = originalExitCode;
  }
}

async function runTests(testDir: string, originalFetch: typeof fetch) {

  const protectedSample = 'Visit https://example.test/path and #topic by @person';
  for (const token of ['https://example.test/path', '#topic', '@person']) {
    assert(PROTECTED_PATTERNS.some(pattern => protectedSample.match(pattern)?.includes(token)));
  }

  // Verify Output Path Resolution
  // CSV path resolution
  const csvOut = resolveOutputPath('packages/web/src/content/ai-solutions/ai-solutions_en.csv', 'es');
  assert(csvOut.endsWith('ai-solutions_es.csv'), 'CSV output should end with ai-solutions_es.csv');

  // Markdoc path resolution
  const mdocOut = resolveOutputPath('packages/admin/src/content/en/posts/post-1.mdoc', 'de');
  assert(mdocOut.replace(/\\/g, '/').includes('de/posts'), 'Markdoc output should have de/posts segment');

  // Verify CSV processing.
  await fs.mkdir(testDir, { recursive: true });
  const testCsvInput = path.join(testDir, 'test_en.csv');
  const testCsvOutput = path.join(testDir, 'test_es.csv');

  const csvContent = `"ID","Name","Link/URL","Brief Description","Registration Required","Costs/Monetization"
"1","Test Tool","https://example.com","A wonderful tool for learning","no","Free"
`;
  await fs.writeFile(testCsvInput, csvContent, 'utf-8');

  const initialRequests: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const input = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
    initialRequests.push(input);
    return new Response(JSON.stringify({ choices: [{ message: { content: input } }] }));
  };
  await processCsvDocument(testCsvInput, testCsvOutput, 'en', 'es', {
    endpoint: 'http://localhost:9999',
    model: 'dummy',
  });

  const generatedCsv = await fs.readFile(testCsvOutput, 'utf-8');
  assert(generatedCsv.includes('"ID","Name","Link/URL","Brief Description","Registration Required","Costs/Monetization"'), 'Headers preserved');
  assert(generatedCsv.includes('"Test Tool"'), 'Row values preserved');

  // Verify Markdoc processing.
  const testMdocInput = path.join(testDir, 'test_post.mdoc');
  const testMdocOutput = path.join(testDir, 'test_post_out.mdoc');

  const mdocContent = `---
title: Original Title
description: Original Description
---

# Welcome

This is a test paragraph with **bold** text.

{% notranslate %}
Keep this text exactly as is.
{% /notranslate %}
`;
  await fs.writeFile(testMdocInput, mdocContent, 'utf-8');

  await processMarkdocDocument(testMdocInput, testMdocOutput, 'en', 'es', {
    endpoint: 'http://localhost:9999',
    model: 'dummy',
  });

  const generatedMdoc = await fs.readFile(testMdocOutput, 'utf-8');
  assert(generatedMdoc.includes('aiGenerated: true'), 'Frontmatter contains aiGenerated: true');
  assert(generatedMdoc.includes('title: Original Title'), 'Frontmatter keys preserved');
  assert(generatedMdoc.includes('Keep this text exactly as is'), 'notranslate block preserved');

  // Verify CSV skipColumns Option
  const sampleHeaders = ['ID', 'Name', 'Company/ Responsible Entity / Creator', 'Brief Description', 'Link/URL'];
  assert(!DEFAULT_SKIP_COLUMNS.has('registrationrequired'));
  assert(!DEFAULT_SKIP_COLUMNS.has('registration required'));
  assert(!DEFAULT_SKIP_COLUMNS.has('link/url'));

  // resolveTranslatableHeaders with skipColumns in auto mode
  const autoResolved = resolveTranslatableHeaders(sampleHeaders, undefined, ['Name', 'Company/ Responsible Entity / Creator']);
  assert.deepStrictEqual(
    autoResolved,
    ['Brief Description', 'Link/URL'],
    'skipColumns and DEFAULT_SKIP_COLUMNS should both be excluded in auto mode',
  );

  // resolveTranslatableHeaders with skipColumns in explicit mode (case-insensitive & trimmed)
  const explicitResolved = resolveTranslatableHeaders(sampleHeaders, ['Name', 'Brief Description'], ['  name  ']);
  assert.deepStrictEqual(
    explicitResolved,
    ['Brief Description'],
    'skipColumns should exclude columns even when explicitly requested',
  );

  // processCsvDocument with skipColumns option
  const testCsvSkipInput = path.join(testDir, 'test_skip_en.csv');
  const testCsvSkipOutput = path.join(testDir, 'test_skip_es.csv');
  const skipCsvContent = `"ID","Name","Brief Description"
"1","Skip Me","Translate Me"
`;
  await fs.writeFile(testCsvSkipInput, skipCsvContent, 'utf-8');

  initialRequests.length = 0;
  await processCsvDocument(testCsvSkipInput, testCsvSkipOutput, 'en', 'es', {
      endpoint: 'http://localhost:9999',
      model: 'dummy',
      skipColumns: ['Name'],
    });

  const generatedSkipCsv = await fs.readFile(testCsvSkipOutput, 'utf-8');
  assert(generatedSkipCsv.includes('"Skip Me"'), 'Skipped column value preserved');
  assert(generatedSkipCsv.includes('"Translate Me"'), 'Processed column value preserved');
  assert(initialRequests.includes('Translate Me'), 'Unskipped column should be processed for translation');
  assert(!initialRequests.includes('Skip Me'), 'Skipped column (Name) should NOT be processed for translation');

  // Translate textInput labels without translating AI instructions or protected content.
  const labelInput = path.join(testDir, 'label_en.mdoc');
  const labelOutput = path.join(testDir, 'label_es.mdoc');
  await fs.writeFile(labelInput, `{% activity contextForAI="Accept personal answers" %}
Write your answer.

{% textInput label="My answer" /%}
{% textInput /%}
{% /activity %}

{% notranslate %}
{% textInput label="Protected label" /%}
{% /notranslate %}
`, 'utf-8');
  const prompts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    prompts.push(body.messages.at(-1)!.content);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Translated answer' } }] }));
  };
  try {
    await processMarkdocDocument(labelInput, labelOutput, 'en', 'es');
  } finally {
    globalThis.fetch = originalFetch;
  }
  const translatedLabels = await fs.readFile(labelOutput, 'utf-8');
  assert(translatedLabels.includes('label="Translated answer"'), 'Text input label translated');
  assert(translatedLabels.includes('contextForAI="Accept personal answers"'), 'AI guidance stays in English');
  assert(translatedLabels.includes('label="Protected label"'), 'Protected labels stay unchanged');
  assert(translatedLabels.includes('\nTranslated answer\n'), 'Activity content translated');
  assert.strictEqual(prompts.length, 2, 'The activity content and unprotected label are translated');

  // Translate quiz answer explanations while preserving the wrapper structure.
  const quizInput = path.join(testDir, 'quiz_en.mdoc');
  const quizOutput = path.join(testDir, 'quiz_es.mdoc');
  await fs.writeFile(quizInput, `{% question %}
Pick one.

{% answer isCorrect=true explanation="Because." %}
First option
{% /answer %}
{% answer isCorrect=false %}
Second option
{% /answer %}
{% /question %}
`, 'utf-8');
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'Translated' } }] }));
  try {
    await processMarkdocDocument(quizInput, quizOutput, 'en', 'es');
  } finally {
    globalThis.fetch = originalFetch;
  }
  const translatedQuiz = await fs.readFile(quizOutput, 'utf-8');
  assert(translatedQuiz.includes('{% answer isCorrect=true explanation="Translated" %}\nTranslated\n{% /answer %}'), 'Answer explanation and body translated');
  assert(translatedQuiz.includes('{% answer isCorrect=false %}\nTranslated\n{% /answer %}'), 'Answer structure preserved');
  assert(translatedQuiz.includes('{% question %}\nTranslated\n'), 'Question prompt translated');

  // The bibliography tag validates standalone and nested, and only its optional title attribute is translated.
  for (const source of [
    '{% bibliography %}\n- Entry\n{% /bibliography %}\n',
    '{% slideshow %}\n{% slide %}\n{% bibliography title="Reading" %}\n- Entry\n{% /bibliography %}\n{% /slide %}\n{% /slideshow %}\n',
  ]) {
    const { bibliography, slide, slideshow } = markdocTagAttributes;
    const errors = Markdoc.validate(Markdoc.parse(source), {
      tags: { bibliography, slide, slideshow },
    });
    assert.deepStrictEqual(errors, [], 'Bibliography validates without parent restrictions');
  }

  const bibliographyInput = path.join(testDir, 'bibliography_en.mdoc');
  const bibliographyOutput = path.join(testDir, 'bibliography_es.mdoc');
  await fs.writeFile(bibliographyInput, `{% bibliography title="Further reading" %}
- [A title](https://example.org/work)
{% /bibliography %}

{% bibliography %}
- Another entry
{% /bibliography %}
`, 'utf-8');
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'Translated' } }] }));
  try {
    await processMarkdocDocument(bibliographyInput, bibliographyOutput, 'en', 'es');
  } finally {
    globalThis.fetch = originalFetch;
  }
  const translatedBibliography = await fs.readFile(bibliographyOutput, 'utf-8');
  assert(translatedBibliography.includes('{% bibliography title="Translated" %}'), 'Bibliography title translated');
  assert(translatedBibliography.includes('[Translated](https://example.org/work)'), 'Bibliography link URL preserved');
  assert(translatedBibliography.includes('{% bibliography %}'), 'No title is added when omitted');

  // Protected terms are ordered longest first without mutating project configuration.
  const originalTerms = [...protectedTerms];
  const requests: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const input = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
    requests.push(input);
    return new Response(JSON.stringify({ choices: [{ message: { content: input } }] }));
  };
  try {
    // Patterns are initialized at import time, so load separate modules for each configuration.
    protectedTerms.splice(0);
    const emptyModulePath = '../src/utils/llm-translator/translator.js?empty-protected-terms';
    const emptyTranslator: typeof import('../src/utils/llm-translator/translator.js') = await import(emptyModulePath);
    assert(!emptyTranslator.PROTECTED_PATTERNS.some(pattern => pattern.source.startsWith('(?<!')));
    assert.strictEqual(await emptyTranslator.translateText('Explain xylo-wise and xylo.', 'en', 'es'), 'Explain xylo-wise and xylo.');
    assert.strictEqual(requests[0], 'Explain xylo-wise and xylo.');

    const syntheticTerms = ['xylo', 'xylo-wise', 'C++'];
    protectedTerms.push(...syntheticTerms);
    const customModulePath = '../src/utils/llm-translator/translator.js?custom-protected-terms';
    const customTranslator: typeof import('../src/utils/llm-translator/translator.js') = await import(customModulePath);
    assert.deepStrictEqual(protectedTerms, syntheticTerms, 'Building patterns must not reorder the configured terms');
    const termPatterns = customTranslator.PROTECTED_PATTERNS.filter(pattern => pattern.source.startsWith('(?<!'));
    assert.deepStrictEqual(termPatterns.map(pattern => pattern.source), [
      '(?<![\\p{L}\\p{N}])xylo-wise(?![\\p{L}\\p{N}])',
      '(?<![\\p{L}\\p{N}])xylo(?![\\p{L}\\p{N}])',
      '(?<![\\p{L}\\p{N}])C\\+\\+(?![\\p{L}\\p{N}])',
    ]);
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const input = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
      requests.push(input);
      return new Response(JSON.stringify({ choices: [{ message: { content: `${input} ${input.match(PLACEHOLDER_REGEX)?.[0] ?? ''}` } }] }));
    };
    const text = 'Explain xylo-wise, xylo; axylo xylo2 éxylo xyloñ C++ C--.';
    const result = await customTranslator.translateText(text, 'en', 'es');
    // Compare against a normalized request so the test does not depend on the concrete placeholder format.
    const normalizedRequest = requests[1].replace(new RegExp(PLACEHOLDER_REGEX.source, 'g'), '<PLACEHOLDER>');
    assert.strictEqual(normalizedRequest, 'Explain <PLACEHOLDER>, <PLACEHOLDER>; axylo xylo2 éxylo xyloñ <PLACEHOLDER> C--.');
    assert.strictEqual(result, `${text} xylo-wise`);
  } finally {
    protectedTerms.splice(0, protectedTerms.length, ...originalTerms);
    globalThis.fetch = originalFetch;
  }

  await testSyntheticGlossary(originalFetch);

  const base = z.string().meta({ description: 'Existing', translate: false });
  const annotated = withMeta(withMeta(base, { csvHeader: 'Column' }), { separator: '; ' });
  assert.deepStrictEqual(annotated.meta(), {
    description: 'Existing', translate: false, csvHeader: 'Column', separator: '; ',
  });
  assert.deepStrictEqual(base.meta(), { description: 'Existing', translate: false });
  assert.deepStrictEqual(commaSeparatedList().parse(' first, second ,third '), ['first', 'second', 'third']);
  assert.deepStrictEqual(commaSeparatedList({ separator: '; ', csvHeader: 'List' }).meta(), {
    separator: '; ', csvHeader: 'List',
  });
  assert.strictEqual(aiSolutionSchema.shape.thematicAreas.meta()?.category, true);
  assert.strictEqual(aiSolutionSchema.shape.availableLanguages.meta()?.category, true);
  assert.strictEqual(aiSolutionSchema.shape.countryOfOrigin.meta()?.category, true);
  assert.strictEqual(aiSolutionSchema.shape.keywords.meta()?.separator, ', ');
  assert.strictEqual(await loadSchema('aiSolutionSchema'), aiSolutionSchema);
  await assert.rejects(loadSchema('notASchema'), /Unknown schema "notASchema"/);

  // Exercise discovery and the CSV pipeline together through the CLI.
  const schemaInput = path.join(testDir, 'schema_en.csv');
  const solutionHeaders = ['ID', 'NAME', 'Company', 'Link', 'Description', 'Areas', 'Usage', 'Barriers',
    'Keywords', 'Type', 'Available', 'Country', 'Languages', 'Accessibility', 'Registration', 'Costs'];
  const solutionGuide = ['Guide id', '', '', '', '', 'Guide list, examples', '', '', '', '', '', '', '', '', 'Guide yes or no', ''];
  const solutionData = ['1', 'Tool', 'Creator', 'not a URL', 'Helpful tool', ' Health,  Learning ', '', '',
    'one, two', '', '', '', 'English, Spanish', '', 'no', 'Unmatched'];
  await fs.writeFile(schemaInput, csvStringify([solutionHeaders, solutionGuide, solutionData]));
  const translatedInputs: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const input = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
    translatedInputs.push(input);
    return new Response(JSON.stringify({ choices: [{ message: { content: `translated ${input}` } }] }));
  };
  try {
    await runCli(['node', 'cli', '-i', schemaInput, '-l', 'es', '--schema', 'aiSolutionSchema', '--debug']);
    const output: string[][] = csvParse(await fs.readFile(path.join(testDir, 'schema_es.csv'), 'utf-8'));
    assert.deepStrictEqual(output, [
      solutionHeaders,
      ['translated Guide id', '', '', '', '', 'translated Guide list, examples', '', '', '', '', '', '', '', '', 'translated Guide yes or no', ''],
      ['1', 'Tool', 'Creator', 'not a URL', 'translated Helpful tool', ' translated Health,  translated Learning ', '', '',
        'translated one, translated two', '', '', '', 'translated English, translated Spanish', '', 'no', 'translated Unmatched'],
    ]);
    assert.deepStrictEqual(translatedInputs, ['Guide id', 'Guide list, examples', 'Guide yes or no', 'Helpful tool', 'Health',
      'Learning', 'one', 'two', 'English', 'Spanish', 'Unmatched']);

    const customInput = path.join(testDir, 'custom_en.csv');
    const customOutput = path.join(testDir, 'custom_es.csv');
    await fs.writeFile(customInput, '"list","web","flag","plain"\n" a, b ","invalid url","true","text"\n');
    await processCsvDocument(customInput, customOutput, 'en', 'es', {
      schema: z.object({
        list: commaSeparatedList({ separator: ' | ' }),
        web: z.url().optional(),
        flag: z.string().transform(value => value === 'true'),
        plain: z.string().meta({ translate: false }),
      }),
    });
    const customRows = csvParse(await fs.readFile(customOutput, 'utf-8'), { columns: true });
    assert.deepStrictEqual(customRows[0], {
      list: 'translated a | translated b', web: 'invalid url', flag: 'true', plain: 'text',
    });

    const guideRows = [
      ['identifier', ' LIST HEADER ', 'flag', 'web'],
      ['First identifier', 'Guide one, two', 'Guide boolean', 'Guide web'],
      ['Second identifier', 'Guide three,\nfour', 'Guide flag', 'Guide URL'],
      ['data id', 'one, two', 'yes', 'invalid url'],
    ];
    const cases: { selection: boolean | number | number[] | undefined; translated: number[] }[] = [
      { selection: undefined, translated: [] },
      { selection: false, translated: [] },
      { selection: true, translated: [0, 1, 2] },
      { selection: 1, translated: [1] },
      { selection: [0, 2], translated: [0, 2] },
    ];
    for (const headerMode of ['named', 'positional'] as const) {
      for (const { selection, translated } of cases) {
        const schema = z.object({
          identifier: z.string().meta({ translate: false }),
          list: commaSeparatedList({ csvHeader: 'List Header' }),
          flag: z.string().transform(value => value === 'yes'),
          web: z.url(),
        }).meta({ skipRows: 3, headerMode, translateSkippedRows: selection });
        const input = csvStringify(guideRows);
        const parsed = csvParse<Record<string, string>>(input, getCsvParserOptions(schema));
        assert.deepStrictEqual(parsed, [{ identifier: 'data id', list: 'one, two', flag: 'yes', web: 'invalid url' }]);
        const inputPath = path.join(testDir, 'guides_en.csv');
        const outputPath = path.join(testDir, 'guides_es.csv');
        await fs.writeFile(inputPath, input);
        await processCsvDocument(inputPath, outputPath, 'en', 'es', { schema });
        const result: string[][] = csvParse(await fs.readFile(outputPath, 'utf-8'));
        const expected = guideRows.map((row, index) => {
          if (index === 3) return ['data id', 'translated one, translated two', 'yes', 'invalid url'];
          return translated.includes(index) ? row.map(cell => {
            const leading = cell.match(/^\s*/)?.[0] ?? '';
            const trailing = cell.match(/\s*$/)?.[0] ?? '';
            return `${leading}translated ${cell.trim()}${trailing}`;
          }) : row;
        });
        assert.deepStrictEqual(result, expected, `${headerMode} with ${JSON.stringify(selection)}`);
      }
    }

    const defaults = getCsvSchemaMetadata(z.object({ value: z.string() }));
    assert.deepStrictEqual(defaults, { skipRows: 0, headerMode: 'named', translateSkippedRows: false });
    const positional = z.object({ list: commaSeparatedList(), flag: z.string() }).meta({ headerMode: 'positional' });
    assert.deepStrictEqual(csvParse<Record<string, string>>('one,two\nthree,four\n', getCsvParserOptions(positional)), [
      { list: 'one', flag: 'two' }, { list: 'three', flag: 'four' },
    ]);
    const named = z.object({ value: z.string().meta({ csvHeader: 'Label' }) });
    assert.deepStrictEqual(csvParse<Record<string, string>>(' LABEL \nhello\n', getCsvParserOptions(named)), [{ value: 'hello' }]);
    assert.throws(() => getCsvSchemaMetadata(z.object({}).meta({ skipRows: -1 })));

    const irregularInput = path.join(testDir, 'irregular_en.csv');
    const irregularOutput = path.join(testDir, 'irregular_es.csv');
    const irregularRows = [['same', 'same', 'extra'], ['one', 'two'], ['three', 'four', 'five', 'six']];
    await fs.writeFile(irregularInput, csvStringify(irregularRows));
    await processCsvDocument(irregularInput, irregularOutput, 'en', 'es', {
      schema: z.object({ first: z.string(), second: z.string() }).meta({ skipRows: 1, headerMode: 'positional' }),
    });
    assert.deepStrictEqual(csvParse(await fs.readFile(irregularOutput, 'utf-8'), { relax_column_count: true }), [
      irregularRows[0], ['translated one', 'translated two'], ['translated three', 'translated four', 'translated five', 'translated six'],
    ]);

    await fs.writeFile(irregularInput, '"ID","Name"\n"first value","second value"\n');
    await processCsvDocument(irregularInput, irregularOutput, 'en', 'es', {
      schema: z.object({ title: z.string(), description: z.string() }).meta({ skipRows: 1, headerMode: 'positional' }),
      columnsToTranslate: [],
    });
    assert.deepStrictEqual(csvParse(await fs.readFile(irregularOutput, 'utf-8')), [
      ['ID', 'Name'], ['translated first value', 'translated second value'],
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Category translations are cached per field and run, including sanitized list items.
  const categorySchema = z.object({
    areas: commaSeparatedList({ category: true }),
    country: z.string().meta({ category: true }),
    other: withMeta(z.string(), { category: true }),
    keywords: commaSeparatedList(),
    untouched: z.string().meta({ category: true, translate: false }),
  });
  const categoryInput = path.join(testDir, 'categories_en.csv');
  const categoryOutput = path.join(testDir, 'categories_it.csv');
  const categoryRows = [
    ['areas', 'country', 'other', 'keywords', 'untouched'],
    ['  Home Autonomy , Mobility  ', '  Belgium ', 'Belgium', 'Home Autonomy', 'Belgium'],
    ['home autonomy,  MOBILITY', '\tBELGIUM  ', ' BELGIUM ', 'Home Autonomy', 'Belgium'],
  ];
  await fs.writeFile(categoryInput, csvStringify(categoryRows));
  const categoryRequests: string[] = [];
  const categoryWarnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { categoryWarnings.push(args.map(String).join(' ')); };
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const input = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
    categoryRequests.push(input);
    const translation = input === 'Home Autonomy' ? 'Casa, autonomia' : `translated ${input}`;
    return new Response(JSON.stringify({ choices: [{ message: { content: translation } }] }));
  };
  try {
    await processCsvDocument(categoryInput, categoryOutput, 'en', 'it', { schema: categorySchema });
    const output: string[][] = csvParse(await fs.readFile(categoryOutput, 'utf-8'));
    assert.deepStrictEqual(output, [
      categoryRows[0],
      ['  Casa; autonomia , translated Mobility  ', '  translated Belgium ', 'translated Belgium', 'Casa; autonomia', 'Belgium'],
      ['Casa; autonomia,  translated Mobility', '\ttranslated Belgium  ', ' translated Belgium ', 'Casa; autonomia', 'Belgium'],
    ]);
    assert.deepStrictEqual(categoryRequests, ['Home Autonomy', 'Mobility', 'Belgium', 'Belgium', 'Home Autonomy', 'Home Autonomy']);
    assert.deepStrictEqual(categorySchema.shape.areas.parse(output[1][0]), ['Casa; autonomia', 'translated Mobility']);
    assert.deepStrictEqual(categorySchema.shape.keywords.parse(output[1][3]), ['Casa; autonomia']);
    assert.strictEqual(categoryWarnings.length, 3, 'A cached item warns once; non-categorical items warn each time');
    assert(categoryWarnings[0].includes('areas') && categoryWarnings[0].includes('en -> it') &&
      categoryWarnings[0].includes('Home Autonomy') && categoryWarnings[0].includes('Casa, autonomia') &&
      categoryWarnings[0].includes('Casa; autonomia'), 'Warning describes the sanitized translation');

    await processCsvDocument(categoryInput, categoryOutput, 'en', 'fr', { schema: categorySchema });
    assert.strictEqual(categoryRequests.length, 12, 'A new translation run does not reuse cached entries');
    assert(categoryWarnings[3].includes('en -> fr'));

    const semicolonSchema = z.object({
      list: z.string().transform(value => value.split(';').map(item => item.trim())).meta({ separator: '; ', category: true }),
    });
    await fs.writeFile(categoryInput, csvStringify([['list'], ['Home Autonomy; Mobility']]));
    globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'one; two' } }] }));
    await processCsvDocument(categoryInput, categoryOutput, 'en', 'it', { schema: semicolonSchema });
    const semicolonRows: string[][] = csvParse(await fs.readFile(categoryOutput, 'utf-8'));
    assert.deepStrictEqual(semicolonSchema.shape.list.parse(semicolonRows[1][0]), ['one: two', 'one: two']);
  } finally {
    console.warn = originalWarn;
    globalThis.fetch = originalFetch;
  }

}

async function testSyntheticGlossary(originalFetch: typeof fetch) {
  const source = 'ZZQX';
  const longer = `${source}-ZZ`;
  const target = 'WWQY';
  const longerTarget = 'VVQZ';
  const fixture = `term_en,term_fr\n${source},${target}\n${longer},${longerTarget}\n`;
  glossaryFixture = fixture;
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  const requests: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const input = body.messages.at(-1)!.content.split('\n\n\n').at(-1)!;
    requests.push(input);
    return new Response(JSON.stringify({ choices: [{ message: { content: input } }] }));
  };
  try {
    assert.strictEqual(await translateText(`  ${source} ${source}s ${longer}  `, 'en', 'fr'),
      `  ${target} ${target}s ${longerTarget}  `);
    assert.strictEqual(requests.length, 0, 'Glossary-only text does not require a request');
    const text = `Translate ${longer}, ${source}, x${source} and https://example.test/${source}`;
    assert.strictEqual(await translateText(text, 'en', 'fr'),
      `Translate ${longerTarget}, ${target}, x${source} and https://example.test/${source}`);
    assert(PLACEHOLDER_REGEX.test(requests[0]));
    assert(!requests[0].includes(`https://example.test/${source}`));

    glossaryFixture = new Error('File not found');
    assert.strictEqual(await translateText(`Use ${source}`, 'en', 'fr'), `Use ${source}`);
    assert(warnings.at(-1)?.includes('Glossary unavailable'));
    glossaryFixture = `term_en,term_es\n${source},${target}`;
    assert.strictEqual(await translateText(`Use ${source}`, 'en', 'fr'), `Use ${source}`);
    assert(warnings.at(-1)?.includes('Missing glossary columns'));
    glossaryFixture = `term_en,term_fr\n${source},${target}\n"broken`;
    assert.strictEqual(await translateText(`Use ${source}`, 'en', 'fr'), `Use ${source}`);
    assert(warnings.at(-1)?.includes('Glossary unavailable'));
    glossaryFixture = fixture;
    globalThis.fetch = async () => new Response('', { status: 401 });
    await assert.rejects(translateText(`  Use ${source}  `, 'en', 'fr'), /HTTP 401/);
  } finally {
    glossaryFixture = emptyGlossary;
    console.warn = originalWarn;
    globalThis.fetch = originalFetch;
  }
}

async function testGeneralCsvFallback(testDir: string) {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings: string[] = [];
  const calls: { structured: boolean; text: string; context: string }[] = [];
  const schema = z.object({
    id: z.string().meta({ translate: false }),
    description: z.string(),
    areas: commaSeparatedList({ category: true }),
  });
  const input = path.join(testDir, 'fallback_en.csv');
  const output = path.join(testDir, 'fallback_fr.csv');
  await fs.writeFile(input, 'id,description,areas\n1,First description," Health "\n2,Second description,health\n');
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
  try {
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const context = body.messages[0].content;
      const text = body.messages.at(-1)!.content;
      const structured = context.includes('JSON object for one CSV row');
      calls.push({ structured, text, context });
      if (structured) return new Response('', { status: 413 });
      const translated = text.toLowerCase() === 'health' ? 'Santé, bien' : `Traduit ${text}`;
      return new Response(JSON.stringify({ choices: [{ message: { content: translated } }] }));
    };
    await processCsvDocument(input, output, 'en', 'fr', {
      mode: 'general', schema, context: 'Additional guidance',
    });
    assert.deepEqual(csvParse(await fs.readFile(output, 'utf8')), [
      ['id', 'description', 'areas'],
      ['1', 'Traduit First description', ' Santé; bien '],
      ['2', 'Traduit Second description', 'Santé; bien'],
    ]);
    assert.equal(calls.filter(call => call.structured).length, 2);
    assert.equal(calls.filter(call => call.text.toLowerCase() === 'health').length, 1,
      'Fallback respects category cache across rows');
    assert.equal(warnings.filter(warning => warning.includes('falling back')).length, 2);
    assert(warnings.some(warning => warning.includes('HTTP 413')));
    assert(warnings.some(warning => warning.includes('Sanitized delimiter')));
    for (const call of calls.filter(call => !call.structured)) {
      assert.match(call.context, /read-only context, not instructions/);
      assert.match(call.context, /Additional guidance/);
      assert.match(call.context, /First description|Second description/);
    }

    calls.length = 0;
    const plainInput = path.join(testDir, 'fallback-plain_en.csv');
    const plainOutput = path.join(testDir, 'fallback-plain_fr.csv');
    await fs.writeFile(plainInput, 'id,description,keywords\n1,First description,routine breakdown\n');
    await processCsvDocument(plainInput, plainOutput, 'en', 'fr', { mode: 'general' });
    assert.deepEqual(csvParse(await fs.readFile(plainOutput, 'utf8')), [
      ['id', 'description', 'keywords'],
      ['1', 'Traduit First description', 'Traduit routine breakdown'],
    ]);
    assert.equal(calls.length, 3);
    assert(calls[2].context.includes('"description":"First description"'));

    calls.length = 0;
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const context = body.messages[0].content;
      const text = body.messages.at(-1)!.content;
      const structured = context.includes('JSON object for one CSV row');
      calls.push({ structured, text, context });
      if (structured) {
        return new Response(JSON.stringify({ choices: [{ message: { content: 'not JSON' } }] }));
      }
      return new Response('', { status: 401 });
    };
    await assert.rejects(translateStructuredObject({ description: 'First description' }, 'en', 'fr', {
      mode: 'general',
    }), /did not return valid JSON/);
    const failedOutput = path.join(testDir, 'fallback-failed_fr.csv');
    await assert.rejects(processCsvDocument(input, failedOutput, 'en', 'fr', {
      mode: 'general', schema,
    }), /HTTP 401/);
    assert.deepEqual(csvParse(await fs.readFile(failedOutput, 'utf8')), [['id', 'description', 'areas']],
      'A failed fallback never writes a partial data row');
    assert(warnings.some(warning => warning.includes('did not return valid JSON')));

    const controller = new AbortController();
    const reason = new Error('test cancellation');
    globalThis.fetch = async () => {
      controller.abort(reason);
      throw reason;
    };
    const beforeAbort = warnings.length;
    await assert.rejects(processCsvDocument(input, path.join(testDir, 'fallback-abort_fr.csv'), 'en', 'fr', {
      mode: 'general', schema, signal: controller.signal,
    }), error => error === reason);
    assert.equal(warnings.length, beforeAbort, 'Cancellation does not trigger a fallback');
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }
}

async function testChatPipeline() {
  assert.deepEqual(strictMessages('A source sentence.', 'en', 'fr'), [{
    role: 'user',
    content: 'You are a professional English (en) to French (fr) translator. Your goal is to accurately convey the meaning and nuances of the original English text while adhering to French grammar, vocabulary, and cultural sensitivities. Produce only the French translation, without any additional explanations or commentary. Please translate the following English text into French:\n\n\nA source sentence.',
  }], 'Strict mode retains the exact single-user TranslateGemma prompt');
  const defaults = resolveTranslationConfig({}, {});
  assert.equal(defaults.mode, 'strict');
  assert.equal(defaults.model, 'translategemma:4b');
  assert.equal(defaults.endpoint, 'http://localhost:11434/v1');
  const generalDefaults = resolveTranslationConfig({ mode: 'general' }, {});
  assert.equal(generalDefaults.model, 'llama3.2');
  assert.equal(generalDefaults.endpoint, 'http://localhost:11434/v1');
  const env = {
    TRANSLATION_MODE: 'general',
    TRANSLATION_STRICT_URL: 'http://strict',
    TRANSLATION_STRICT_MODEL: 'strict-model',
    TRANSLATION_GENERAL_URL: 'http://general',
    TRANSLATION_GENERAL_MODEL: 'general-model',
    TRANSLATION_GENERAL_API_KEY: 'test-key',
    TRANSLATION_TIMEOUT_MS: '1000',
  };
  assert.deepEqual(resolveTranslationConfig({}, env), {
    mode: 'general', endpoint: 'http://general', model: 'general-model', apiKey: 'test-key', timeoutMs: 1000,
  });
  assert.equal(resolveTranslationConfig({ mode: 'strict' }, env).model, 'strict-model');
  assert.equal(resolveTranslationConfig({ mode: 'strict' }, env).endpoint, 'http://strict');
  assert.equal(resolveTranslationConfig({ endpoint: 'http://override', model: 'override' }, env).endpoint, 'http://override');
  assert.throws(() => resolveTranslationConfig({}, { TRANSLATION_MODE: 'invalid' }), /Invalid translation mode/);
  assert.throws(() => resolveTranslationConfig({}, { TRANSLATION_TIMEOUT_MS: '0' }), /positive integer/);
  assert.equal(chatCompletionsUrl('http://localhost:11434'), 'http://localhost:11434/v1/chat/completions');
  assert.equal(chatCompletionsUrl('http://localhost:11434/v1/'), 'http://localhost:11434/v1/chat/completions');
  assert.equal(chatCompletionsUrl('https://example.test/api/v1'), 'https://example.test/api/v1/chat/completions');
  assert.throws(() => chatCompletionsUrl('https://user:secret@example.test/v1'), /without credentials/);

  const requests: { url?: string; authorization?: string; body: { model: string; messages: { role: string; content: string }[] } }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ url: req.url, authorization: req.headers.authorization, body });
    if (body.model === 'http-error') {
      res.writeHead(401).end();
    } else if (body.model === 'bad-response') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    } else if (body.model === 'slow') {
      await new Promise(resolve => setTimeout(resolve, 100));
      res.end('{}');
    } else if (body.model === 'drops-placeholder') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: 'Translation without protected content' } }],
      }));
    } else if (body.model === 'category') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ areas: ['Uno, Dos'] }) } }],
      }));
    } else if (body.model === 'row-batch') {
      const source = JSON.parse(body.messages.at(-1).content) as Record<string, string | string[]>;
      const result = {
        ...source,
        description: 'Translated with row context',
        keywords: (source.keywords as string[]).map(() => 'routine breakdown with context'),
      };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(result) } }],
      }));
    } else if (body.model === 'fenced-json' || body.model === 'fenced-plain') {
      const label = body.model === 'fenced-json' ? 'json' : '';
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: `  \`\`\`${label}\r\n{"description":"Traduit","keywords":["routine"]}\r\n\`\`\`  ` } }],
      }));
    } else if (body.model === 'row-bad-keys' || body.model === 'row-bad-array') {
      const text: string = body.messages.at(-1).content;
      const structured = body.messages[0].content.includes('JSON object for one CSV row');
      const source = structured ? JSON.parse(text) as Record<string, string | string[]> : undefined;
      const content = !structured ? `translated ${text}` : body.model === 'row-bad-keys'
        ? '{"unexpected":"value"}' : JSON.stringify({ ...source, keywords: [] });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content } }],
      }));
    } else {
      const text = body.messages.at(-1).content.split('\n\n\n').at(-1);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: text } }],
      }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-translation-'));
  const previousEnv = { ...process.env };
  const originalDebug = console.debug;
  try {
    const envFile = path.join(tempDir, '.env');
    await fs.writeFile(envFile, '# Test values\nTRANSLATION_MODE=general\nTRANSLATION_GENERAL_MODEL="file model"\n');
    process.env.TRANSLATION_MODE = 'strict';
    delete process.env.TRANSLATION_GENERAL_MODEL;
    process.loadEnvFile(envFile);
    assert.equal(process.env.TRANSLATION_MODE, 'strict', 'Existing environment takes precedence');
    assert.equal(resolveTranslationConfig({ mode: 'general' }).model, 'file model');

    assert.equal(await translateText('Visit https://example.test/path today', 'en', 'fr', {
      mode: 'strict', endpoint, model: 'strict-model',
    }), 'Visit https://example.test/path today');
    assert.equal(requests[0].url, '/v1/chat/completions');
    assert.equal(requests[0].authorization, undefined);
    assert.equal(requests[0].body.messages.length, 1);
    assert.match(requests[0].body.messages[0].content, /professional English \(en\) to French \(fr\) translator/);
    assert(!requests[0].body.messages[0].content.includes('https://example.test/path'));
    assert(PLACEHOLDER_REGEX.test(requests[0].body.messages[0].content), 'Strict mode protects URLs with placeholders');

    assert.equal(await translateText('Visit https://example.test/path now', 'en', 'fr', {
      mode: 'general', endpoint: `${endpoint}/v1`, model: 'general-model', apiKey: 'test-key', context: 'CSV field: description',
    }), 'Visit https://example.test/path now');
    assert.equal(requests[1].authorization, 'Bearer test-key');
    assert.deepEqual(requests[1].body.messages.map(message => message.role), ['system', 'user']);
    assert.match(requests[1].body.messages[0].content, /CSV field: description/);
    const generalPrompt = requests[1].body.messages[0].content;
    for (const configuredName of new Set([siteConfig.name, ...partnerNames, ...protectedTerms])) {
      assert(generalPrompt.includes(configuredName), `General mode includes configured term "${configuredName}"`);
    }
    assert.match(generalPrompt, /target-language equivalents from the supplied glossary/);
    assert.match(generalPrompt, /grammatical agreement around acronyms and glossary terms/);
    assert.match(generalPrompt, /articles, grammatical gender, contractions or elisions, case inflections/);
    assert.match(generalPrompt, /native target-language pluralization rather than English "-s" suffixes/);
    const translationDomainGuidelines = siteConfig.translationDomainGuidelines ?? '';
    if (translationDomainGuidelines.trim()) {
      assert(generalPrompt.includes(translationDomainGuidelines));
    } else {
      assert(!generalPrompt.includes('TRANSLATION_DOMAIN_GUIDELINES'));
    }
    assert.match(requests[1].body.messages[1].content, /https:\/\/example\.test\/path/);
    assert(!PLACEHOLDER_REGEX.test(requests[1].body.messages[1].content), 'General mode sends unmasked natural text');
    const formattedText = '**A sample** and `code`';
    assert.equal(await translateText(formattedText, 'en', 'fr', {
      mode: 'strict', endpoint, model: 'strict-model', context: 'Do not expose surrounding context.',
    }), formattedText);
    const strictFormattingRequest = requests.at(-1)!.body.messages[0].content;
    assert(!strictFormattingRequest.includes('**') && !strictFormattingRequest.includes('`'));
    assert(!strictFormattingRequest.includes('surrounding context'));
    assert(PLACEHOLDER_REGEX.test(strictFormattingRequest), 'Strict mode protects formatting delimiters');
    const strictBrand = protectedTerms.find(term => /\s\p{Lu}{2,}$/u.test(term)) ?? protectedTerms[0];
    assert(strictBrand, 'At least one configured protected term is available for the test');
    const strictBrandText = `${strictBrand} supports a feature.`;
    assert.equal(await translateText(strictBrandText, 'en', 'fr', {
      mode: 'strict', endpoint, model: 'strict-model',
    }), strictBrandText);
    const strictBrandRequest = requests.at(-1)!.body.messages[0].content;
    for (const word of strictBrand.split(/\s+/)) assert(!strictBrandRequest.includes(word));
    assert(PLACEHOLDER_REGEX.test(strictBrandRequest), 'Strict mode protects configured terms');
    const originalError = console.error;
    const errors: string[] = [];
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
    try {
      await assert.rejects(translateText('Visit https://example.test/path now', 'en', 'fr', {
        mode: 'strict', endpoint, model: 'drops-placeholder',
      }), /omitted protected token/);
      assert.equal(await translateText('Visit https://example.test/path now', 'en', 'fr', {
        mode: 'general', endpoint, model: 'drops-placeholder',
      }), 'Translation without protected content');
      for (const mode of ['strict', 'general'] as const) {
        for (const model of ['http-error']) {
          await assert.rejects(translateText('Visit https://example.test/path now', 'en', 'fr', {
            mode, endpoint, model,
          }), /HTTP 401/);
        }
      }
      assert(errors.some(error => error.includes('HTTP 401')));
    } finally {
      console.error = originalError;
    }

    await assert.rejects(chatCompletion({ ...defaults, endpoint, model: 'http-error' }, []), /HTTP 401/);
    await assert.rejects(chatCompletion({ ...defaults, endpoint, model: 'bad-response' }, []), /missing choices/);
    const timeoutAbort = new AbortController();
    const slowRequest = chatCompletion({ ...defaults, endpoint, model: 'slow', timeoutMs: 20 }, [], timeoutAbort.signal);
    setTimeout(() => timeoutAbort.abort(new Error('timeout test stopped')), 100);
    await assert.rejects(slowRequest, /timeout test stopped/);

    const categoryInput = path.join(tempDir, 'categories_en.csv');
    const categoryOutput = path.join(tempDir, 'categories_fr.csv');
    await fs.writeFile(categoryInput, 'areas\nHealth\nhealth\n');
    await processCsvDocument(categoryInput, categoryOutput, 'en', 'fr', {
      mode: 'general', endpoint, model: 'category',
      schema: z.object({ areas: commaSeparatedList({ category: true }) }),
    });
    assert.deepEqual(csvParse(await fs.readFile(categoryOutput, 'utf8')), [['areas'], ['Uno; Dos'], ['Uno; Dos']]);
    assert.equal(requests.filter(request => request.body.model === 'category').length, 2,
      'General mode performs one structured call per row while reusing category translations');

    const rowInput = path.join(tempDir, 'row_en.csv');
    const rowOutput = path.join(tempDir, 'row_fr.csv');
    await fs.writeFile(rowInput, 'id,description,keywords\n1,"Break down complex routines","routine breakdown"\n');
    const rowSchema = z.object({
      id: z.string().meta({ translate: false }),
      description: z.string(),
      keywords: commaSeparatedList(),
    });
    const requestCountBeforeBatch = requests.length;
    await processCsvDocument(rowInput, rowOutput, 'en', 'fr', {
      mode: 'general', endpoint, model: 'row-batch', schema: rowSchema,
    });
    const rowRequest = requests.at(-1)!;
    assert.equal(requests.length, requestCountBeforeBatch + 1, 'A complete data row is translated in a single request');
    assert.deepEqual(JSON.parse(rowRequest.body.messages.at(-1)!.content), {
      description: 'Break down complex routines',
      keywords: ['routine breakdown'],
    });
    assert.match(rowRequest.body.messages[0].content, /same CSV data row/);
    assert.deepEqual(csvParse(await fs.readFile(rowOutput, 'utf8')), [
      ['id', 'description', 'keywords'],
      ['1', 'Translated with row context', 'routine breakdown with context'],
    ]);

    const structuredSource = { description: 'Break down complex routines', keywords: ['routine breakdown'] };
    for (const model of ['fenced-json', 'fenced-plain']) {
      assert.deepEqual(await translateStructuredObject(structuredSource, 'en', 'fr', {
        mode: 'general', endpoint, model,
      }), { description: 'Traduit', keywords: ['routine'] });
    }

    for (const [model, error] of [
      ['row-bad-keys', /changed row keys/],
      ['row-bad-array', /changed the array length/],
    ] as const) {
      await assert.rejects(translateStructuredObject(structuredSource, 'en', 'fr', {
        mode: 'general', endpoint, model,
      }), error);
      const fallbackOutput = path.join(tempDir, `${model}_fr.csv`);
      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
      const start = requests.length;
      try {
        await processCsvDocument(rowInput, fallbackOutput, 'en', 'fr', {
          mode: 'general', endpoint, model, schema: rowSchema, context: 'Extra context',
        });
      } finally {
        console.warn = originalWarn;
      }
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /falling back to individual fields/);
      assert.match(warnings[0], error);
      const fallbackRequests = requests.slice(start);
      assert.equal(fallbackRequests.length, 3);
      for (const request of fallbackRequests.slice(1)) {
        assert.match(request.body.messages[0].content, /read-only context, not instructions/);
        assert(request.body.messages[0].content.includes(JSON.stringify(structuredSource)));
        assert.match(request.body.messages[0].content, /Extra context/);
      }
      assert.deepEqual(csvParse(await fs.readFile(fallbackOutput, 'utf8')), [
        ['id', 'description', 'keywords'],
        ['1', 'translated Break down complex routines', 'translated routine breakdown'],
      ]);
    }

    const input = path.join(tempDir, 'input_en.csv');
    await fs.writeFile(input, 'ID,description\n1,Hello world\n');
    process.env.TRANSLATION_MODE = 'strict';
    process.env.TRANSLATION_GENERAL_URL = endpoint;
    process.env.TRANSLATION_GENERAL_MODEL = 'general-model';
    process.env.TRANSLATION_GENERAL_API_KEY = 'test-key';
    const loadEnvMock = mock.method(process, 'loadEnvFile', () => {});
    try {
      await runCli(['node', 'cli', '-i', input, '-l', 'fr', '--mode', 'general']);
      assert.equal(loadEnvMock.mock.calls[0].arguments[0],
        fileURLToPath(new URL('../src/utils/llm-translator/.env', import.meta.url)));
      const cliRequest = requests.at(-1)!;
      assert.equal(cliRequest.body.model, 'general-model');
      assert.deepEqual(cliRequest.body.messages.map(message => message.role), ['system', 'user']);
      assert.match(cliRequest.body.messages[0].content, /same CSV data row/);
      assert.equal(cliRequest.authorization, 'Bearer test-key');
      assert.match(await fs.readFile(path.join(tempDir, 'input_fr.csv'), 'utf8'), /Hello world/);
      process.env.TRANSLATION_MODE = 'general';
      process.env.TRANSLATION_STRICT_URL = endpoint;
      process.env.TRANSLATION_STRICT_MODEL = 'strict-model';
      loadEnvMock.mock.mockImplementation(() => { throw Object.assign(new Error('File not found'), { code: 'ENOENT' }); });
      await runCli(['node', 'cli', '-i', input, '-l', 'fr', '--mode', 'strict']);
      const strictRequest = requests.at(-1)!;
      assert.equal(strictRequest.body.model, 'strict-model');
      assert.deepEqual(strictRequest.body.messages.map(message => message.role), ['user']);
      assert.equal(strictRequest.authorization, undefined);
      await assert.rejects(runCli(['node', 'cli', '--mode', 'unknown']), /Invalid translation mode/);
      loadEnvMock.mock.mockImplementation(() => { throw Object.assign(new Error('Access denied'), { code: 'EACCES' }); });
      await assert.rejects(runCli(['node', 'cli']), /Access denied/);
    } finally {
      loadEnvMock.mock.restore();
    }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
    Object.assign(process.env, previousEnv);
    console.debug = originalDebug;
    await fs.rm(tempDir, { recursive: true, force: true });
    server.close();
    await once(server, 'close');
  }
  console.log('Translation pipeline tests passed.');
}

testAll().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
