// @vitest-environment jsdom

import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ModelVendor } from '../utils/modelVendor';
import { ModelVendorIcon } from './ModelVendorIcon';

const vendors: ModelVendor[] = [
  'qwen',
  'deepseek',
  'anthropic',
  'openai',
  'gemini',
  'zhipu',
  'moonshot',
  'minimax',
  'xai',
  'mistral',
  'meta',
  'doubao',
  'hunyuan',
];

describe('ModelVendorIcon', () => {
  it.each(vendors)('renders a decorative %s icon with path data', (vendor) => {
    const { container } = render(<ModelVendorIcon vendor={vendor} />);
    const svg = container.querySelector(`[data-model-vendor="${vendor}"]`);
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(svg?.querySelector('path')?.getAttribute('d')).toBeTruthy();
  });
});
