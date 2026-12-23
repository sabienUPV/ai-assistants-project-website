const anchor = /<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a\s*>/gi;
const externalHref = /\shref\s*=\s*(?:"(https?:\/\/[^"]*)"|'(https?:\/\/[^']*)')/i;

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Normalizes a URL or a link label so that both can be compared
function comparableUrl(value: string): string {
  const decoded = value.replace(/&amp;/g, '&').trim();
  try {
    return decodeURI(decoded).replace(/\/$/, '');
  } catch {
    return decoded.replace(/\/$/, '');
  }
}

/**
 * Makes the external `http(s)` links of rendered HTML open in a new tab, announcing it to screen readers.
 * Links whose text is their own URL get `data-bare-url`, so print styles do not repeat the address.
 */
export function markExternalLinks(html: string, newTabHint: string): string {
  return html.replace(anchor, (link: string, attributes: string, content: string) => {
    const match = attributes.match(externalHref);
    if (!match) return link;

    const href = match[1] ?? match[2];
    const isBareUrl = comparableUrl(content.replace(/<[^>]*>/g, '')) === comparableUrl(href);
    const otherAttributes = attributes.replace(/\s(?:target|rel)\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');

    return `<a${otherAttributes} target="_blank" rel="noopener noreferrer" data-external${isBareUrl ? ' data-bare-url' : ''}>`
      + `${content}<span class="sr-only external-link-hint"> (${escapeHtml(newTabHint)})</span></a>`;
  });
}
