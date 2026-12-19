/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { RemoteOAuthSessionStore } from './session-store.js';

function createStore(
  options?: Partial<ConstructorParameters<typeof RemoteOAuthSessionStore>[0]>,
): RemoteOAuthSessionStore {
  return new RemoteOAuthSessionStore({
    secureCookies: false,
    sessionTtlMs: 3_600_000,
    sessionIdleTtlMs: 600_000,
    maxSessions: 8,
    ...options,
  });
}

function createSession(store: RemoteOAuthSessionStore, subject = '42') {
  return store.createSession({
    providerId: 'github',
    providerType: 'github',
    subject,
    displayName: '@alice',
  });
}

describe('RemoteOAuthSessionStore connection revocation', () => {
  it('notifies only the revoked session and isolates listener failures', () => {
    const store = createStore();
    const s1 = createSession(store);
    const s2 = createSession(store);
    const failing = vi.fn(() => {
      throw new Error('boom');
    });
    const healthy = vi.fn();
    const other = vi.fn();

    store.registerSessionConnection(s1.session.id, failing);
    store.registerSessionConnection(s1.session.id, healthy);
    store.registerSessionConnection(s2.session.id, other);

    expect(store.revokeById(s1.session.id)).toBe(true);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();

    expect(store.revokeAll()).toBe(1);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('supports revokeAll except the current session', () => {
    const store = createStore();
    const s1 = createSession(store);
    const s2 = createSession(store);
    const s3 = createSession(store);
    const l1 = vi.fn();
    const l2 = vi.fn();
    const l3 = vi.fn();

    store.registerSessionConnection(s1.session.id, l1);
    store.registerSessionConnection(s2.session.id, l2);
    store.registerSessionConnection(s3.session.id, l3);

    expect(store.revokeAll(s1.session.id)).toBe(2);
    expect(l1).not.toHaveBeenCalled();
    expect(l2).toHaveBeenCalledTimes(1);
    expect(l3).toHaveBeenCalledTimes(1);

    expect(store.revokeAll()).toBe(1);
    expect(l1).toHaveBeenCalledTimes(1);
  });

  it('notifies listeners on LRU eviction', () => {
    const store = createStore({ maxSessions: 2 });
    const s1 = createSession(store);
    const s2 = createSession(store);
    const l1 = vi.fn();
    const l2 = vi.fn();
    store.registerSessionConnection(s1.session.id, l1);
    store.registerSessionConnection(s2.session.id, l2);

    createSession(store);

    expect(l1).toHaveBeenCalledTimes(1);
    expect(l2).not.toHaveBeenCalled();
  });

  it('notifies listeners when expiry is cleaned by verifyCookieHeader and listSessions', () => {
    let now = 1_000_000;
    const store = createStore({ now: () => now });
    const s1 = createSession(store);
    const l1 = vi.fn();
    const l2 = vi.fn();
    store.registerSessionConnection(s1.session.id, l1);

    now += 600_001;
    expect(
      store.verifyCookieHeader(`qwen_session=${s1.cookieValue}`),
    ).toBeUndefined();
    expect(l1).toHaveBeenCalledTimes(1);

    const s2 = createSession(store);
    store.registerSessionConnection(s2.session.id, l2);
    now += 600_001;
    expect(store.listSessions()).toEqual([]);
    expect(l2).toHaveBeenCalledTimes(1);
  });

  it('unregisters idempotently when a connection closes naturally', () => {
    const store = createStore();
    const s1 = createSession(store);
    const unregistered = vi.fn();
    const remaining = vi.fn();

    const unregister = store.registerSessionConnection(
      s1.session.id,
      unregistered,
    );
    store.registerSessionConnection(s1.session.id, remaining);

    unregister();
    unregister();
    store.revokeById(s1.session.id);

    expect(unregistered).not.toHaveBeenCalled();
    expect(remaining).toHaveBeenCalledTimes(1);
  });

  it('reports a throwing revocation listener through onWarning', () => {
    const onWarning = vi.fn();
    const store = createStore({ onWarning });
    const s1 = createSession(store);
    store.registerSessionConnection(s1.session.id, () => {
      throw new Error('teardown boom');
    });

    expect(store.revokeById(s1.session.id)).toBe(true);
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning.mock.calls[0]![0]).toContain('teardown boom');
  });

  it('revokes an expired session via the periodic sweep without any store call', () => {
    vi.useFakeTimers();
    try {
      let now = 1_000_000;
      const store = createStore({ now: () => now });
      const s1 = createSession(store);
      const l1 = vi.fn();
      store.registerSessionConnection(s1.session.id, l1);

      // Advance the injected clock past sessionIdleTtlMs (600_000) without
      // calling any store method; only the background sweep may revoke.
      now += 600_001;
      expect(l1).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(l1).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
