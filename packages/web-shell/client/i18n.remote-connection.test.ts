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
    expect(en('remoteAccess.dismissOrigin')).toBe('Dismiss');
    expect(zh('remoteAccess.dismissOrigin')).toBe('忽略');
    expect(en('remoteAccess.staticOrigins')).toContain('startup flags');
    expect(zh('remoteAccess.staticOrigins')).toContain('启动参数');
    expect(en('remoteAccess.rejectedOriginsExternalHint')).toContain(
      'without restarting',
    );
    expect(zh('remoteAccess.rejectedOriginsExternalHint')).toContain(
      '用户配置',
    );
    expect(en('remoteAccess.externalOriginsHint')).toContain(
      'serve.allowedOrigins',
    );
    expect(zh('remoteAccess.externalOriginsHint')).toContain(
      'serve.allowedOrigins',
    );
    expect(en('remoteAccess.externalFallbackHint')).toContain('--allow-origin');
    expect(zh('remoteAccess.externalFallbackHint')).toContain('--allow-origin');
    const ru = getTranslator('ru');
    expect(ru('remoteAccess.allowOrigin')).toBe('Разрешить');
    expect(ru('remoteAccess.dismissOrigin')).toBe('Скрыть');
    const zhTw = getTranslator('zh-TW');
    expect(zhTw('remoteAccess.allowOrigin')).toBe('允許');
    expect(zhTw('remoteAccess.dismissOrigin')).toBe('忽略');
    const ar = getTranslator('ar');
    expect(ar('remoteAccess.allowOrigin')).toBe('سماح');
    expect(ar('remoteAccess.dismissOrigin')).toBe('تجاهل');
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
