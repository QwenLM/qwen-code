/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Request } from 'express';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { isLoopbackAddress, isLoopbackBind } from '../loopback-binds.js';
import {
  getRequestOAuthSession,
  getVerifiedSameOrigin,
} from '../remote-oauth/csrf.js';

export function isLocalProjectOperator(req: Request): boolean {
  if (
    listenerIdentityOf(req).kind !== 'primary' ||
    !isLoopbackAddress(
      req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '',
    ) ||
    getRequestOAuthSession(req) !== undefined ||
    Object.keys(req.headers).some((name) =>
      /^(?:forwarded|via|x-real-ip|x-forwarded(?:-.*)?)$/i.test(name),
    )
  ) {
    return false;
  }
  try {
    const host = new URL(`http://${req.headers.host ?? ''}`);
    if (!isLoopbackBind(host.hostname)) return false;
  } catch {
    return false;
  }
  // A transparent tunnel that preserves a local authority and forwards no
  // provenance is indistinguishable from a direct local connection.
  for (const source of [
    getVerifiedSameOrigin(req),
    req.headers.origin,
    req.headers.referer,
  ]) {
    if (source === undefined) continue;
    try {
      const url = new URL(source);
      if (
        (url.protocol !== 'http:' && url.protocol !== 'https:') ||
        !isLoopbackBind(url.hostname) ||
        Number(url.port || (url.protocol === 'https:' ? 443 : 80)) !==
          req.socket.localPort
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}
