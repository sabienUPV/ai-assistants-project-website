import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeCsvRows } from './mergedCsvLoader';

test('site rows override base rows and remain last for duplicate glossary terms', () => {
  const rows = mergeCsvRows(
    'id,term_en,def_en\n1,term,base\n2,term,other\n',
    'id,term_en,def_en\n1,term,site\n3,new,definition\n',
  );
  assert.deepEqual(rows.map((row) => row.id), ['2', '1', '3']);
  assert.equal(rows[1].def_en, 'site');
});

test('base rows remain available with an empty site CSV', () => {
  assert.deepEqual(mergeCsvRows('id,en\nhello,Hello\n', ''), [{ id: 'hello', en: 'Hello' }]);
});

test('rows without an id are rejected', () => {
  assert.throws(() => mergeCsvRows('id,en\n,Hello\n', ''), /missing an id/);
});
