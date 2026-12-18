/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { isSafeModelHistoryName } from './modelHistoryDisplayName.js';

describe('isSafeModelHistoryName', () => {
  it.each([
    'openai/gpt-4o',
    'qwen2.5:7b',
    'model:v1.5',
    'qwen:2.5',
    'Qwen3.8-Max',
    'Claude Sonnet 4.5',
    'API Chat',
  ])('accepts display name %s', (name) => {
    expect(isSafeModelHistoryName(name)).toBe(true);
  });

  it.each([
    'http://secret.example/v1',
    'webdav:secret',
    'custom+thing:secret',
    'jar:file:secret',
    'protox:host.local',
    '//host/share',
    '10.0.0.1',
    '127.1',
    '2001:db8::abcd',
    '[2001:db8::abcd]',
    '[2001:db8::abcd]:8080',
    '[::1]',
    'fe80::1%eth0',
    '\\\\server\\share',
    'registry:8080',
    'my.registry.example/v1',
    'metadata.google.internal',
    'host.docker.internal/v1',
    'api.secret.example.com/v1',
    'localhost',
    'webdav:localhost',
    'user@host',
    'bad<name>',
    'bad\u0000name',
    'a'.repeat(129),
  ])('rejects address-like or unsafe label %j', (name) => {
    expect(isSafeModelHistoryName(name)).toBe(false);
  });

  it('rejects empty labels', () => {
    expect(isSafeModelHistoryName('')).toBe(false);
  });

  it('stays linear on scheme-shaped labels', () => {
    const started = performance.now();
    expect(isSafeModelHistoryName(`http${'.a'.repeat(62)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
