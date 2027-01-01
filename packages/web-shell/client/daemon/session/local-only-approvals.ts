/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError, type DaemonClient } from '@qwen-code/sdk/daemon';
import { rememberLocalOnlyRefusal } from '../../utils/local-only-approvals.js';
import { isRecord } from './httpErrors.js';

/**
 * Under the `local-only` permission policy a daemon accepts approvals only
 * from its own machine. It refuses another client's vote with a 403
 * `permission_forbidden` whose reason is `remote_not_allowed`; over the ACP
 * transport the same fields arrive under `data`.
 */
export function isLocalOnlyRefusal(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || error.status !== 403) {
    return false;
  }
  const body = isRecord(error.body) ? error.body : undefined;
  return [body, isRecord(body?.['data']) ? body['data'] : undefined].some(
    (fields) =>
      fields?.['code'] === 'permission_forbidden' &&
      fields['reason'] === 'remote_not_allowed',
  );
}

export function noteLocalOnlyRefusal(
  error: unknown,
  client: DaemonClient,
  requestId: string,
): void {
  if (isLocalOnlyRefusal(error)) {
    rememberLocalOnlyRefusal(client, requestId);
  }
}
