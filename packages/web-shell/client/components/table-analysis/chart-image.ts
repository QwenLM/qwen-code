import type { WebShellLanguage } from '../../i18n-language';
import type { ChartSample } from './chart-data';
import { chartMessages } from './messages';

const ns = 'http://www.w3.org/2000/svg';

export function exportScope(
  language: WebShellLanguage,
  source: string,
  s: ChartSample['scope'],
) {
  const m = chartMessages[language];
  const input = s.input === 'result' ? m.preview : m[s.input];
  return [
    source,
    `${m.total}: ${s.totalRows ?? m.unknown}`,
    s.input !== 'result' && s.returnedRows !== undefined
      ? `${m.preview}: ${s.returnedRows}`
      : '',
    s.input === 'selection' && s.filteredRows !== undefined
      ? `${m.filtered}: ${s.filteredRows}`
      : '',
    `${input}: ${s.inputRows} × ${s.inputColumns}`,
    s.previewTruncated
      ? s.input === 'result'
        ? m.resultTruncated
        : m.truncated
      : '',
    `${m.sample}: ${m.first} ${s.sampleRows} × ${s.sampleColumns}`,
    `${m.omitted}: ${s.omittedRows} ${m.rows}, ${s.omittedColumns} ${m.columns}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function chartImage(
  plot: SVGSVGElement,
  scope: string,
  labels: string[],
  horizontal: boolean,
  scatter: boolean,
  title: string,
) {
  const image = document.createElementNS(ns, 'svg');
  const step = 200;
  const width = horizontal
    ? 1300
    : scatter
      ? 800
      : Math.max(800, labels.length * step);
  const height = horizontal ? labels.length * 48 : 300;
  const caption = (value: string, x: number, y: number, limit: number) => {
    const text = document.createElementNS(ns, 'text');
    text.setAttribute('x', String(x));
    text.setAttribute('y', String(y));
    const chars = Array.from(
      value.replace(
        /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,
        '�',
      ),
    );
    text.textContent =
      chars.length > limit
        ? chars.slice(0, limit - 1).join('') + '…'
        : chars.join('');
    image.append(text);
  };
  const lines = [title.slice(0, 1024), scope].flatMap(
    (line) => line.match(/.{1,55}/gu) ?? [],
  );
  const top = 50 + lines.length * 20;
  const captions = labels.map(
    (label) => label.slice(0, 112).match(/.{1,14}/gu) ?? [],
  );
  const footer = 28 + 20 * Math.max(...captions.map((parts) => parts.length));
  image.setAttribute('width', String(width));
  image.setAttribute(
    'height',
    String(
      top +
        height +
        (horizontal ? 10 : scatter ? labels.length * 20 + 20 : footer),
    ),
  );
  image.setAttribute('font-family', 'sans-serif');
  image.setAttribute('font-size', '13');
  image.setAttribute('style', 'background:white');
  image.setAttribute('fill', '#111827');
  lines.forEach((line, i) => caption(line, 12, 22 + i * 20, 55));
  const drawing = document.createElementNS(ns, 'svg');
  drawing.setAttribute('y', String(top));
  drawing.setAttribute('width', String(horizontal ? 500 : width));
  drawing.setAttribute('height', String(height));
  for (const mark of plot.querySelectorAll('line,rect,circle')) {
    const shape = document.createElementNS(ns, mark.localName);
    for (const key of [
      'x',
      'y',
      'width',
      'height',
      'rx',
      'cx',
      'cy',
      'r',
      'x1',
      'x2',
      'y1',
      'y2',
      'stroke-width',
      'stroke-dasharray',
    ]) {
      const value = mark.getAttribute(key);
      if (value === null) continue;
      if (
        key === 'stroke-dasharray'
          ? value !== '6 4'
          : !/^\d+(?:\.\d+)?(?:e-?\d+)?%?$/.test(value)
      )
        return '';
      shape.setAttribute(key, value);
    }
    const group = mark.closest('svg > g');
    const color = !group
      ? '#737373'
      : group.previousElementSibling === plot.firstElementChild
        ? '#1e293b'
        : '#2563eb';
    shape.setAttribute(mark.localName === 'line' ? 'stroke' : 'fill', color);
    drawing.append(shape);
  }
  if (!drawing.querySelector('circle,rect')) return '';
  image.append(drawing);
  labels.forEach((label, i) => {
    if (horizontal) caption(label, 515, top + i * 48 + 28, 55);
    else if (scatter) caption(label, 12, top + height + 20 + i * 20, 55);
    else
      captions[i]!.forEach((part, j) => {
        caption(
          part,
          ((i + 0.5) * width) / labels.length,
          top + height + 24 + j * 20,
          14,
        );
        image.lastElementChild!.setAttribute('text-anchor', 'middle');
      });
  });
  return new XMLSerializer().serializeToString(image);
}

export function downloadChart(svg: string) {
  const link = document.createElement('a');
  link.download = 'chart.svg';
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
