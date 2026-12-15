/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import { SessionRequestInspector } from '@qwen-code/qwen-code-core/core/request-inspector.js';
import { handleContextRequestsExtMethod } from './context-request-status.js';

describe('handleContextRequestsExtMethod', () => {
  it('reads disabled default snapshot, enables capture, records, and clears on disable', () => {
    const config = { getSessionId: () => 'sess-1' };
    const inspector = new SessionRequestInspector(config, 'sess-1');
    const resolve = (id: string) => {
      if (id !== 'sess-1') throw new Error('not found');
      return { requestInspector: inspector };
    };

    const initial = handleContextRequestsExtMethod(
      SERVE_STATUS_EXT_METHODS.sessionContextRequests,
      { sessionId: 'sess-1' },
      resolve,
    );
    expect(initial['enabled']).toBe(false);
    expect(initial['requests']).toEqual([]);

    const enabled = handleContextRequestsExtMethod(
      SERVE_CONTROL_EXT_METHODS.sessionContextRequestsCapture,
      { sessionId: 'sess-1', action: 'enable' },
      resolve,
    );
    expect(enabled['enabled']).toBe(true);

    inspector.beginRequest({
      request: {
        model: 'qwen-coder',
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      },
      promptId: 'p-1',
    });

    const populated = handleContextRequestsExtMethod(
      SERVE_STATUS_EXT_METHODS.sessionContextRequests,
      { sessionId: 'sess-1' },
      resolve,
    );
    expect((populated['requests'] as unknown[]).length).toBe(1);

    const disabled = handleContextRequestsExtMethod(
      SERVE_CONTROL_EXT_METHODS.sessionContextRequestsCapture,
      { sessionId: 'sess-1', action: 'disable' },
      resolve,
    );
    expect(disabled['enabled']).toBe(false);
    expect(disabled['requests']).toEqual([]);
  });

  it('rejects missing sessionId and invalid capture actions', () => {
    const config = { getSessionId: () => 'sess-1' };
    const inspector = new SessionRequestInspector(config, 'sess-1');
    const resolve = () => ({ requestInspector: inspector });

    expect(() =>
      handleContextRequestsExtMethod(
        SERVE_STATUS_EXT_METHODS.sessionContextRequests,
        {},
        resolve,
      ),
    ).toThrow(/Invalid or missing sessionId/);

    expect(() =>
      handleContextRequestsExtMethod(
        SERVE_CONTROL_EXT_METHODS.sessionContextRequestsCapture,
        { sessionId: 'sess-1', action: 'dump_raw' },
        resolve,
      ),
    ).toThrow(/Invalid capture action/);
  });
});
