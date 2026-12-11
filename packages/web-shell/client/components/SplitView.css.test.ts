import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

describe('SplitView session picker', () => {
  it('bounds the picker width to the available chat pane', () => {
    const root = postcss.parse(
      readFileSync(
        fileURLToPath(new URL('./SplitView.module.css', import.meta.url)),
        'utf8',
      ),
    );
    const widths: string[] = [];
    root.walkRules('.picker', (rule) => {
      rule.walkDecls(/^(min|max)-width$/, (declaration) => {
        widths.push(`${declaration.prop}: ${declaration.value}`);
      });
    });

    expect(widths).toEqual([
      'min-width: min(220px, calc(100cqw - 28px))',
      'max-width: min(560px, calc(100vw - 16px), calc(100cqw - 28px))',
    ]);
  });
});
