/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
const INVALID_TITLE_CHARACTERS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff\p{Cs}]/gu;
const BLANK_TITLE =
  /^[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]*$/u;

export function normalizeReportTitle(
  title: string,
  hasUnsafeMarkup: (value: string) => boolean,
): string {
  const cleanedTitle = title.replace(INVALID_TITLE_CHARACTERS, '').trim();
  let normalizedTitle = '';
  for (const character of cleanedTitle) {
    if (normalizedTitle.length + character.length > 200) break;
    normalizedTitle += character;
  }
  normalizedTitle = normalizedTitle.trim();
  return BLANK_TITLE.test(normalizedTitle) || hasUnsafeMarkup(normalizedTitle)
    ? 'Report'
    : normalizedTitle;
}

export function createOnlyError(
  createOnly: boolean | undefined,
  existing: unknown,
  atCapacity: boolean,
): { message: string; field?: string } | undefined {
  if (!createOnly) return undefined;
  if (existing)
    return { message: 'Cannot register without replacing another artifact' };
  if (atCapacity)
    return { message: 'Artifact store is full', field: 'artifactId' };
  return undefined;
}
