import { markdocTagAttributes, type MarkdocTagDefinition } from '@markdoc-tags';

export function GET() {
	const tagsSchema = Object.entries<MarkdocTagDefinition>(markdocTagAttributes).map(
		([tag, config]) => ({
			tag,
			description: config.description,
			contextForLLM: config.contextForLLM,
			attributes: 'attributes' in config ? config.attributes : undefined,
		}),
	);

	const content = `# Markdoc content schema

This reference describes the generic Markdoc tags available to content authors.

\`\`\`json
${JSON.stringify(tagsSchema, null, 2)}
\`\`\`
`;

	return new Response(content.trim(), {
		headers: { 'Content-Type': 'text/plain; charset=utf-8' },
	});
}
