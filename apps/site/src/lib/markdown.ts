const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

const PLACEHOLDER_SENTINEL = '\u0000';
const CODE_SPAN_PATTERN = /`([^`]+)`/g;
const BOLD_PATTERN = /\*\*([^*\n]+?)\*\*/g;
const LINK_PATTERN = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;
const PLACEHOLDER_PATTERN = new RegExp(
  `${PLACEHOLDER_SENTINEL}CODE_(\\d+)${PLACEHOLDER_SENTINEL}`,
  'g',
);
const SAFE_URL_SCHEME_PATTERN = /^https?:\/\//i;

export function renderInlineMarkdown(text: string): string {
  if (!text) {
    return '';
  }

  const sanitized = text.replaceAll(PLACEHOLDER_SENTINEL, '');
  const codeSpans: string[] = [];

  const withPlaceholders = sanitized.replace(CODE_SPAN_PATTERN, (_match, codeBody: string) => {
    const index = codeSpans.length;
    codeSpans.push(`<code>${escapeHtml(codeBody)}</code>`);
    return `${PLACEHOLDER_SENTINEL}CODE_${index}${PLACEHOLDER_SENTINEL}`;
  });

  const escaped = escapeHtml(withPlaceholders);

  const withBold = escaped.replace(BOLD_PATTERN, '<strong>$1</strong>');

  const withLinks = withBold.replace(LINK_PATTERN, (match, label: string, url: string) => {
    if (!SAFE_URL_SCHEME_PATTERN.test(url)) {
      return match;
    }
    return `<a class="inline-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  return withLinks.replace(PLACEHOLDER_PATTERN, (match, indexStr: string) => {
    const index = Number(indexStr);
    return codeSpans[index] ?? match;
  });
}
