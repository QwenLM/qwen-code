import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Both dialog primitives must center within the visible region above the
// software keyboard using the same inset expression: iOS overlays the
// keyboard without resizing the layout viewport, and the app root syncs
// --web-shell-visual-viewport-inset-bottom to the portal root. The
// real-browser geometry proof lives in the mobile composer e2e (expanded
// editor); this guard keeps the two independently written class strings
// from drifting apart.
const CENTERING =
  /top-\[calc\(50%_-_var\(--web-shell-visual-viewport-inset-bottom,0px\)\/2\)\]/;

function source(name: string): string {
  return readFileSync(resolve(__dirname, name), 'utf8');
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
});
