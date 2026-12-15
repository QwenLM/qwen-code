/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { matchRoute } from '../../src/daemon/acpTransportUtils.js';

describe('acpRouteTable context-requests routes', () => {
  it('maps GET /session/:id/context-requests to _qwen/session/context_requests', () => {
    const matched = matchRoute('/session/s-42/context-requests', 'GET');
    expect(matched).not.toBeNull();
    expect(matched!.mapping.method).toBe('_qwen/session/context_requests');
    expect(
      matched!.mapping.extractParams(
        matched!.segments,
        undefined,
        'GET',
        new URLSearchParams(),
      ),
    ).toEqual({ sessionId: 's-42' });
  });

  it('maps POST /session/:id/context-requests/capture to _qwen/session/context_requests_capture', () => {
    const matched = matchRoute(
      '/session/s-42/context-requests/capture',
      'POST',
    );
    expect(matched).not.toBeNull();
    expect(matched!.mapping.method).toBe(
      '_qwen/session/context_requests_capture',
    );
    expect(
      matched!.mapping.extractParams(
        matched!.segments,
        { action: 'enable', sessionId: 'wrong-owner', payload: 'ignored' },
        'POST',
        new URLSearchParams(),
      ),
    ).toEqual({ sessionId: 's-42', action: 'enable' });
  });
});
