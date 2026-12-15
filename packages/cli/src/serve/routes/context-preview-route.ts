/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  parseContextPreviewRequestParams,
  type ServeSessionContextPreviewRequest,
  type ServeSessionContextPreviewStatus,
} from '@qwen-code/acp-bridge/status';

export async function forwardSessionContextPreviewRead(
  bridge: {
    getSessionContextPreviewStatus(
      sessionId: string,
      request: ServeSessionContextPreviewRequest,
      opts?: { trusted?: boolean },
    ): Promise<ServeSessionContextPreviewStatus>;
  },
  sessionId: string,
  rawQuery: Record<string, unknown>,
  trusted: boolean,
): Promise<
  | { ok: true; data: ServeSessionContextPreviewStatus }
  | { ok: false; error: string }
> {
  const parsed = parseContextPreviewRequestParams(rawQuery);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  const data = await bridge.getSessionContextPreviewStatus(
    sessionId,
    parsed.request,
    { trusted },
  );
  return { ok: true, data };
}
