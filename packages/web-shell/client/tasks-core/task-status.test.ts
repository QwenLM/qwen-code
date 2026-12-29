import { describe, expect, it } from 'vitest';
import {
  isActiveTaskStatus,
  isTerminalTaskStatus,
  normalizeTaskStatus,
} from './task-status';

describe('normalizeTaskStatus', () => {
  it('maps protocol aliases onto the canonical display status', () => {
    expect(normalizeTaskStatus('success')).toBe('completed');
    expect(normalizeTaskStatus('error')).toBe('failed');
    expect(normalizeTaskStatus('canceled')).toBe('cancelled');
    expect(normalizeTaskStatus('in_progress')).toBe('running');
  });

  it('passes canonical and Managed-only statuses through unchanged', () => {
    for (const status of [
      'pending',
      'running',
      'waiting',
      'pausing',
      'paused',
      'completed',
      'failed',
      'cancelled',
      'degraded',
      'recovery_blocked',
    ]) {
      expect(normalizeTaskStatus(status)).toBe(status);
    }
  });

  it('does not resolve Object.prototype keys as aliases', () => {
    for (const key of ['toString', 'constructor', 'valueOf', '__proto__']) {
      expect(normalizeTaskStatus(key)).toBe(key);
      expect(isActiveTaskStatus(key)).toBe(false);
      expect(isTerminalTaskStatus(key)).toBe(false);
    }
  });
});

describe('isActiveTaskStatus', () => {
  it('treats running, pausing and paused (and the running alias) as active', () => {
    for (const status of ['running', 'pausing', 'paused', 'in_progress']) {
      expect(isActiveTaskStatus(status)).toBe(true);
    }
  });

  it('treats terminal and other states as inactive', () => {
    for (const status of [
      'completed',
      'failed',
      'cancelled',
      'pending',
      'waiting',
      'degraded',
      'recovery_blocked',
    ]) {
      expect(isActiveTaskStatus(status)).toBe(false);
    }
  });
});

describe('isTerminalTaskStatus', () => {
  it('treats completed, failed, cancelled and their aliases as terminal', () => {
    for (const status of [
      'completed',
      'failed',
      'cancelled',
      'success',
      'error',
      'canceled',
    ]) {
      expect(isTerminalTaskStatus(status)).toBe(true);
    }
  });

  it('treats active and other states as non-terminal', () => {
    for (const status of [
      'running',
      'pausing',
      'paused',
      'pending',
      'waiting',
      'degraded',
      'recovery_blocked',
    ]) {
      expect(isTerminalTaskStatus(status)).toBe(false);
    }
  });
});
