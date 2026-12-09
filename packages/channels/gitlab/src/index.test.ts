import { describe, expect, it } from 'vitest';
import { plugin } from './index.js';

describe('gitlab plugin descriptor', () => {
  it('creates new channels with group access disabled', () => {
    const field = plugin.management?.fields.find(
      (item) => item.key === 'groupPolicy',
    );
    expect(field).toMatchObject({ kind: 'enum', default: 'disabled' });
  });
});
