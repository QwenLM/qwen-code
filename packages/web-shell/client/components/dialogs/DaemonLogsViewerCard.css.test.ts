import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cardCss = readFileSync(
  fileURLToPath(new URL('./DaemonLogsViewerCard.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

describe('DaemonLogsViewerCard touch targets and tokens', () => {
  it('lifts the level chip to a 44px touch target under coarse pointers', () => {
    const coarse = cardCss.match(
      /@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/,
    )?.[1];
    expect(coarse).toBeTruthy();
    const chipRule = coarse?.match(/(^|\n)\s*\.levelChip[^{]*\{[^}]*\}/)?.[0];
    expect(chipRule).toBeTruthy();
    expect(chipRule).toMatch(/min-height:\s*44px/);
  });

  it('lifts the search input to a 44px touch target under coarse pointers', () => {
    const coarse = cardCss.match(
      /@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/,
    )?.[1];
    const searchRule = coarse?.match(/(^|\n)\s*\.searchInput\s*\{[^}]*\}/)?.[0];
    expect(searchRule).toBeTruthy();
    expect(searchRule).toMatch(/min-height:\s*44px/);
  });

  it('keeps a visible inset focus ring on the chip and log viewport', () => {
    expect(cardCss).toMatch(
      /\.levelChip:focus-visible,\s*\.logViewport:focus-visible\s*\{[^}]*outline:\s*2px solid/,
    );
    expect(cardCss).toMatch(/outline-offset:\s*-2px/);
  });

  it('uses a defined code surface token for the log viewport', () => {
    expect(cardCss).not.toMatch(/--code-background/);
    const viewport = cardCss.match(/(^|\n)\.logViewport\s*\{[^}]*\}/)?.[0];
    expect(viewport).toMatch(/background:\s*var\(--code-block-bg/);
  });
});
