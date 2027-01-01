/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function readTeamPassword(
  form: HTMLFormElement,
  name: 'password' | 'currentPassword' | 'confirmPassword' = 'password',
): string | undefined {
  // FormData replaces unpaired surrogates before we can reject them.
  const input = form.elements.namedItem(name);
  if (!(input instanceof HTMLInputElement)) return undefined;
  const password = input.value;
  if (password.length > 256 || /[\uD800-\uDFFF]/u.test(password))
    return undefined;
  const length = Array.from(password).length;
  return length >= 12 && length <= 128 ? password : undefined;
}
