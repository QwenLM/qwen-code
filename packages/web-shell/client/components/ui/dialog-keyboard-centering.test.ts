import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Both dialog primitives must center within the visible region above the
// software keyboard using the same inset expression: iOS overlays the
// keyboard without resizing the layout viewport, and the app root syncs
// --web-shell-visual-viewport-inset-bottom to the portal root. The
// real-browser geometry proof lives in the mobile composer e2e (expanded
// editor); this guard keeps the independently written class strings from
// drifting apart.
const CENTERING =
  /top-\[calc\(50%_-_var\(--web-shell-visual-viewport-inset-bottom,0px\)\/2\)\]/;
const INSET = 'var(--web-shell-visual-viewport-inset-bottom,0px)';

function source(name: string): string {
  return readFileSync(resolve(__dirname, name), 'utf8');
}

function clientSource(relative: string): string {
  return readFileSync(resolve(__dirname, '../..', relative), 'utf8');
}

describe('dialog keyboard-aware centering', () => {
  it('uses the identical inset-aware top expression in both primitives', () => {
    const dialog = source('dialog.tsx').match(CENTERING)?.[0];
    const alertDialog = source('alert-dialog.tsx').match(CENTERING)?.[0];

    expect(dialog).toBeDefined();
    expect(alertDialog).toBe(dialog);
  });

  it('leaves no plain viewport centering behind', () => {
    for (const name of ['dialog.tsx', 'alert-dialog.tsx']) {
      expect(source(name)).not.toMatch(/fixed top-1\/2 left-1\/2/);
    }
  });

  it('caps the alert dialog height by the same inset', () => {
    expect(source('alert-dialog.tsx')).toMatch(
      /max-h-\[calc\(100vh_-_2rem_-_var\(--web-shell-visual-viewport-inset-bottom,0px\)\)\]/,
    );
  });

  it('caps the dialog primitive itself so uncapped consumers fit the band', () => {
    const dialog = source('dialog.tsx');

    expect(dialog).toContain(
      'max-h-[calc(100dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px)_-_16px)]',
    );
    expect(dialog).toContain('overflow-y-auto');
  });
});

// Centering alone regresses any dialog taller than the visible band: its
// header would sit above the top of the screen. Every consumer that
// overrides the primitive's max-h via className (twMerge keeps the
// consumer's cap) must therefore subtract the inset as well. This closure
// pin kills reverting any single site; new max-h overrides must be added
// here deliberately.
describe('dialog max-h override closure', () => {
  const consumers: Array<{ file: string; oldCap: string; newCap: string }> = [
    {
      file: 'components/extensions/ExtensionsManagerPage.tsx',
      oldCap: 'max-h-[calc(100vh-2rem)]',
      newCap: `max-h-[calc(100vh_-_2rem_-_var(--web-shell-visual-viewport-inset-bottom,0px))]`,
    },
    {
      file: 'components/managed/ManagedPermissionRulesDialog.tsx',
      oldCap: 'max-h-[90vh]',
      newCap: `max-h-[calc(90vh_-_${INSET})]`,
    },
    {
      file: 'components/managed/ManagedExtensionsManagerPage.tsx',
      oldCap: 'max-h-[80vh]',
      newCap: `max-h-[calc(80vh_-_${INSET})]`,
    },
    {
      file: 'components/agents/AgentCreatePage.tsx',
      oldCap: 'max-h-[calc(100vh-2rem)]',
      newCap: `max-h-[calc(100vh_-_2rem_-_var(--web-shell-visual-viewport-inset-bottom,0px))]`,
    },
    {
      file: 'components/managed/ManagedSessionWorktrees.tsx',
      oldCap: 'max-h-[80vh]',
      newCap: `max-h-[calc(80vh_-_${INSET})]`,
    },
    {
      file: 'components/managed/ManagedSurfaceDecisionsDialog.tsx',
      oldCap: 'max-h-[85vh]',
      newCap: `max-h-[calc(85vh_-_${INSET})]`,
    },
    {
      file: 'components/managed/ManagedArtifactLibraryPage.tsx',
      oldCap: 'max-h-[90vh]',
      newCap: `max-h-[calc(90vh_-_${INSET})]`,
    },
    {
      file: 'components/managed/ManagedToolResultPanel.tsx',
      oldCap: 'max-h-[90vh]',
      newCap: `max-h-[calc(90vh_-_${INSET})]`,
    },
    {
      file: 'components/managed/ManagedSideQueryPanel.tsx',
      oldCap: 'max-h-[85vh]',
      newCap: `max-h-[calc(85vh_-_${INSET})]`,
    },
    {
      file: 'components/skills/SkillInstallDialog.tsx',
      oldCap: 'max-h-[calc(100dvh-2rem)]',
      newCap: `max-h-[calc(100dvh_-_2rem_-_var(--web-shell-visual-viewport-inset-bottom,0px))]`,
    },
    {
      file: 'components/sidebar/RetargetPrDialog.tsx',
      oldCap: 'max-h-[85dvh]',
      newCap: `max-h-[calc(85dvh_-_${INSET})]`,
    },
    {
      file: 'components/sidebar/MergePrDialog.tsx',
      oldCap: 'max-h-[85dvh]',
      newCap: `max-h-[calc(85dvh_-_${INSET})]`,
    },
  ];

  for (const { file, oldCap, newCap } of consumers) {
    it(`keeps ${file} inset-aware`, () => {
      const text = clientSource(file);

      expect(text).toContain(newCap);
      expect(text).not.toContain(oldCap);
    });
  }

  // Unlayered CSS-module max-height beats the primitive's layered utility
  // cap, so module caps on dialog content must subtract the inset too.
  it('keeps the LiveVoiceButton module cap inset-aware', () => {
    const css = clientSource('live/LiveVoiceButton.module.css')
      .replace(/\s+/g, ' ')
      .replace(/\( /g, '(')
      .replace(/ \)/g, ')');

    expect(css).toMatch(
      /\.dialog \{[^}]*max-height: calc\(100dvh - 32px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\)/,
    );
  });
});
