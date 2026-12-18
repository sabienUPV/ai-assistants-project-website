import { markdocTagAttributes } from '@markdoc-tags';

function serializeAttribute(attribute: unknown): unknown {
	if (typeof attribute !== 'object' || attribute === null) return attribute;

	const type = 'type' in attribute ? attribute.type : undefined;
	return {
		...attribute,
		type: typeof type === 'function' ? type.name : type,
	};
}

export function GET() {
	const examples = import.meta.glob('/../admin/src/content/en/example-courses/*.mdoc', {
		query: '?raw',
		import: 'default',
		eager: true,
	}) as Record<string, string>;
	const tagsSchema = Object.entries(markdocTagAttributes).map(
		([tag, config]) => ({
			tag,
			description: config.description,
			contextForLLM: 'contextForLLM' in config ? config.contextForLLM : undefined,
			children: 'children' in config ? config.children : undefined,
			attributes: 'attributes' in config && config.attributes
				? Object.fromEntries(Object.entries(config.attributes).map(([name, attribute]) => [
					name,
					serializeAttribute(attribute),
				]))
				: undefined,
		}),
	);

	const content = `# Markdoc authoring guide

Write standard Markdown in .mdoc files. Use the generic tags below with the listed
attributes and allowed children. Keep image paths and alternative text meaningful.
Put quiz blocks directly inside a slideshow, not inside a slide. An imageContainer
accepts one image. Use English contextForAI instructions for activities.

\`\`\`json
${JSON.stringify(tagsSchema, null, 2)}
\`\`\`

## Working course examples

The following complete units demonstrate frontmatter and tag syntax. Adapt their
content rather than copying their unit numbers into an existing course.

${Object.entries(examples).sort(([a], [b]) => a.localeCompare(b)).map(([path, source]) =>
	`### ${path.split('/').pop()}\n\n\`\`\`mdoc\n${source.trim()}\n\`\`\``).join('\n\n')}
`;

	return new Response(content.trim(), {
		headers: { 'Content-Type': 'text/plain; charset=utf-8' },
	});
}
