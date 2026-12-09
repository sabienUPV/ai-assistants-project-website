import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { z } from 'astro/zod';
import { parse as csvParse } from 'csv-parse/sync';
import { stringify as csvStringify } from 'csv-stringify/sync';
import { PROTECTED_TERMS } from '../src/constants.js';
import { aiSolutionSchema } from '../src/schemas/ai-solutions.js';
import { commaSeparatedList, getCsvParserOptions, getCsvSchemaMetadata, withMeta } from '../src/schemas/helpers.js';
import {
  PROTECTED_PATTERNS,
  PLACEHOLDER_REGEX,
  DEFAULT_SKIP_COLUMNS,
  resolveTranslatableHeaders,
  translateText,
} from '../src/utils/llm-translator/index.js';
import { processCsvDocument } from '../src/utils/llm-translator/processors/process-csv.js';
import { processMarkdocDocument } from '../src/utils/llm-translator/processors/process-markdoc.js';
import { loadSchema, resolveOutputPath, runCli } from '../src/utils/llm-translator/cli.js';

async function testAll() {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-translator-test-'));
  const originalFetch = globalThis.fetch;
  try {
    await runTests(testDir, originalFetch);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(testDir, { recursive: true, force: true });
  }
}

async function runTests(testDir: string, originalFetch: typeof fetch) {
  console.log('🧪 Starting LLM Translation Architecture Verification Tests...');

  // 1. Verify PROTECTED_PATTERNS
  console.log('\n--- Test 1: PROTECTED_PATTERNS ---');
  const sample = 'Check out https://ai4pid.eu and #Inclusion by @HURT for AI-ASSISTANTS 4PID at UPV';
  let matches: string[] = [];
  for (const pattern of PROTECTED_PATTERNS) {
    const found = sample.match(pattern);
    if (found) matches.push(...found);
  }
  console.log('Protected matches found:', matches);
  assert(matches.some(m => m.includes('https://ai4pid.eu')), 'URL should be protected');
  assert(matches.some(m => m.includes('#Inclusion')), 'Hashtag should be protected');
  assert(matches.some(m => m.includes('@HURT')), 'Mention should be protected');
  assert(matches.some(m => m.includes('AI-ASSISTANTS 4PID')), 'Project name should be protected');
  assert(matches.some(m => m.includes('UPV')), 'Partner name should be protected');
  console.log('✅ Test 1 Passed: Protected patterns match expected tokens.');

  // 2. Verify Output Path Resolution
  console.log('\n--- Test 2: resolveOutputPath ---');
  // CSV path resolution
  const csvOut = resolveOutputPath('packages/web/src/content/ai-solutions/ai-solutions_en.csv', 'es');
  console.log('CSV resolved output:', csvOut);
  assert(csvOut.endsWith('ai-solutions_es.csv'), 'CSV output should end with ai-solutions_es.csv');

  // Markdoc path resolution
  const mdocOut = resolveOutputPath('packages/admin/src/content/en/posts/post-1.mdoc', 'de');
  console.log('Markdoc resolved output:', mdocOut);
  assert(mdocOut.replace(/\\/g, '/').includes('de/posts'), 'Markdoc output should have de/posts segment');
  console.log('✅ Test 2 Passed: Output paths resolve correctly for both formats.');

  // 3. Verify CSV Processing (with simulated offline/fallback)
  console.log('\n--- Test 3: CSV Processing ---');
  await fs.mkdir(testDir, { recursive: true });
  const testCsvInput = path.join(testDir, 'test_en.csv');
  const testCsvOutput = path.join(testDir, 'test_es.csv');

  const csvContent = `"ID","Name","Link/URL","Brief Description","Registration Required","Costs/Monetization"
"1","Test Tool","https://example.com","A wonderful tool for learning","no","Free"
`;
  await fs.writeFile(testCsvInput, csvContent, 'utf-8');

  // Simulate an unavailable Ollama server without relying on a local port.
  globalThis.fetch = async () => { throw new Error('Simulated Ollama failure'); };
  await processCsvDocument(testCsvInput, testCsvOutput, 'en', 'es', {
    ollamaUrl: 'http://localhost:9999', // dummy port to test graceful fallback
    llmModel: 'dummy',
  });

  const generatedCsv = await fs.readFile(testCsvOutput, 'utf-8');
  console.log('Generated CSV content:\n', generatedCsv);
  assert(generatedCsv.includes('"ID","Name","Link/URL","Brief Description","Registration Required","Costs/Monetization"'), 'Headers preserved');
  assert(generatedCsv.includes('"Test Tool"'), 'Row values preserved');
  console.log('✅ Test 3 Passed: CSV processing handles parsing, structure, quoting, and fallback.');

  // 4. Verify Markdoc Processing (with fallback)
  console.log('\n--- Test 4: Markdoc Processing ---');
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
    ollamaUrl: 'http://localhost:9999',
    llmModel: 'dummy',
  });

  const generatedMdoc = await fs.readFile(testMdocOutput, 'utf-8');
  console.log('Generated Markdoc content:\n', generatedMdoc);
  assert(generatedMdoc.includes('aiGenerated: true'), 'Frontmatter contains aiGenerated: true');
  assert(generatedMdoc.includes('title: Original Title'), 'Frontmatter keys preserved on fallback');
  assert(generatedMdoc.includes('Keep this text exactly as is'), 'notranslate block preserved');
  console.log('✅ Test 4 Passed: Markdoc processing handles AST, frontmatter, notranslate, and fallback.');

  // 5. Verify CSV skipColumns Option
  console.log('\n--- Test 5: CSV skipColumns Option ---');
  const sampleHeaders = ['ID', 'Name', 'Company/ Responsible Entity / Creator', 'Brief Description', 'Link/URL'];
  assert(!DEFAULT_SKIP_COLUMNS.has('registrationrequired'));
  assert(!DEFAULT_SKIP_COLUMNS.has('registration required'));
  assert(!DEFAULT_SKIP_COLUMNS.has('link/url'));

  // 5a. resolveTranslatableHeaders with skipColumns in auto mode
  const autoResolved = resolveTranslatableHeaders(sampleHeaders, undefined, ['Name', 'Company/ Responsible Entity / Creator']);
  assert.deepStrictEqual(
    autoResolved,
    ['Brief Description', 'Link/URL'],
    'skipColumns and DEFAULT_SKIP_COLUMNS should both be excluded in auto mode',
  );

  // 5b. resolveTranslatableHeaders with skipColumns in explicit mode (case-insensitive & trimmed)
  const explicitResolved = resolveTranslatableHeaders(sampleHeaders, ['Name', 'Brief Description'], ['  name  ']);
  assert.deepStrictEqual(
    explicitResolved,
    ['Brief Description'],
    'skipColumns should exclude columns even when explicitly requested',
  );

  // 5c. processCsvDocument with skipColumns option
  const testCsvSkipInput = path.join(testDir, 'test_skip_en.csv');
  const testCsvSkipOutput = path.join(testDir, 'test_skip_es.csv');
  const skipCsvContent = `"ID","Name","Brief Description"
"1","Skip Me","Translate Me"
`;
  await fs.writeFile(testCsvSkipInput, skipCsvContent, 'utf-8');

  const loggedErrors: string[] = [];
  const originalError = console.error;
  console.error = (...args: any[]) => {
    loggedErrors.push(args.join(' '));
    originalError(...args);
  };

  try {
    await processCsvDocument(testCsvSkipInput, testCsvSkipOutput, 'en', 'es', {
      ollamaUrl: 'http://localhost:9999',
      llmModel: 'dummy',
      skipColumns: ['Name'],
    });
  } finally {
    console.error = originalError;
  }

  const generatedSkipCsv = await fs.readFile(testCsvSkipOutput, 'utf-8');
  assert(generatedSkipCsv.includes('"Skip Me"'), 'Skipped column value preserved');
  assert(generatedSkipCsv.includes('"Translate Me"'), 'Processed column value preserved');
  assert(loggedErrors.some(e => e.includes('Translate Me')), 'Unskipped column should be processed for translation');
  assert(!loggedErrors.some(e => e.includes('Skip Me')), 'Skipped column (Name) should NOT be processed for translation');
  console.log('✅ Test 5 Passed: skipColumns correctly prevents specified columns from being processed.');

  // 6. Translate textInput labels without translating AI instructions or protected content.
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
    const body = JSON.parse(String(init?.body)) as { prompt: string };
    prompts.push(body.prompt);
    return new Response(JSON.stringify({ response: 'Translated answer' }));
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

  // Protected terms are ordered longest first without mutating project configuration.
  const originalTerms = [...PROTECTED_TERMS];
  const requests: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { prompt: string };
    const input = body.prompt.split('\n\n\n').at(-1)!;
    requests.push(input);
    return new Response(JSON.stringify({ response: input }));
  };
  try {
    // Patterns are initialized at import time, so load separate modules for each configuration.
    PROTECTED_TERMS.splice(0);
    const emptyModulePath = '../src/utils/llm-translator/translator.js?empty-protected-terms';
    const emptyTranslator: typeof import('../src/utils/llm-translator/translator.js') = await import(emptyModulePath);
    assert(!emptyTranslator.PROTECTED_PATTERNS.some(pattern => pattern.source.startsWith('(?<!')));
    assert.strictEqual(await emptyTranslator.translateText('Explain xylo-wise and xylo.', 'en', 'es'), 'Explain xylo-wise and xylo.');
    assert.strictEqual(requests[0], 'Explain xylo-wise and xylo.');

    const syntheticTerms = ['xylo', 'xylo-wise', 'C++'];
    PROTECTED_TERMS.push(...syntheticTerms);
    const customModulePath = '../src/utils/llm-translator/translator.js?custom-protected-terms';
    const customTranslator: typeof import('../src/utils/llm-translator/translator.js') = await import(customModulePath);
    assert.deepStrictEqual(PROTECTED_TERMS, syntheticTerms, 'Building patterns must not reorder the configured terms');
    const termPatterns = customTranslator.PROTECTED_PATTERNS.filter(pattern => pattern.source.startsWith('(?<!'));
    assert.deepStrictEqual(termPatterns.map(pattern => pattern.source), [
      '(?<![\\p{L}\\p{N}])xylo-wise(?![\\p{L}\\p{N}])',
      '(?<![\\p{L}\\p{N}])xylo(?![\\p{L}\\p{N}])',
      '(?<![\\p{L}\\p{N}])C\\+\\+(?![\\p{L}\\p{N}])',
    ]);
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { prompt: string };
      const input = body.prompt.split('\n\n\n').at(-1)!;
      requests.push(input);
      return new Response(JSON.stringify({ response: `${input} ${input.match(PLACEHOLDER_REGEX)?.[0] ?? ''}` }));
    };
    const text = 'Explain xylo-wise, xylo; axylo xylo2 éxylo xyloñ C++ C--.';
    const result = await customTranslator.translateText(text, 'en', 'es');
    // Compare against a normalized request so the test does not depend on the concrete placeholder format.
    const normalizedRequest = requests[1].replace(new RegExp(PLACEHOLDER_REGEX.source, 'g'), '<PLACEHOLDER>');
    assert.strictEqual(normalizedRequest, 'Explain <PLACEHOLDER>, <PLACEHOLDER>; axylo xylo2 éxylo xyloñ <PLACEHOLDER> C--.');
    assert.strictEqual(result, `${text} xylo-wise`);
  } finally {
    PROTECTED_TERMS.splice(0, PROTECTED_TERMS.length, ...originalTerms);
    globalThis.fetch = originalFetch;
  }

  // Glossary acronyms are protected before translation and restored in the requested locale.
  const glossaryRequests: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { prompt: string };
    const input = body.prompt.split('\n\n\n').at(-1)!;
    glossaryRequests.push(input);
    return new Response(JSON.stringify({ response: input }));
  };
  try {
    for (const [locale, expected] of [
      ['pt', 'PDID PDIDs IA IAs'],
      ['fr', 'PHI PHIs IA IAs'],
      ['es', 'PID PIDs IA IAs'],
      ['de', 'PID PIDs KI KIs'],
    ] as const) {
      assert.strictEqual(await translateText('PID PIDs AI AIs', 'en', locale), expected);
    }
    assert.strictEqual(await translateText('IA IAs PDID PDIDs', 'pt', 'en'), 'AI AIs PID PIDs');
    assert.strictEqual(await translateText('PID', 'en', 'fr'), 'PHI');
    const input = 'Digital Literacy and Digital Literacys: xAI AI2 éAI AIñ AI; https://example.com/AI #AI AI-ASSISTANTS 4PID';
    const result = await translateText(input, 'en', 'fr');
    assert.strictEqual(result, input.replace(' AI; ', ' IA; '));
    const sent = glossaryRequests.at(-1)!;
    assert(sent.includes('Digital Literacy and Digital Literacys'), 'Non-acronym terms are sent to the LLM unchanged');
    assert(sent.includes('xAI AI2 éAI AIñ'), 'Unicode word boundaries prevent partial acronym matches');
    assert(!sent.includes('https://example.com/AI'), 'URLs are protected before glossary matching');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // When only protected content / glossary acronyms remain (no translatable text), the LLM must be skipped,
  // while glossary target terms are still restored and surrounding whitespace is preserved.
  let skipFetchCalls = 0;
  globalThis.fetch = async () => { skipFetchCalls++; throw new Error('LLM must not be called'); };
  try {
    assert.strictEqual(await translateText('  PID  ', 'en', 'fr'), '  PHI  ');
    assert.strictEqual(await translateText('\nPID, AI.\n', 'en', 'de'), '\nPID, KI.\n');
    assert.strictEqual(await translateText(' PIDs AIs ', 'en', 'pt'), ' PDIDs IAs ');
    assert.strictEqual(await translateText(' AI https://example.com/x #tag ', 'en', 'fr'), ' IA https://example.com/x #tag ');
    assert.strictEqual(skipFetchCalls, 0, 'No LLM request is made when nothing translatable remains');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Glossary acronyms alongside translatable text must still go through the LLM, with placeholders restored afterwards.
  const mixedRequests: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { prompt: string };
    const input = body.prompt.split('\n\n\n').at(-1)!;
    mixedRequests.push(input);
    return new Response(JSON.stringify({ response: input }));
  };
  try {
    assert.strictEqual(await translateText(' Use PID now ', 'en', 'fr'), ' Use PHI now ');
    assert.strictEqual(mixedRequests.length, 1, 'Translatable text next to acronyms still calls the LLM');
    assert(PLACEHOLDER_REGEX.test(mixedRequests[0]), 'The acronym is sent as a placeholder');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // A synthetic glossary exercises ordering, escaped terms, existing plural endings, and repeated placeholders.
  const glossaryFixture = [
    'term_en,term_fr',
    'AI,IA',
    'AI-X,IX',
    'PID,PHIs',
    'UPV,OTHER',
    'Digital Literacy,Littératie numérique',
    'EMPTY,',
  ].join('\n');
  const readFileMock = mock.method(fs, 'readFile', async () => glossaryFixture);
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { prompt: string };
    const input = body.prompt.split('\n\n\n').at(-1)!;
    const firstPlaceholder = input.match(PLACEHOLDER_REGEX)?.[0];
    return new Response(JSON.stringify({ response: firstPlaceholder ? `${input} ${firstPlaceholder}` : input }));
  };
  try {
    assert.strictEqual(
      await translateText('AI-X AI PID PIDs Digital Literacys EMPTY', 'en', 'fr'),
      'IX IA PHIs PHIs Digital Literacys EMPTY IX',
    );
    assert.strictEqual(await translateText('UPV and AI', 'en', 'fr'), 'UPV and IA UPV');
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { prompt: string };
      return new Response(JSON.stringify({ response: body.prompt.split('\n\n\n').at(-1)! }));
    };
    readFileMock.mock.mockImplementation(async () => { throw new Error('File not found'); });
    assert.strictEqual(await translateText('Use AI and PID', 'en', 'fr'), 'Use AI and PID');
    assert(warnings.at(-1)?.includes('Glossary unavailable'), 'Missing glossary logs a warning');
    readFileMock.mock.mockImplementation(async () => 'term_en,term_es\nAI,IA');
    assert.strictEqual(await translateText('Use AI', 'en', 'fr'), 'Use AI');
    assert(warnings.at(-1)?.includes('Missing glossary columns'), 'Missing locale column logs a warning');
    readFileMock.mock.mockImplementation(async () => 'term_en,term_fr\nAI,IA\n"broken');
    assert.strictEqual(await translateText('Use AI', 'en', 'fr'), 'Use AI');
    assert(warnings.at(-1)?.includes('Glossary unavailable'), 'Malformed glossary logs a warning without partial replacements');
    readFileMock.mock.mockImplementation(async () => glossaryFixture);
    globalThis.fetch = async () => { throw new Error('Simulated Ollama failure'); };
    assert.strictEqual(await translateText('  Use AI PID  ', 'en', 'fr'), '  Use AI PID  ', 'LLM failure returns the unmodified source');
  } finally {
    readFileMock.mock.restore();
    console.warn = originalWarn;
    globalThis.fetch = originalFetch;
  }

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
    const body = JSON.parse(String(init?.body)) as { prompt: string };
    const input = body.prompt.split('\n\n\n').at(-1)!;
    translatedInputs.push(input);
    return new Response(JSON.stringify({ response: `translated ${input}` }));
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
  console.warn = (...args: unknown[]) => { categoryWarnings.push(args.map(String).join(' ')); };
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { prompt: string };
    const input = body.prompt.split('\n\n\n').at(-1)!;
    categoryRequests.push(input);
    const translation = input === 'Home Autonomy' ? 'Casa, autonomia' : `translated ${input}`;
    return new Response(JSON.stringify({ response: translation }));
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
    globalThis.fetch = async () => new Response(JSON.stringify({ response: 'one; two' }));
    await processCsvDocument(categoryInput, categoryOutput, 'en', 'it', { schema: semicolonSchema });
    const semicolonRows: string[][] = csvParse(await fs.readFile(categoryOutput, 'utf-8'));
    assert.deepStrictEqual(semicolonSchema.shape.list.parse(semicolonRows[1][0]), ['one: two', 'one: two']);
  } finally {
    console.warn = originalWarn;
    globalThis.fetch = originalFetch;
  }

  console.log('\n🎉 ALL TESTS PASSED SUCCESSFULLY!');
}

testAll().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
