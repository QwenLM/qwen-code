// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolve } from 'node:path';
import { normalizePath } from 'vite';
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_STUBS } from '../../../vite.lib.config';
import * as imageProxyAuthReal from './image-proxy-auth';
import * as imageProxyAuthStub from './image-proxy-auth.transcript-stub';

const MODULE_PATH = normalizePath(
  resolve(import.meta.dirname, './image-proxy-auth.ts'),
);
const STUB_PATH = normalizePath(
  resolve(import.meta.dirname, './image-proxy-auth.transcript-stub.ts'),
);

describe('image-proxy-auth transcript stub parity & wiring', () => {
  it('mirrors every runtime export of image-proxy-auth and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(imageProxyAuthStub).sort()).toEqual(
      Object.keys(imageProxyAuthReal).sort(),
    );
    expect(TRANSCRIPT_STUBS.get(MODULE_PATH)).toBe(STUB_PATH);
  });

  it('keeps stubbed helpers side-effect-free without pulling tldts', () => {
    expect(imageProxyAuthStub.ImageProxyContext).toBeNull();
    expect(imageProxyAuthStub.useImageProxyConfig()).toBeUndefined();
    expect(imageProxyAuthStub.useMergedImageProxyConfig()).toBeUndefined();
    expect(imageProxyAuthStub.isSameSiteOrigin()).toBe(true);
    expect(
      imageProxyAuthStub.resolveImageProxyTarget('https://example.com/a.png'),
    ).toEqual({
      requestUrl: `/image-proxy?url=${encodeURIComponent('https://example.com/a.png')}`,
      fetchAsBlob: false,
    });
  });
});
