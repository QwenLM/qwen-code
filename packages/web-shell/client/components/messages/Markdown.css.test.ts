import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// jsdom neither computes the cascade nor lays anything out, so the pairing that
// holds the canvas together is pinned at the source. The canvas height is the
// diagram's own height plus `MERMAID_CANVAS_PADDING_PX` on both sides, and that
// constant is a second copy of the stylesheet's padding: change the stylesheet
// without it and a diagram that exactly fills the canvas is clipped — nothing in
// the jsdom suite can see that, because every test mocks the geometry. Strip
// comments so the guard matches declarations, not prose about them.
const markdownCss = readFileSync(
  fileURLToPath(new URL('./Markdown.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');
const markdownSource = readFileSync(
  fileURLToPath(new URL('./Markdown.tsx', import.meta.url)),
  'utf8',
);

describe('Mermaid canvas stylesheet', () => {
  it('keeps the canvas padding constant equal to the stylesheet padding', () => {
    const constant = markdownSource.match(
      /MERMAID_CANVAS_PADDING_PX\s*=\s*(\d+)/,
    )?.[1];
    const wrapper = markdownCss.match(/\.mermaidZoomWrapper\s*\{[^}]*\}/)?.[0];
    expect(constant).toBeTruthy();
    expect(wrapper).toBeTruthy();
    expect(wrapper).toMatch(new RegExp(`padding:\\s*${constant}px;`));
  });
});

describe('Markdown bidirectional text contract', () => {
  it('isolates block and inline text with automatic direction', () => {
    const rule = (selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return markdownCss.match(new RegExp(`${escaped}\\s*\\{[^}]*\\}`))?.[0];
    };

    expect(rule('.content')).toMatch(/unicode-bidi:\s*plaintext;/);
    expect(rule('.codeBlockContent')).toMatch(/unicode-bidi:\s*plaintext;/);
    expect(rule('.codeBlockContent pre')).toMatch(/unicode-bidi:\s*plaintext;/);
    expect(rule('.codeBlockContent :global(.shiki) code')).toMatch(
      /unicode-bidi:\s*plaintext;/,
    );
    expect(rule('.inlineCode')).toMatch(/unicode-bidi:\s*isolate;/);
    // isolate alone leaves the leading slash of an LTR path reordered inside
    // an RTL paragraph; plaintext is what keeps the chip's path readable.
    expect(rule('.imageFallback')).toMatch(/unicode-bidi:\s*plaintext;/);

    expect(
      markdownSource.match(/data-markdown-source=\{source\}\s+dir="auto"/g),
    ).toHaveLength(2);
    expect(
      markdownSource.match(
        /className=\{styles\.codeBlockContent\}\s+dir="auto"/g,
      ),
    ).toHaveLength(1);
    expect(
      markdownSource.match(
        /className=\{`\$\{styles\.codeBlockContent\} \$\{styles\.codeBlockPlain\}`\}\s+dir="auto"/g,
      ),
    ).toHaveLength(3);
    expect(markdownSource).toContain(
      '<code className={styles.inlineCode} dir="auto">',
    );
  });
});

describe('Markdown list trailing spacing contract', () => {
  it('clears bottom margin on the final list item', () => {
    const lastListItem = markdownCss.match(
      /\.content\s+li:last-child\s*\{[^}]*\}/,
    )?.[0];
    expect(lastListItem).toMatch(/margin-bottom:\s*0;/);
  });

  it('keeps the heading block size-less and scales each level off the body size while bold text stays at weight 500', () => {
    const boldRule = markdownCss.match(
      /\.content\s+strong,\s*\.content\s+b\s*\{[^}]*\}/,
    )?.[0];
    expect(boldRule).toMatch(/font-weight:\s*500;/);

    const headingsRule = markdownCss.match(
      /\.content\s+h1,[\s\S]*?\.content\s+h6\s*\{[^}]*\}/,
    )?.[0];
    expect(headingsRule).not.toMatch(/font-size:/);

    const headingSize = (tags: string[]) => {
      const selectors = tags.map((tag) => `\\.content\\s+${tag}`).join(',\\s*');
      const pattern = new RegExp(`${selectors}\\s*\\{[^}]*\\}`, 'g');
      return [...markdownCss.matchAll(pattern)]
        .map((match) => match[0].match(/font-size:\s*([^;]+);/)?.[1])
        .find(Boolean);
    };
    expect(headingSize(['h1'])).toBe('1.45em');
    expect(headingSize(['h2'])).toBe('1.25em');
    expect(headingSize(['h3'])).toBe('1.12em');
    expect(headingSize(['h4', 'h5', 'h6'])).toBe('1.05em');
  });
});
