import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markExternalLinks } from '../src/utils/externalLinks.ts';

const hint = '<span class="sr-only external-link-hint"> (opens in a new tab)</span>';
const mark = (html) => markExternalLinks(html, 'opens in a new tab');

test('opens external links with descriptive text in a new tab', () => {
  assert.equal(
    mark('<li><strong><a href="https://example.org/a">Author (2026), Title</a></strong></li>'),
    `<li><strong><a href="https://example.org/a" target="_blank" rel="noopener noreferrer" data-external>Author (2026), Title${hint}</a></strong></li>`,
  );
});

test('flags links whose text is their own URL', () => {
  for (const [href, text] of [
    ['https://example.org/?a=1&amp;b=2', 'https://example.org/?a=1&amp;b=2'],
    ['https://example.org/', '<strong>https://example.org</strong>'],
    ['https://example.org/caf%C3%A9', 'https://example.org/café'],
  ]) {
    assert.match(mark(`<a href="${href}">${text}</a>`), / data-external data-bare-url>/);
  }
});

test('replaces existing target and rel instead of duplicating them', () => {
  const result = mark('<a href="https://example.org" target="_self" rel="nofollow">Text</a>');
  assert.equal(result.match(/ target=/g).length, 1);
  assert.equal(result.match(/ rel=/g).length, 1);
});

test('leaves internal, anchor and mail links unchanged', () => {
  const html = '<a href="/en/blog">Blog</a> <a href="#top">Top</a> <a href="mailto:a@example.org">Mail</a>';
  assert.equal(mark(html), html);
});

test('escapes the hint', () => {
  assert.match(markExternalLinks('<a href="https://example.org">x</a>', '<b> & more'), /\(&lt;b&gt; &amp; more\)/);
});
