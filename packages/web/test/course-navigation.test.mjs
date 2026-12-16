import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const contentModule = `data:text/javascript,${encodeURIComponent(`
  export const collections = new Map();
  export async function getCollection(name) {
    if (!collections.has(name)) throw new Error(\`Unexpected collection: \${name}\`);
    return collections.get(name);
  }
  export async function getEntry() { throw new Error('Unexpected getEntry call'); }
`)}`;
const { collections } = await import(contentModule);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const mocks = {
      'astro:content': contentModule,
      '@languages': 'data:text/javascript,export const defaultLocale = "en"',
      '@site-config': 'data:text/javascript,export const siteConfig = { features: { courses: true } }',
    };
    if (specifier in mocks) return { url: mocks[specifier], shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { buildCourseTocItems, getAdjacentCourseUnits, getCollectionWithFallbacks } =
  await import('../src/utils/dynamicContent.ts');
hooks.deregister();

function course(locale, unit, title, slug = unit.replaceAll('.', '-')) {
  return Object.freeze({
    id: `${locale}/courses/${slug}`,
    collection: `courses_${locale}`,
    data: Object.freeze({ unit, title }),
  });
}

test('TOC and navigation use numeric unit order and mark only the current unit', () => {
  const courses = [
    course('en', '2', 'Two'),
    course('en', '1.10', 'Ten'),
    course('en', '1.2', 'Two'),
    course('en', '1', 'One'),
    course('en', '1.1', 'First'),
  ];

  assert.deepEqual(buildCourseTocItems(courses, '1.2'), [
    { unit: '1', title: 'One', slug: '1', isCurrent: false },
    { unit: '1.1', title: 'First', slug: '1-1', isCurrent: false },
    { unit: '1.2', title: 'Two', slug: '1-2', isCurrent: true },
    { unit: '1.10', title: 'Ten', slug: '1-10', isCurrent: false },
    { unit: '2', title: 'Two', slug: '2', isCurrent: false },
  ]);
  assert.deepEqual(getAdjacentCourseUnits(courses, '1.2'), {
    prev: { slug: '1-1', title: '1.1 - First' },
    next: { slug: '1-10', title: '1.10 - Ten' },
  });
});

test('locale fallbacks preserve localized units and navigate across fallback units', async () => {
  const spanish = [
    course('es', '1.2', 'Dos'),
    course('es', '1', 'Uno'),
  ];
  const english = [
    course('en', '1', 'One'),
    course('en', '1.1', 'First'),
    course('en', '1.2', 'Two'),
    course('en', '2', 'Second'),
    course('en', '1.2', 'Alternate', 'alternate'),
  ];
  collections.set('courses_es', spanish);
  collections.set('courses_en', english);

  const { collection, fallbackIds } = await getCollectionWithFallbacks('courses', 'es');
  assert.deepEqual(fallbackIds, ['en/courses/1-1', 'en/courses/2', 'en/courses/alternate']);
  assert.deepEqual(buildCourseTocItems(collection, '1.2'), [
    { unit: '1', title: 'Uno', slug: '1', isCurrent: false },
    { unit: '1.1', title: 'First', slug: '1-1', isCurrent: false },
    { unit: '1.2', title: 'Dos', slug: '1-2', isCurrent: true },
    { unit: '2', title: 'Second', slug: '2', isCurrent: false },
  ]);
  assert.deepEqual(getAdjacentCourseUnits(collection, '1.2'), {
    prev: { slug: '1-1', title: '1.1 - First' },
    next: { slug: '2', title: '2 - Second' },
  });
  assert.deepEqual(getAdjacentCourseUnits(collection, '1.1'), {
    prev: { slug: '1', title: '1 - Uno' },
    next: { slug: '1-2', title: '1.2 - Dos' },
  });
});

test('boundaries and missing units do not mutate the input', () => {
  const courses = Object.freeze([
    course('en', '2', 'Two'),
    course('en', '1', 'One'),
    course('en', '1.1', 'First'),
  ]);
  const original = [...courses];

  assert.deepEqual(getAdjacentCourseUnits(courses, '1'), {
    prev: null,
    next: { slug: '1-1', title: '1.1 - First' },
  });
  assert.deepEqual(getAdjacentCourseUnits(courses, '2'), {
    prev: { slug: '1-1', title: '1.1 - First' },
    next: null,
  });
  assert.deepEqual(getAdjacentCourseUnits(courses, 'missing'), { prev: null, next: null });
  assert.deepEqual(getAdjacentCourseUnits([], '1'), { prev: null, next: null });
  assert.deepEqual(buildCourseTocItems([], '1'), []);
  assert.equal(buildCourseTocItems(courses, 'missing').some(item => item.isCurrent), false);
  assert.deepEqual(courses, original);
});
