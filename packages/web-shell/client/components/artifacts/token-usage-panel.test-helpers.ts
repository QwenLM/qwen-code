/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function section(
  container: HTMLElement,
  name: 'hero' | 'tokens' | 'time' | 'performance' | 'tools' | 'speed',
): HTMLElement {
  return container.querySelector<HTMLElement>(
    `[data-testid="token-usage-${name}"]`,
  )!;
}

export function rows(scope: Element): Element[] {
  return Array.from(scope.querySelectorAll('[data-share-color], [data-tool]'))
    .filter((node) => node.matches('details, div'))
    .filter(
      (node) => node.parentElement?.closest('[data-share-color]') == null,
    );
}

/** Name, caption, value and share as a row shows them. */
export function rowCells(row: Element): Array<string | null> {
  const head = row.querySelector(':scope > summary, :scope > div')!;
  const [, name, value, share] = Array.from(head.children);
  return [
    name!.children[0]!.textContent,
    name!.children[1]?.textContent ?? null,
    value!.textContent,
    share!.textContent,
  ];
}

export function rowDetails(row: Element): Array<[string, string]> {
  return Array.from(row.querySelectorAll('dl > div')).map((item) => [
    item.querySelector('dt')?.textContent ?? '',
    item.querySelector('dd')?.textContent ?? '',
  ]);
}

export function legend(scope: Element): string[] {
  return Array.from(scope.querySelectorAll(':scope > div > ul > li')).map(
    (item) => item.textContent ?? '',
  );
}

export function modelStats(card: Element): Array<[string, string]> {
  // The first <dl> in a model card is its always-visible API timing grid.
  return Array.from(
    card.querySelectorAll(':scope > dl:first-of-type > div'),
  ).map((row) => [
    row.querySelector('dt')?.textContent ?? '',
    row.querySelector('dd')?.textContent ?? '',
  ]);
}
