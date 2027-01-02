import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cardCss = readFileSync(
  fileURLToPath(new URL('./DaemonLogsViewerCard.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

function mediaBody(css: string, header: RegExp): string {
  const match = header.exec(css);
  if (!match) return '';
  const start = match.index + match[0].length;
  let depth = 1;
  for (let i = start; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(start, i);
    }
  }
  return '';
}

describe('DaemonLogsViewerCard touch targets and tokens', () => {
  const coarse = mediaBody(
    cardCss,
    /@media\s*\(\s*pointer\s*:\s*coarse\s*\)\s*\{/,
  );

  it('lifts the level chip to a 44px touch target under coarse pointers', () => {
    expect(coarse).toBeTruthy();
    const chipRule = coarse.match(/(^|\n)\s*\.levelChip[^{]*\{[^}]*\}/)?.[0];
    expect(chipRule).toBeTruthy();
    expect(chipRule).toMatch(/min-height:\s*44px/);
  });

  it('lifts the search input to a 44px touch target under coarse pointers', () => {
    const searchRule = coarse.match(/(^|\n)\s*\.searchInput\s*\{[^}]*\}/)?.[0];
    expect(searchRule).toBeTruthy();
    expect(searchRule).toMatch(/min-height:\s*44px/);
  });

  it('keeps a visible inset focus ring on the chip and log viewport', () => {
    for (const selector of [
      '.levelChip:focus-visible',
      '.logViewport:focus-visible',
    ]) {
      const escaped = selector.replace(/[.]/g, '\\.');
      const rule = cardCss.match(new RegExp(`${escaped}[^{]*\\{[^}]*\\}`))?.[0];
      expect(rule).toBeTruthy();
      expect(rule).toMatch(/outline:\s*2px solid/);
      expect(rule).toMatch(/outline-offset:\s*(?:-\d+(?:\.\d+)?px|var\()/);
    }
  });

  it('uses a defined code surface token for the log viewport', () => {
    const viewport = cardCss.match(/(^|\n)\s*\.logViewport\s*\{[^}]*\}/)?.[0];
    expect(viewport).toBeTruthy();
    expect(viewport).toMatch(
      /background:\s*var\(--code-block-bg(?:\s*,|\s*\))/,
    );
  });
});
