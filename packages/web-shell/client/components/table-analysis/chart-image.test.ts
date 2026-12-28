// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { chartImage } from './chart-image';

it('exports standalone geometry and full histogram edges without controls', () => {
  const plot = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  plot.setAttribute('aria-label', 'PRIVATE_META');
  plot.innerHTML = '<line y1="95%"/><g><rect width="49%"/><ellipse/></g>';
  const svg = chartImage(
    plot,
    'Analysis sample: 4 × 3\n<text>',
    ['2 · [-20, 490)', '2 · [490, 1000]'],
    false,
    false,
    'Amount & quantity',
  );
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  expect(doc.querySelector('parsererror,ellipse')).toBeNull();
  const hostile = chartImage(
    plot,
    'scope',
    ['\u0000</text><script>'],
    false,
    false,
    'title',
  );
  const parsed = new DOMParser().parseFromString(hostile, 'image/svg+xml');
  expect(parsed.querySelector('parsererror,script')).toBeNull();
  expect(parsed.documentElement.textContent).toContain('�</text><script>');
  const longValue = '#100 · 1234567890123456 · East';
  expect(
    chartImage(plot, 'scope', [longValue], true, false, 'Value'),
  ).toContain(longValue);
  plot
    .querySelector('rect')!
    .setAttribute('width', 'url(https://invalid.example)');
  expect(chartImage(plot, 'scope', ['one'], false, false, 'safe')).toBe('');
  expect(doc.querySelector('svg svg rect')?.getAttribute('width')).toBe('49%');
  expect(doc.documentElement.textContent).toBe(
    'Amount & quantityAnalysis sample: 4 × 3<text>2 · [-20, 490)2 · [490, 1000]',
  );
});
