// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ColumnProfile } from './ColumnProfile';
import { chartSample } from './chart-data';

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('omits the column profile when the sample has no rows', async () => {
  const sample = chartSample({
    source: 'CSV',
    columns: [0],
    rowCount: 0,
    sourceRow: (i) => i + 1,
    heading: () => 'Amount',
    value: () => '',
  });
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ColumnProfile sample={sample} />
      </I18nProvider>,
    ),
  );
  expect(
    host.querySelector('[data-web-shell-column-profile-toggle]'),
  ).toBeNull();
});

it('omits the column profile when the sample has no columns', async () => {
  const sample = chartSample({
    source: 'CSV',
    columns: [],
    rowCount: 3,
    sourceRow: (i) => i + 1,
    heading: () => '',
    value: () => '',
  });
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ColumnProfile sample={sample} />
      </I18nProvider>,
    ),
  );
  expect(
    host.querySelector('[data-web-shell-column-profile-toggle]'),
  ).toBeNull();
});
