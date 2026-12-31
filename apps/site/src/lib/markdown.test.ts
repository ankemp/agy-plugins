import { describe, expect, it } from 'vitest';
import { escapeHtml, renderInlineMarkdown } from './markdown';

describe('escapeHtml', () => {
  it('escapes HTML special characters', () => {
    expect(escapeHtml('&<>"\'')).toBe('&amp;&lt;&gt;&quot;&#39;');
  });

  it('leaves plain text unchanged', () => {
    expect(escapeHtml('Hello Antigravity 1.0')).toBe('Hello Antigravity 1.0');
  });
});

describe('renderInlineMarkdown', () => {
  it('returns an empty string for empty input', () => {
    expect(renderInlineMarkdown('')).toBe('');
  });

  it('escapes raw HTML tags before rendering inline markdown', () => {
    const input = '<script>alert("xss")</script> <img src=x onerror=alert(\'x\')>';
    expect(renderInlineMarkdown(input)).toBe(
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &lt;img src=x onerror=alert(&#39;x&#39;)&gt;',
    );
  });

  it('renders inline code spans and isolates their contents from markdown and HTML', () => {
    const input = 'Run `**not bold** [link](https://example.com) <tag>` now.';
    expect(renderInlineMarkdown(input)).toBe(
      'Run <code>**not bold** [link](https://example.com) &lt;tag&gt;</code> now.',
    );
  });

  it('renders bold spans including bold wrapping inline code', () => {
    expect(renderInlineMarkdown('**Resilient `AUX_PANE` lifecycle**')).toBe(
      '<strong>Resilient <code>AUX_PANE</code> lifecycle</strong>',
    );
    expect(renderInlineMarkdown('**Per-turn diff history (`Turns`)**')).toBe(
      '<strong>Per-turn diff history (<code>Turns</code>)</strong>',
    );
  });

  it('does not render bold spans across newlines', () => {
    expect(renderInlineMarkdown('**line one\nline two**')).toBe('**line one\nline two**');
  });

  it('renders http and https links with safe attributes', () => {
    expect(renderInlineMarkdown('See [Docs](https://example.com/a?b=1&c=2).')).toBe(
      'See <a class="inline-link" href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">Docs</a>.',
    );
    expect(renderInlineMarkdown('Local [Server](http://127.0.0.1:4322).')).toBe(
      'Local <a class="inline-link" href="http://127.0.0.1:4322" target="_blank" rel="noopener noreferrer">Server</a>.',
    );
  });

  it('leaves unsafe link schemes as plain escaped text', () => {
    expect(renderInlineMarkdown('[bad](javascript:alert(1))')).toBe('[bad](javascript:alert(1))');
    expect(renderInlineMarkdown('[bad](data:text/html,<script>alert(1)</script>)')).toBe(
      '[bad](data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;)',
    );
    expect(renderInlineMarkdown('[bad](vbscript:msgbox(1))')).toBe('[bad](vbscript:msgbox(1))');
    expect(renderInlineMarkdown('[rel](/relative/path)')).toBe('[rel](/relative/path)');
  });

  it('strips literal NUL bytes to resist placeholder spoofing', () => {
    const input = 'Prefix \u0000CODE_0\u0000 and `real`';
    expect(renderInlineMarkdown(input)).toBe('Prefix CODE_0 and <code>real</code>');
  });

  it('preserves bold markers in link URLs without injecting strong tags into href', () => {
    expect(renderInlineMarkdown('[docs](https://example.com/**a**)')).toBe(
      '<a class="inline-link" href="https://example.com/**a**" target="_blank" rel="noopener noreferrer">docs</a>',
    );
  });

  it('does not inject code tags into link href', () => {
    const output = renderInlineMarkdown('[docs](https://example.com/`a`)');
    expect(output).not.toMatch(/href="[^"]*<code>/);
  });

  it('does not emit misnested strong tags across adjacent links', () => {
    const output = renderInlineMarkdown(
      '[**a](https://example.com/1) [b**](https://example.com/2)',
    );
    expect(output).not.toMatch(/<strong>[^<]*<\/a>/);
    expect(output).toBe(
      '<a class="inline-link" href="https://example.com/1" target="_blank" rel="noopener noreferrer">**a</a> <a class="inline-link" href="https://example.com/2" target="_blank" rel="noopener noreferrer">b**</a>',
    );
  });

  it('renders bold and inline code inside link labels with a clean href', () => {
    expect(renderInlineMarkdown('[**bold** and `code`](https://example.com/docs)')).toBe(
      '<a class="inline-link" href="https://example.com/docs" target="_blank" rel="noopener noreferrer"><strong>bold</strong> and <code>code</code></a>',
    );
  });
});
