/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import {
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY,
  PERSIST_REASONING_SELECTION_META_KEY,
  REASONING_SELECTION_PERSISTED_KEY_META_KEY,
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY,
  SEED_REASONING_DEFAULT_META_KEY,
} from '@qwen-code/serve/support/acp-integration/model-configuration.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  parseOptionalPersistReasoningPreference,
  parseReasoningPersistenceMetaKey,
  publishPersistedReasoningEvent,
} from './session-reasoning.js';

function createMockResponse() {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  return {
    res: { status } as unknown as Response,
    status,
    json,
  };
}

function createRuntime(options?: {
  trusted?: boolean;
  sshWorkspace?: boolean;
  publishWorkspaceEvent?: ReturnType<typeof vi.fn>;
}) {
  const publishWorkspaceEvent = options?.publishWorkspaceEvent ?? vi.fn();
  const runtime = {
    trusted: options?.trusted ?? true,
    routeFileSystemFactory: {
      sshWorkspace: options?.sshWorkspace ? { host: 'remote' } : undefined,
    },
    bridge: { publishWorkspaceEvent },
  } as unknown as WorkspaceRuntime;
  return { runtime, publishWorkspaceEvent };
}

describe('session-reasoning route helpers', () => {
  it('accepts persistReasoningPreference only on trusted local workspaces and rejects non-booleans', () => {
    const bad = createMockResponse();
    expect(
      parseOptionalPersistReasoningPreference(
        { persistReasoningPreference: 'yes' },
        createRuntime().runtime,
        bad.res,
      ),
    ).toBeNull();
    expect(bad.status).toHaveBeenCalledWith(400);

    expect(
      parseOptionalPersistReasoningPreference(
        { persistReasoningPreference: true },
        createRuntime({ trusted: true, sshWorkspace: false }).runtime,
        createMockResponse().res,
      ),
    ).toBe(true);

    expect(
      parseOptionalPersistReasoningPreference(
        { persistReasoningPreference: true },
        createRuntime({ trusted: false }).runtime,
        createMockResponse().res,
      ),
    ).toBe(false);

    expect(
      parseOptionalPersistReasoningPreference(
        { persistReasoningPreference: true },
        createRuntime({ trusted: true, sshWorkspace: true }).runtime,
        createMockResponse().res,
      ),
    ).toBe(false);
  });

  it('maps each persistence flag to its ACP meta key, suppresses persistModelPreference on untrusted/SSH, and rejects invalid combinations', () => {
    const trustedLocal = createRuntime({ trusted: true, sshWorkspace: false });
    expect(
      parseReasoningPersistenceMetaKey(
        { persistModelPreference: true },
        trustedLocal.runtime,
        createMockResponse().res,
      ),
    ).toBe(PERSIST_MODEL_REASONING_PREFERENCE_META_KEY);
    expect(
      parseReasoningPersistenceMetaKey(
        { persistModelPreference: true },
        createRuntime({ trusted: false }).runtime,
        createMockResponse().res,
      ),
    ).toBeUndefined();
    expect(
      parseReasoningPersistenceMetaKey(
        { persistModelPreference: true },
        createRuntime({ trusted: true, sshWorkspace: true }).runtime,
        createMockResponse().res,
      ),
    ).toBeUndefined();
    for (const runtime of [
      createRuntime({ trusted: false }).runtime,
      createRuntime({ trusted: true, sshWorkspace: true }).runtime,
    ]) {
      expect(
        parseReasoningPersistenceMetaKey(
          { persistIfUnset: true },
          runtime,
          createMockResponse().res,
        ),
      ).toBeUndefined();
      expect(
        parseReasoningPersistenceMetaKey(
          { persist: true },
          runtime,
          createMockResponse().res,
        ),
      ).toBeUndefined();
    }
    expect(
      parseReasoningPersistenceMetaKey(
        { persistIfUnset: true },
        trustedLocal.runtime,
        createMockResponse().res,
      ),
    ).toBe(SEED_REASONING_DEFAULT_META_KEY);
    expect(
      parseReasoningPersistenceMetaKey(
        { persist: true },
        trustedLocal.runtime,
        createMockResponse().res,
      ),
    ).toBe(PERSIST_REASONING_SELECTION_META_KEY);
    expect(
      parseReasoningPersistenceMetaKey(
        {},
        trustedLocal.runtime,
        createMockResponse().res,
      ),
    ).toBeUndefined();

    for (const invalid of [
      { persistModelPreference: 'yes' },
      { persist: true, persistModelPreference: true },
      { persistIfUnset: true, persistModelPreference: true },
      { persist: false, persistModelPreference: true },
      { persistIfUnset: false, persistModelPreference: true },
    ]) {
      const mock = createMockResponse();
      expect(
        parseReasoningPersistenceMetaKey(
          invalid,
          trustedLocal.runtime,
          mock.res,
        ),
      ).toBeNull();
      expect(mock.status).toHaveBeenCalledWith(400);
    }
  });

  it('defaults missing scope to user and propagating the persisted settings key', () => {
    const missing = createRuntime({ trusted: true });
    publishPersistedReasoningEvent(missing.runtime, {}, undefined);
    expect(missing.publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'settings_changed',
      data: { key: 'model.preferences', value: undefined, scope: 'user' },
    });

    const legacy = createRuntime({ trusted: true });
    publishPersistedReasoningEvent(
      legacy.runtime,
      {
        [REASONING_SELECTION_PERSISTED_SCOPE_META_KEY]: 'workspace',
        [REASONING_SELECTION_PERSISTED_KEY_META_KEY]: 'model.reasoningEffort',
      },
      'client-2',
    );
    expect(legacy.publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'settings_changed',
      data: {
        key: 'model.reasoningEffort',
        value: undefined,
        scope: 'workspace',
      },
      originatorClientId: 'client-2',
    });
  });

  it('publishes settings_changed only for trusted local workspaces and tolerates broadcast failure', () => {
    const trusted = createRuntime({ trusted: true });
    publishPersistedReasoningEvent(
      trusted.runtime,
      { [REASONING_SELECTION_PERSISTED_SCOPE_META_KEY]: 'workspace' },
      'client-1',
    );
    expect(trusted.publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'settings_changed',
      data: { key: 'model.preferences', value: undefined, scope: 'workspace' },
      originatorClientId: 'client-1',
    });

    const untrusted = createRuntime({ trusted: false });
    publishPersistedReasoningEvent(untrusted.runtime, undefined, undefined);
    expect(untrusted.publishWorkspaceEvent).not.toHaveBeenCalled();

    const ssh = createRuntime({ trusted: true, sshWorkspace: true });
    publishPersistedReasoningEvent(ssh.runtime, undefined, undefined);
    expect(ssh.publishWorkspaceEvent).not.toHaveBeenCalled();

    const throwing = createRuntime({
      trusted: true,
      publishWorkspaceEvent: vi.fn(() => {
        throw new Error('bridge closed');
      }),
    });
    expect(() =>
      publishPersistedReasoningEvent(throwing.runtime, undefined, undefined),
    ).not.toThrow();
  });
});
