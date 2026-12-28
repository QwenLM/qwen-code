/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const ARTIFACT_TITLE_MAX_LENGTH = 200;
export const ARTIFACT_WORKSPACE_PATH_MAX_LENGTH = 500;

export function hasControlCharacter(
  value: string,
  allowLineWhitespace = false,
): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      allowLineWhitespace &&
      (code === 0x09 || code === 0x0a || code === 0x0d)
    ) {
      continue;
    }
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x200b && code <= 0x200f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}

export function hasUnsafeDisplayPayload(value: string): boolean {
  return (
    /<\s*\/?[a-z!]|&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]+);|javascript\s*:|data\s*:\s*(?:text\/(?:html|javascript)|application\/javascript|image\/svg\+xml)/i.test(
      value,
    ) || /(?:^|[\s"'`<])on[a-z][a-z0-9-]*\s*=/i.test(value)
  );
}

export function isRecordableDerivedChild(
  title: string,
  workspacePath: string,
): boolean {
  const trimmedTitle = title.trim();
  const trimmedPath = workspacePath.trim();
  if (title !== trimmedTitle || workspacePath !== trimmedPath) {
    return false;
  }
  return (
    trimmedTitle.length > 0 &&
    trimmedTitle.length <= ARTIFACT_TITLE_MAX_LENGTH &&
    trimmedPath.length <= ARTIFACT_WORKSPACE_PATH_MAX_LENGTH &&
    !hasControlCharacter(trimmedTitle) &&
    !hasUnsafeDisplayPayload(trimmedTitle) &&
    !hasControlCharacter(trimmedPath) &&
    !hasUnsafeDisplayPayload(trimmedPath)
  );
}
