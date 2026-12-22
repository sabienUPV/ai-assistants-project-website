import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markImageOnlyParagraphs } from '../src/utils/slideImages.ts';

test('marks only paragraphs containing images and whitespace', () => {
  const html = `<p class="example"><img alt="a > b"><img src='x'></p>
<p>Text <img src="x"></p><p><img src="y"> caption</p><p><strong><img src="z"></strong></p>`;
  assert.equal(markImageOnlyParagraphs(html), `<p data-slide-images class="example"><img alt="a > b"><img src='x'></p>
<p>Text <img src="x"></p><p><img src="y"> caption</p><p><strong><img src="z"></strong></p>`);
});
