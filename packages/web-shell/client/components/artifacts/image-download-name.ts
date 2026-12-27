/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** A download name for an inline image, from its data URL's subtype. */
export function imageDownloadName(src: string): string {
  const match = src.match(/^data:image\/([a-z0-9+.+-]+)/i);
  const ext = (match?.[1] ?? 'png').split('+')[0].toLowerCase();
  return `image.${ext}`;
}
