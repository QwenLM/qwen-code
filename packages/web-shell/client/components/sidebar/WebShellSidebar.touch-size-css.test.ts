import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  fileURLToPath(new URL('./WebShellSidebar.module.css', import.meta.url)),
  'utf8',
);

/**
 * A portal-root selector must share only the touch-size custom properties.
 * Sheets mount outside `.sidebar`, so making the portal root a selector of the
 * layout rule also gives it the sidebar's width, height, flex display and
 * hidden overflow on every page.
 */
describe('WebShellSidebar shared touch-size scope', () => {
  it('keeps the shared touch-size declaration separate from the sidebar layout box', () => {
    const block = css.match(
      /\.sidebar,\s*\n\[data-web-shell-portal-root\]\s*\{([\s\S]*?)\n\}/,
    );
    expect(block).not.toBeNull();
    const declarations = block![1]!;
    expect(declarations).toContain('--sidebar-touch-target: 40px;');
    expect(declarations).toContain('--sidebar-touch-target-lg: 44px;');
    for (const property of [
      'position',
      'display',
      'width',
      'height',
      'min-width',
      'min-height',
      'max-width',
      'overflow',
      'overflow-x',
      'overflow-y',
    ]) {
      expect(declarations).not.toMatch(
        new RegExp(`(^|\\n)\\s*${property}\\s*:`),
      );
    }
  });

  it('still gives the sidebar itself its layout box', () => {
    const layout = css.match(/\n\.sidebar\s*\{([^}]*)\}/);
    expect(layout).not.toBeNull();
    expect(layout![1]).toContain('position: relative;');
  });
});
