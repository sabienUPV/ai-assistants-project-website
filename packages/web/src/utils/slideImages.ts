const imageOnlyParagraph = /<p\b(?:[^>"']|"[^"]*"|'[^']*')*>\s*(?:<img\b(?:[^>"']|"[^"]*"|'[^']*')*>\s*)+<\/p\s*>/gi;

export function markImageOnlyParagraphs(html: string): string {
  return html.replace(imageOnlyParagraph, paragraph =>
    paragraph.replace(/^<p\b/i, '$& data-slide-images'),
  );
}
