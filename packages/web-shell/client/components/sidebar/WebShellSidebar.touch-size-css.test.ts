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
    // The block must carry ONLY custom properties. Enumerating a fixed list of
    // layout properties would let any other concrete declaration (padding,
    // flex, …) leak the sidebar box onto the portal root, so assert the shape
    // of every declaration instead.
    const properties = declarations
      .split(';')
      .map((declaration) => declaration.trim())
      .filter(Boolean)
      .map((declaration) => declaration.split(':')[0]!.trim());
    expect(properties.length).toBeGreaterThan(0);
    for (const property of properties) {
      expect(property.startsWith('--')).toBe(true);
    }
  });

  it('still gives the sidebar itself its layout box', () => {
    const layout = css.match(/\n\.sidebar\s*\{([^}]*)\}/);
    expect(layout).not.toBeNull();
    expect(layout![1]).toContain('position: relative;');
  });
});

describe('SessionDetails sheet enlarged touch sizes', () => {
  it('declares the enlarged sheet row link and action button heights', () => {
    const linkRule = css.match(
      /\.sessionDetailsSheet\s+\.sessionDetailsRow\s+a\s*\{([^}]*)\}/,
    );
    expect(linkRule).not.toBeNull();
    expect(linkRule![1]).toContain('min-height: 44px;');

    const buttonRule = css.match(
      /\.sessionDetailsSheet\s+\.sessionDetailsRow\s+button:not\(\.sessionDetailsCopyButtonSheet\)\s*\{([^}]*)\}/,
    );
    expect(buttonRule).not.toBeNull();
    expect(buttonRule![1]).toContain(
      'min-height: var(--sidebar-touch-target-lg, 44px);',
    );
  });
});
