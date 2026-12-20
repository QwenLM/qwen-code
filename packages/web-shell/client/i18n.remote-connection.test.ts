/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';

describe('remote connection diagnostics i18n', () => {
  it('keeps the blocked remote-origin copy in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    expect(en('remoteAccess.rejectedOrigins')).toBe('Blocked page origins');
    expect(zh('remoteAccess.rejectedOrigins')).toBe('被拒绝的页面来源');
    expect(en('remoteAccess.allowOrigin')).toBe('Allow');
    expect(zh('remoteAccess.allowOrigin')).toBe('允许');
    expect(en('remoteAccess.rejectedOriginsHint')).toContain(
      'disconnects existing remote connections',
    );
    expect(zh('remoteAccess.rejectedOriginsHint')).toContain(
      '现有远程连接将断开',
    );
    expect(en('remoteAccess.rejectedOriginCount', { count: 3 })).toBe(
      'Blocked attempts: 3',
    );
    expect(zh('remoteAccess.rejectedOriginCount', { count: 3 })).toBe(
      '已拦截 3 次',
    );
    expect(getTranslator('ru')('remoteAccess.allowOrigin')).toBe('Allow');
  });

  it('keeps the TLS certificate metadata and trust guidance in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    for (const key of [
      'remoteAccess.certificateSubject',
      'remoteAccess.certificateIssuer',
      'remoteAccess.certificateFingerprint',
      'remoteAccess.certificateValidTo',
      'remoteAccess.certificateTrust',
    ]) {
      expect(en(key)).not.toBe(key);
      expect(zh(key)).not.toBe(key);
      expect(zh(key)).not.toBe(en(key));
    }
    expect(en('remoteAccess.certificateTrust')).toContain('rootCA.pem');
    expect(zh('remoteAccess.certificateTrust')).toContain('rootCA.pem');
    expect(getTranslator('ru')('remoteAccess.certificateFingerprint')).toBe(
      'SHA-256 fingerprint',
    );
  });
});
