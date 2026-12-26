/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function notificationForModel(
  item: { modelText: string; enqueuedAt?: number },
  text = item.modelText,
): string {
  if (item.enqueuedAt === undefined) return text;
  const delay = Date.now() - item.enqueuedAt;
  if (delay < 60_000) return text;
  return text.replace(
    /<\/task-notification>\s*$/,
    `<delivery-delay-ms>${delay}</delivery-delay-ms>\n<delivery-note>This result was queued. Check whether it is still relevant before acting.</delivery-note>\n$&`,
  );
}
