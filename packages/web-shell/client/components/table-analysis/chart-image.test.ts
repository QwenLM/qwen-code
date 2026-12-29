// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { triggerBlobDownload } from '../artifacts/artifact-download-utils';
import { chartImage, downloadChart } from './chart-image';

vi.mock('../artifacts/artifact-download-utils', () => ({
  triggerBlobDownload: vi.fn(),
}));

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
  const longValue = '#100 · ' + 'A'.repeat(70);
  const horizontal = chartImage(
    plot,
    'scope',
    [longValue],
    true,
    false,
    'Value',
  );
  expect(horizontal).toContain(longValue.slice(0, 54) + '…');
  expect(horizontal).not.toContain(longValue);

  const wrapped = 'abcdefghijklmnopqrstuvwx';
  const wrappedDoc = new DOMParser().parseFromString(
    chartImage(plot, 'scope', [wrapped], false, false, 'Value'),
    'image/svg+xml',
  );
  expect(
    [...wrappedDoc.querySelectorAll('text')].map((node) => node.textContent),
  ).toEqual(['Value', 'scope', 'abcdefghijklmn', 'opqrstuvwx']);
  plot
    .querySelector('rect')!
    .setAttribute('width', 'url(https://invalid.example)');
  expect(chartImage(plot, 'scope', ['one'], false, false, 'safe')).toBe('');
  expect(doc.querySelector('svg svg rect')?.getAttribute('width')).toBe('49%');
  expect(doc.documentElement.textContent).toBe(
    'Amount & quantityAnalysis sample: 4 × 3<text>2 · [-20, 490)2 · [490, 1000]',
  );
});

it('delegates SVG downloads to the shared blob helper', async () => {
  downloadChart('<svg/>');
  expect(triggerBlobDownload).toHaveBeenCalledOnce();
  const [blob, filename] = vi.mocked(triggerBlobDownload).mock.calls[0]!;
  expect(filename).toBe('chart.svg');
  expect(blob).toBeInstanceOf(Blob);
  expect(blob.type).toBe('image/svg+xml');
  const text =
    typeof blob.text === 'function'
      ? await blob.text()
      : await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () =>
            resolve(typeof reader.result === 'string' ? reader.result : '');
          reader.onerror = () =>
            reject(reader.error ?? new Error('Failed to read chart blob'));
          reader.readAsText(blob);
        });
  expect(text).toBe('<svg/>');
});
