import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  fileURLToPath(new URL('./TrajectoryDetail.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

describe('TrajectoryDetail wide phase breakdown fact', () => {
  it('spans the full facts grid row', () => {
    expect(css).toMatch(/\.factWide \{[^}]*grid-column: 1 \/ -1;/);
  });
});
