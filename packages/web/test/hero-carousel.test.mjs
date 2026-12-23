import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampInterval, getEligibleSlideIndexes, isHexColor, isSafeHref, isValidIsoDate, isWithinDateWindow,
  resolveTransition, stepPosition, toLocalIsoDate,
} from '../../core/src/utils/hero-carousel.ts';

test('clamps the autoplay interval', () => {
  assert.deepEqual([1, 3, 12, 99, undefined, NaN, '8'].map(clampInterval), [3, 3, 12, 30, 6, 6, 6]);
});

test('accepts only real YYYY-MM-DD dates', () => {
  assert.equal(isValidIsoDate('2028-02-29'), true);
  for (const value of ['2026-02-29', '2026-13-01', '2026-1-1', '01-01-2026', '']) assert.equal(isValidIsoDate(value), false, value);
  assert.equal(toLocalIsoDate(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
});

test('applies inclusive date windows', () => {
  const window = { startDate: '2026-12-01', endDate: '2026-12-31' };
  assert.deepEqual(['2026-11-30', '2026-12-01', '2026-12-31', '2027-01-01'].map((day) => isWithinDateWindow(window, day)), [false, true, true, false]);
  assert.equal(isWithinDateWindow({ startDate: 'soon', endDate: '' }, '2026-01-01'), true);
  assert.deepEqual(getEligibleSlideIndexes([{ endDate: '2020-01-01' }, {}, { startDate: '2999-01-01' }], '2026-12-23'), [1]);
  assert.deepEqual(getEligibleSlideIndexes([{ endDate: '2020-01-01' }], '2026-12-23'), []);
});

test('resolves transitions, overrides, cycling and reduced motion', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map((step) => resolveTransition('inherit', 'cycle', step, false)), ['fade', 'slide', 'zoom', 'wipe', 'fade']);
  assert.equal(resolveTransition('tiles', 'cycle', 1, false), 'tiles');
  assert.equal(resolveTransition('inherit', 'blinds', 0, false), 'blinds');
  assert.equal(resolveTransition('tiles', 'wipe', 0, true), 'fade');
  assert.equal(resolveTransition(undefined, 'unknown', 0, false), 'fade');
});

test('steps with and without looping', () => {
  assert.equal(stepPosition(3, 1, 4, true), 0);
  assert.equal(stepPosition(0, -1, 4, true), 3);
  assert.equal(stepPosition(3, 1, 4, false), null);
  assert.equal(stepPosition(0, 1, 1, true), null);
});

test('validates colors and links', () => {
  assert.equal(isHexColor('#123047'), true);
  assert.equal(isHexColor('red; display:none'), false);
  for (const href of ['/en/blog/', '../page', '#top', 'https://example.org', 'mailto:a@example.org']) assert.equal(isSafeHref(href), true, href);
  for (const href of ['javascript:alert(1)', ' JAVA\tSCRIPT:alert(1)', 'data:text/html,x', '//evil.example', '\\evil.example']) assert.equal(isSafeHref(href), false, href);
});
