/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  OAUTH_ALERT_LONG_WINDOW_MS,
  OAUTH_ALERT_MAX_RETAINED_TIMESTAMPS,
  OAUTH_ALERT_PROBE_WINDOW_MS,
  OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD,
  OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD,
  OAuthAlertMonitor,
} from './alert-monitor.js';

describe('OAuthAlertMonitor', () => {
  it('starts empty and raises unauthorized attempt immediately on a single event', () => {
    let now = 1_700_000_000_000;
    const monitor = new OAuthAlertMonitor({
      knownProviderIds: new Set(['github', 'dingtalk']),
      now: () => now,
    });

    expect(monitor.getSnapshot().alerts).toEqual([]);
    expect(monitor.toDaemonIssues()).toEqual([]);

    monitor.recordUnauthorizedAttempt('dingtalk');
    const snap = monitor.getSnapshot();
    expect(snap.alerts).toHaveLength(1);
    expect(snap.alerts[0]).toMatchObject({
      code: 'oauth_unauthorized_attempt',
      severity: 'warning',
      count: 1,
      lastOccurredAt: now,
      providers: ['dingtalk'],
    });
    expect(snap.alerts[0]!.message).toContain('1 unauthorized OAuth');
    expect(snap.alerts[0]!.message).toContain('dingtalk');
    expect(snap.alerts[0]!.message).toContain('daemon log');

    // Decays cleanly after the 24h sliding window elapses.
    now += OAUTH_ALERT_LONG_WINDOW_MS + 1;
    expect(monitor.getSnapshot().alerts).toEqual([]);
  });

  it('ignores unknown provider IDs so untrusted route inputs are never reflected', () => {
    const monitor = new OAuthAlertMonitor({
      knownProviderIds: new Set(['github']),
      now: () => 1_700_000_000_000,
    });

    monitor.recordUnauthorizedAttempt('evil<script>provider');
    monitor.recordProviderError('unknown-attacker-id');
    const snap = monitor.getSnapshot();
    expect(snap.alerts).toHaveLength(2);
    for (const alert of snap.alerts) {
      expect(alert.providers).toBeUndefined();
      expect(alert.message).not.toContain('evil');
      expect(alert.message).not.toContain('attacker');
    }
  });

  it('triggers oauth_probe_spike only at configured callback/auth thresholds and decays after 15m', () => {
    let now = 1_700_000_000_000;
    const monitor = new OAuthAlertMonitor({
      now: () => now,
    });

    for (let i = 0; i < OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD - 1; i += 1) {
      monitor.recordCallbackProbe();
    }
    for (let i = 0; i < OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD - 1; i += 1) {
      monitor.recordAuthRejection();
    }
    expect(monitor.getSnapshot().alerts).toEqual([]);

    monitor.recordCallbackProbe();
    let snap = monitor.getSnapshot();
    expect(snap.alerts).toHaveLength(1);
    expect(snap.alerts[0]).toMatchObject({
      code: 'oauth_probe_spike',
      count: OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD,
    });

    monitor.recordAuthRejection();
    snap = monitor.getSnapshot();
    expect(snap.alerts).toHaveLength(1);
    expect(snap.alerts[0]!.count).toBe(
      OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD +
        OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD,
    );
    expect(snap.alerts[0]!.message).toContain('invalid OAuth callback');
    expect(snap.alerts[0]!.message).toContain('rejected primary auth');

    now += OAUTH_ALERT_PROBE_WINDOW_MS + 1;
    expect(monitor.getSnapshot().alerts).toEqual([]);
  });

  it('caps retained timestamps under flood and clears capped state as old entries expire', () => {
    let now = 1_700_000_000_000;
    const monitor = new OAuthAlertMonitor({
      now: () => now,
      probeWindowMs: 1_000,
      callbackProbeThreshold: 2,
      maxRetainedTimestamps: 3,
    });

    monitor.recordCallbackProbe();
    now += 100;
    monitor.recordCallbackProbe();
    now += 100;
    monitor.recordCallbackProbe();
    now += 100;
    monitor.recordCallbackProbe();

    const flooded = monitor.getSnapshot();
    expect(flooded.alerts).toHaveLength(1);
    expect(flooded.alerts[0]).toMatchObject({
      code: 'oauth_probe_spike',
      count: 3,
      capped: true,
    });
    expect(flooded.alerts[0]!.message).toContain('3+');

    // Advance so the oldest retained timestamp expires while 2 remain.
    now += 850;
    const decaying = monitor.getSnapshot();
    expect(decaying.alerts).toHaveLength(1);
    expect(decaying.alerts[0]).toMatchObject({
      code: 'oauth_probe_spike',
      count: 2,
    });
    expect(decaying.alerts[0]!.capped).toBeUndefined();
    expect(decaying.alerts[0]!.message).not.toContain('2+');

    // Advance past all retained entries.
    now += 1_000;
    expect(monitor.getSnapshot().alerts).toEqual([]);
  });

  it('acknowledges individual or all alert codes and immediately re-triggers on new events', () => {
    let now = 1_700_000_000_000;
    const monitor = new OAuthAlertMonitor({
      knownProviderIds: new Set(['github', 'wechat']),
      now: () => now,
    });

    monitor.recordUnauthorizedAttempt('github');
    monitor.recordProviderError('wechat');
    monitor.recordSessionEvicted('github');
    expect(monitor.getSnapshot().alerts.map((a) => a.code)).toEqual([
      'oauth_unauthorized_attempt',
      'oauth_provider_error',
      'oauth_session_evicted',
    ]);

    const ackOne = monitor.acknowledge('oauth_unauthorized_attempt');
    expect(ackOne.acknowledgedAt).toBe(now);
    expect(ackOne.alerts.alerts.map((a) => a.code)).toEqual([
      'oauth_provider_error',
      'oauth_session_evicted',
    ]);

    // A new event even in the exact same millisecond re-triggers immediately.
    monitor.recordUnauthorizedAttempt('github');
    expect(monitor.getSnapshot().alerts.map((a) => a.code)).toEqual([
      'oauth_unauthorized_attempt',
      'oauth_provider_error',
      'oauth_session_evicted',
    ]);

    now += 5_000;
    const ackAll = monitor.acknowledge();
    expect(ackAll.acknowledgedAt).toBe(now);
    expect(ackAll.alerts.alerts).toEqual([]);
    expect(ackAll.alerts.acknowledgedAt).toBe(now);
  });

  it('acknowledging oauth_probe_spike clears both callback and auth-rejection windows', () => {
    const now = 1_700_000_000_000;
    const monitor = new OAuthAlertMonitor({ now: () => now });

    for (let i = 0; i < OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD; i += 1) {
      monitor.recordCallbackProbe();
    }
    for (let i = 0; i < OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD; i += 1) {
      monitor.recordAuthRejection();
    }
    expect(monitor.getSnapshot().alerts.map((a) => a.code)).toEqual([
      'oauth_probe_spike',
    ]);

    const ack = monitor.acknowledge('oauth_probe_spike');
    expect(ack.alerts.alerts).toEqual([]);

    // A single auth rejection would immediately re-trigger if the auth window
    // were left intact, and four callback probes stay below the callback
    // threshold only if the callback window was also cleared.
    monitor.recordAuthRejection();
    for (let i = 0; i < OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD - 1; i += 1) {
      monitor.recordCallbackProbe();
    }
    expect(monitor.getSnapshot().alerts).toEqual([]);

    monitor.recordCallbackProbe();
    expect(monitor.getSnapshot().alerts.map((a) => a.code)).toEqual([
      'oauth_probe_spike',
    ]);
  });

  it('pins the production window, threshold, and retention constants', () => {
    expect(OAUTH_ALERT_LONG_WINDOW_MS).toBe(86_400_000);
    expect(OAUTH_ALERT_PROBE_WINDOW_MS).toBe(900_000);
    expect(OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD).toBe(5);
    expect(OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD).toBe(20);
    expect(OAUTH_ALERT_MAX_RETAINED_TIMESTAMPS).toBe(512);
  });

  it('keeps long-window categories after the 15m probe window and decays them after 24h', () => {
    const start = 1_700_000_000_000;
    let now = start;
    const monitor = new OAuthAlertMonitor({
      knownProviderIds: new Set(['github']),
      now: () => now,
    });

    monitor.recordUnauthorizedAttempt('github');
    monitor.recordProviderError('github');
    monitor.recordSessionEvicted('github');
    for (let i = 0; i < 5; i += 1) {
      monitor.recordCallbackProbe();
    }
    for (let i = 0; i < 20; i += 1) {
      monitor.recordAuthRejection();
    }
    expect(monitor.getSnapshot().alerts.map((a) => a.code)).toEqual([
      'oauth_unauthorized_attempt',
      'oauth_probe_spike',
      'oauth_provider_error',
      'oauth_session_evicted',
    ]);

    // Long-window categories must still be present after the 15m probe window.
    now = start + 900_000 + 1;
    expect(monitor.getSnapshot().alerts.map((a) => a.code)).toEqual([
      'oauth_unauthorized_attempt',
      'oauth_provider_error',
      'oauth_session_evicted',
    ]);

    // They decay only once the 24h window elapses.
    now = start + 86_400_000 + 1;
    expect(monitor.getSnapshot().alerts).toEqual([]);
  });

  it('binds the default 512-timestamp cap under a flood', () => {
    const monitor = new OAuthAlertMonitor({
      now: () => 1_700_000_000_000,
    });
    for (let i = 0; i < 620; i += 1) {
      monitor.recordAuthRejection();
    }
    const alerts = monitor.getSnapshot().alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      code: 'oauth_probe_spike',
      count: 512,
      capped: true,
    });
    expect(alerts[0]!.message).toContain('512+');
  });
});
