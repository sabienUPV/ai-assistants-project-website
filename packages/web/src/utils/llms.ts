import Markdoc from '@markdoc/markdoc';
import { markdocTagAttributes } from '@markdoc-tags';
import { defaultLocale, locales } from '@languages';
import { siteMarkdocTagAttributes } from '@site-markdoc-tags';
import { siteConfig } from '@site-config';

const siteTagAttributes = Object.fromEntries(
	Object.entries(siteMarkdocTagAttributes).filter(([tag]) =>
		siteConfig.features.arasaac || tag !== 'arasaac'),
) as Partial<typeof siteMarkdocTagAttributes>;
const tagAttributes = { ...markdocTagAttributes, ...siteTagAttributes };
const supportedLocales: readonly string[] = locales;
const siteDefaultLocale: string = defaultLocale;

function serializeAttribute(attribute: unknown): unknown {
	if (typeof attribute !== 'object' || attribute === null) return attribute;
	const type = 'type' in attribute ? attribute.type : undefined;
	return { ...attribute, type: typeof type === 'function' ? type.name : type };
}

function findBestExamples(rawContent: string[]): Record<string, { attrCount: number; rawSnippet: string }> {
	const bestExamples: Record<string, { attrCount: number; rawSnippet: string }> = {};

	for (const content of rawContent) {
		const ast = Markdoc.parse(content);
		const textLines = content.split(/\r?\n/);

		for (const node of ast.walk()) {
			if (node.type !== 'tag' || typeof node.tag !== 'string') continue;

			const tagConfig = tagAttributes[node.tag as keyof typeof tagAttributes];
			if (!tagConfig) continue;

			const allowedAttrs = 'attributes' in tagConfig && tagConfig.attributes
				? Object.keys(tagConfig.attributes)
				: [];
			const nodeAttrKeys = Object.keys(node.attributes);

			if (!nodeAttrKeys.every((key) => allowedAttrs.includes(key))) continue;

			const attrCount = nodeAttrKeys.length;
			const currentBest = bestExamples[node.tag]?.attrCount ?? -1;
			if (attrCount <= currentBest) continue;

			const isBlock = node.children && node.children.length > 0;
			let endLine = node.lines[1];

			if (isBlock) {
				let depth = 0;
				const openRegex = new RegExp(`\\{%\\s*${node.tag}\\b`, 'g');
				const closeRegex = new RegExp(`\\{%\\s*/${node.tag}\\s*%\\}`, 'g');

				for (let i = node.lines[0]; i < textLines.length; i++) {
					depth += textLines[i].match(openRegex)?.length ?? 0;
					depth -= textLines[i].match(closeRegex)?.length ?? 0;

					if (depth === 0) {
						endLine = i + 1;
						break;
					}
				}
			}

			bestExamples[node.tag] = {
				attrCount,
				rawSnippet: textLines.slice(node.lines[0], endLine).join('\n'),
			};
		}
	}

	return bestExamples;
}

export async function GET() {
	const mdocFiles = import.meta.glob('/../admin/src/content/**/*.mdoc', {
		query: '?raw',
		import: 'default',
		eager: true,
	}) as Record<string, string>;
	const filesByLocale = new Map<string, string[]>();

	for (const [path, content] of Object.entries(mdocFiles).sort(([a], [b]) => a.localeCompare(b))) {
		const locale = path.match(/\/content\/([^/]+)\//)?.[1];
		if (!locale) continue;

		const localeFiles = filesByLocale.get(locale) ?? [];
		localeFiles.push(content);
		filesByLocale.set(locale, localeFiles);
	}

	const exampleLocales = [
		...(supportedLocales.includes('en') ? ['en'] : []),
		...(siteDefaultLocale !== 'en' ? [siteDefaultLocale] : []),
	];
	let examplesLocale: string | undefined;
	let bestExamples: Record<string, { attrCount: number; rawSnippet: string }> = {};

	for (const locale of exampleLocales) {
		const examples = findBestExamples(filesByLocale.get(locale) ?? []);
		if (Object.keys(examples).length === 0) continue;

		examplesLocale = locale;
		bestExamples = examples;
		break;
	}

	const tagsSchema = Object.entries(tagAttributes).map(([tag, config]) => ({
		tag,
		description: config.description,
		contextForLLM: 'contextForLLM' in config ? config.contextForLLM : undefined,
		children: 'allowedChildren' in config ? config.allowedChildren : undefined,
		attributes: 'attributes' in config && config.attributes
			? Object.fromEntries(Object.entries(config.attributes).map(([name, attribute]) => [name, serializeAttribute(attribute)]))
			: undefined,
	}));

	let markdownContent = `# Markdoc authoring guide

Write standard Markdown in .mdoc files. The tag definitions below specify the
available attributes, defaults, allowed children, and authoring context.

## 1. Custom Tags Schema

\`\`\`json
${JSON.stringify(tagsSchema, null, 2)}
\`\`\`
`;

	if (examplesLocale) {
		markdownContent += `
## 2. Syntax Examples

${examplesLocale === 'en'
		? 'These snippets are extracted from real English content and validated against the schema above.'
		: `No valid English examples were found. These snippets are extracted from real \`${examplesLocale}\` content (the site's default locale) and validated against the schema above—use them for Markdoc tag syntax and structure, not as a required output language.`}
`;

		for (const tag of Object.keys(tagAttributes)) {
			const example = bestExamples[tag];
			if (!example) continue;
			markdownContent += `\n### \`${tag}\`\n`;
			markdownContent += `\`\`\`mdoc\n${example.rawSnippet}\n\`\`\`\n`;
		}
	}

	return new Response(`${markdownContent.trim()}\n`, {
		headers: { 'Content-Type': 'text/plain; charset=utf-8' },
	});
}
