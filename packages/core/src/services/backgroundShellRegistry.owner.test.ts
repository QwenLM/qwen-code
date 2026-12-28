/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BackgroundTaskRegistry } from '../agents/background-tasks.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BackgroundShellRegistry,
  type ShellTaskRegistration,
} from './backgroundShellRegistry.js';

describe('owner routing (#15748)', () => {
  let reg: BackgroundShellRegistry;
  let tempDir: string;
  beforeEach(() => {
    reg = new BackgroundShellRegistry();
    tempDir = mkdtempSync(join(tmpdir(), 'qwen-shell-owner-'));
  });
  afterEach(() => {
    reg.reset();
    rmSync(tempDir, { recursive: true, force: true });
  });
  function settle(
    overrides: Partial<ShellTaskRegistration> & { shellId: string },
  ) {
    reg.register({
      command: 'echo ok',
      cwd: tempDir,
      status: 'running',
      startTime: 1000,
      abortController: new AbortController(),
      outputPath: join(tempDir, 'shell.output'),
      ...overrides,
    });
    reg.complete(overrides.shellId, 0, 2000);
  }

  it('drops owner callbacks on reset even with no shells', () => {
    const session = vi.fn();
    const stale = vi.fn().mockReturnValue(true);
    reg.setNotificationCallback(session);
    reg.setAgentNotificationCallback('owner', stale);
    reg.reset();
    settle({ shellId: 'next', ownerAgentId: 'owner' });
    expect(stale).not.toHaveBeenCalled();
    expect(session).toHaveBeenCalledOnce();
  });

  it('delivers to the launching agent instead of the session', () => {
    const session = vi.fn();
    const owner = vi.fn().mockReturnValue(true);
    reg.setNotificationCallback(session);
    reg.setAgentNotificationCallback('agent-a', owner);

    settle({ shellId: 'a', ownerAgentId: 'agent-a' });

    expect(owner).toHaveBeenCalledTimes(1);
    expect(owner.mock.calls[0][1]).toContain('<task-id>a</task-id>');
    expect(owner.mock.calls[0][2]).toMatchObject({
      shellId: 'a',
      status: 'completed',
    });
    expect(session).not.toHaveBeenCalled();
    expect(reg.get('a')!.notified).toBe(true);
  });

  it('does not replay an accepted shell when the owner reattaches the session during delivery', () => {
    const session = vi.fn();
    const owner = vi
      .fn()
      .mockReturnValue(true)
      .mockImplementationOnce(() => {
        reg.setNotificationCallback(session);
        return true;
      });
    reg.setAgentNotificationCallback('worker', owner);
    settle({ shellId: 'job', ownerAgentId: 'worker' });
    expect(owner).toHaveBeenCalledOnce();
    expect(session).not.toHaveBeenCalled();
  });

  it('continues a surrendered claim through live ancestors once, even across a callback replacement', () => {
    const session = vi.fn();
    const stale = vi.fn(() => true);
    const parent = vi.fn(() => true);
    let fallback!: () => void;
    reg.setNotificationCallback(session);
    reg.setAgentNotificationCallback(
      'child',
      (_display, _text, _meta, release) => {
        fallback = release!;
        return true;
      },
    );
    reg.setAgentNotificationCallback('parent', stale);
    settle({
      shellId: 's',
      ownerAgentId: 'child',
      ownerAncestorAgentIds: ['parent'],
    });
    reg.setAgentNotificationCallback('parent', parent);
    fallback();
    fallback();
    reg.setNotificationCallback(session);
    expect(stale).not.toHaveBeenCalled();
    expect(parent).toHaveBeenCalledOnce();
    expect(session).not.toHaveBeenCalled();
  });

  it('does not hand an old claim into a new session after reset', () => {
    let fallback!: () => void;
    const session = vi.fn();
    reg.setAgentNotificationCallback('child', (_d, _t, _m, release) => {
      fallback = release!;
      return true;
    });
    settle({ shellId: 's', ownerAgentId: 'child' });
    reg.reset();
    reg.setNotificationCallback(session);
    fallback();
    expect(session).not.toHaveBeenCalled();
  });

  it('delivers to an in-process parent without requiring a background task row', () => {
    const tasks = new BackgroundTaskRegistry();
    tasks.register({
      agentId: 'child',
      description: 'nested',
      isBackgrounded: false,
      status: 'running',
      parentAgentId: 'arena',
      abortController: new AbortController(),
      startTime: 1000,
      outputFile: join(tempDir, 'nested.jsonl'),
    });
    const ownerAncestorAgentIds = tasks.getAncestorAgentIds('child');
    tasks.unregisterForeground('child');
    const arena = vi.fn(() => true);
    const session = vi.fn();
    reg.setAgentNotificationCallback('arena', arena);
    reg.setNotificationCallback(session);
    settle({ shellId: 's', ownerAgentId: 'child', ownerAncestorAgentIds });
    expect(arena).toHaveBeenCalledOnce();
    expect(session).not.toHaveBeenCalled();
  });

  it('falls back to the nearest ancestor that accepts', () => {
    const session = vi.fn();
    const owner = vi.fn().mockReturnValue(false);
    const parent = vi.fn().mockReturnValue(true);
    const grandparent = vi.fn().mockReturnValue(true);
    reg.setNotificationCallback(session);
    reg.setAgentNotificationCallback('agent-b', owner);
    reg.setAgentNotificationCallback('agent-a', parent);
    reg.setAgentNotificationCallback('agent-root', grandparent);

    settle({
      shellId: 'a',
      ownerAgentId: 'agent-b',
      ownerAncestorAgentIds: ['agent-a', 'agent-root'],
    });

    expect(owner).toHaveBeenCalledTimes(1);
    expect(parent).toHaveBeenCalledTimes(1);
    expect(grandparent).not.toHaveBeenCalled();
    expect(session).not.toHaveBeenCalled();
  });

  it('skips agents that have no callback any more', () => {
    const session = vi.fn();
    const parent = vi.fn().mockReturnValue(true);
    reg.setNotificationCallback(session);
    reg.setAgentNotificationCallback('agent-a', parent);

    settle({
      shellId: 'a',
      ownerAgentId: 'agent-b',
      ownerAncestorAgentIds: ['agent-a'],
    });

    expect(parent).toHaveBeenCalledTimes(1);
    expect(session).not.toHaveBeenCalled();
  });

  it('falls back to the session when no agent in the chain accepts', () => {
    const session = vi.fn();
    const owner = vi.fn().mockReturnValue(false);
    const throwing = vi.fn(() => {
      throw new Error('boom');
    });
    reg.setNotificationCallback(session);
    reg.setAgentNotificationCallback('agent-b', owner);
    reg.setAgentNotificationCallback('agent-a', throwing);

    settle({
      shellId: 'a',
      ownerAgentId: 'agent-b',
      ownerAncestorAgentIds: ['agent-a'],
    });

    expect(owner).toHaveBeenCalledTimes(1);
    expect(throwing).toHaveBeenCalledTimes(1);
    expect(session).toHaveBeenCalledTimes(1);
    expect(session.mock.calls[0][1]).toContain('<task-id>a</task-id>');
    expect(reg.get('a')!.notified).toBe(true);
  });

  it('falls back to the session after the owner callback is removed', () => {
    const session = vi.fn();
    const owner = vi.fn().mockReturnValue(true);
    reg.setNotificationCallback(session);
    reg.setAgentNotificationCallback('agent-a', owner);
    reg.setAgentNotificationCallback('agent-a', undefined);

    settle({ shellId: 'a', ownerAgentId: 'agent-a' });

    expect(owner).not.toHaveBeenCalled();
    expect(session).toHaveBeenCalledTimes(1);
  });

  it('keeps an undelivered owned notification eligible for replay', () => {
    const owner = vi.fn().mockReturnValue(false);
    reg.setAgentNotificationCallback('agent-a', owner);

    settle({ shellId: 'a', ownerAgentId: 'agent-a' });

    expect(owner).toHaveBeenCalledTimes(1);
    expect(reg.get('a')!.notified).toBe(false);

    const session = vi.fn();
    reg.setNotificationCallback(session);
    expect(session).toHaveBeenCalledTimes(1);
    expect(reg.get('a')!.notified).toBe(true);
  });

  it('ignores agent callbacks for shells without an owner', () => {
    const session = vi.fn();
    const agent = vi.fn().mockReturnValue(true);
    reg.setNotificationCallback(session);
    reg.setAgentNotificationCallback('agent-a', agent);

    settle({ shellId: 'a' });

    expect(agent).not.toHaveBeenCalled();
    expect(session).toHaveBeenCalledTimes(1);
  });
});
