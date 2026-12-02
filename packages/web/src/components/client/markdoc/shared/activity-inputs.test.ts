import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readActivityInputs } from './activity-inputs';

function field(label: string, value: string, limit: number) {
  return {
    value,
    dataset: { maxCharacters: String(limit) },
    getAttribute: (name: string) => name === 'aria-label' ? label : null,
  };
}

test('collects all labeled fields and requires at least one non-empty answer', () => {
  assert.equal(readActivityInputs([field('First', '  ', 5), field('Second', '', 5)]).hasValue, false);
  const result = readActivityInputs([field('First', ' hello ', 10), field('Second', '', 5)]);
  assert.deepEqual(result.inputs, [{ label: 'First', value: 'hello' }, { label: 'Second', value: '' }]);
  assert.equal(result.hasValue, true);
  assert.equal(result.isOverLimit, false);
});

test('rejects any over-limit field, including whitespace, but accepts the limit', () => {
  assert.equal(readActivityInputs([field('First', 'abc', 3), field('Second', '  ', 2)]).isOverLimit, false);
  assert.equal(readActivityInputs([field('First', 'abc', 3), field('Second', '   ', 2)]).isOverLimit, true);
});
