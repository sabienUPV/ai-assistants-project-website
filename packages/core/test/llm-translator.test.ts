import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'astro/zod';
import { parse as csvParse } from 'csv-parse/sync';
import { PROTECTED_TERMS } from '../src/constants.js';
import { aiSolutionSchema } from '../src/schemas/ai-solutions.js';
import { commaSeparatedList, withMeta } from '../src/schemas/helpers.js';
import {
  PROTECTED_PATTERNS,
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
  assert.deepStrictEqual(PROTECTED_TERMS, ['PID', 'PIDs']);
  const termPatterns = PROTECTED_PATTERNS.filter(pattern => pattern.source.startsWith('(?<!'));
  assert.deepStrictEqual(
    termPatterns.map(pattern => pattern.source),
    ['PIDs', 'PID'].map(term => `(?<![\\p{L}\\p{N}])${term}(?![\\p{L}\\p{N}])`),
  );
  const requests: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { prompt: string };
    const input = body.prompt.split('\n\n\n').at(-1)!;
    requests.push(input);
    return new Response(JSON.stringify({ response: `${input} ${input.match(/TKNPLCHLDR\d+X/)?.[0] ?? ''}` }));
  };
  try {
    const result = await translateText('Help PIDs, PID; xPID PID2 éPID PIDñ.', 'en', 'es');
    assert.strictEqual(requests[0], 'Help TKNPLCHLDR0X, TKNPLCHLDR1X; xPID PID2 éPID PIDñ.');
    assert.strictEqual(result, 'Help PIDs, PID; xPID PID2 éPID PIDñ. PIDs');
  } finally {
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
  assert.strictEqual(aiSolutionSchema.shape.keywords.meta()?.separator, ', ');
  assert.strictEqual(await loadSchema('aiSolutionSchema'), aiSolutionSchema);
  await assert.rejects(loadSchema('notASchema'), /Unknown schema "notASchema"/);

  // Exercise discovery and the CSV pipeline together through the CLI.
  const schemaInput = path.join(testDir, 'schema_en.csv');
  await fs.writeFile(schemaInput, `" ID "," NAME "," Company/ Responsible Entity / Creator "," Link/URL "," Brief Description "," Thematic area ","Keywords","Available Language(s)","Registration Required","unknown"
"1","Tool","Creator","not a URL","Helpful tool"," Health,  Learning ","one, two","English, Spanish","no","Unmatched"
`);
  const translatedInputs: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { prompt: string };
    const input = body.prompt.split('\n\n\n').at(-1)!;
    translatedInputs.push(input);
    return new Response(JSON.stringify({ response: `translated ${input}` }));
  };
  try {
    await runCli(['node', 'cli', '-i', schemaInput, '-l', 'es', '--schema', 'aiSolutionSchema', '--debug']);
    const output = csvParse(await fs.readFile(path.join(testDir, 'schema_es.csv'), 'utf-8'), { columns: true, trim: true });
    assert.deepStrictEqual(output[0], {
      ' ID ': '1', ' NAME ': 'Tool', ' Company/ Responsible Entity / Creator ': 'Creator', ' Link/URL ': 'not a URL',
      ' Brief Description ': 'translated Helpful tool',
      ' Thematic area ': 'translated Health, translated Learning',
      Keywords: 'translated one, translated two',
      'Available Language(s)': 'translated English, translated Spanish',
      'Registration Required': 'no', unknown: 'translated Unmatched',
    });
    assert.deepStrictEqual(translatedInputs, ['Helpful tool', 'Health', 'Learning', 'one', 'two', 'English', 'Spanish', 'Unmatched']);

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
  } finally {
    globalThis.fetch = originalFetch;
  }

  console.log('\n🎉 ALL TESTS PASSED SUCCESSFULLY!');
}

testAll().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
