/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServerResponse } from 'node:http';

/**
 * True once the caller can no longer receive the response.
 *
 * Do not use `res.writable`: it is an own data property that stays `true`
 * after a disconnect (measured on Node 22.23.4, 24.22.1 and 26.12.1 —
 * `res.destroyed === true` while `res.writable === true`), so guards keyed
 * on it never fire and the request leaks whatever it already created.
 * `req.aborted` is also wrong here: it only flips while the request body is
 * still arriving, so a caller that finished the POST and then closed during
 * a long spawn would slip past it. `req.destroyed` is too eager — callers
 * close their writable end after sending the body while still waiting for
 * the response.
 */
export function isClientDisconnected(res: ServerResponse): boolean {
  return res.destroyed || res.socket?.writable === false;
}
