/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { DEFAULT_INBOX_AGENT_SETTINGS } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { createInboxRestrictedAdmission } from './restricted-admission.js';
import { RestrictedNotDeliveredError } from './restricted-delivery.js';
import {
  createInboxRestrictedRuntime,
  createRestrictedModelSettingsReader,
  resolveInboxRestrictedModel,
  resolveRestrictedCliBundle,
} from './restricted-runtime.js';
import { connectRestrictedThread } from './restricted-thread.js';
import {
  createRuntimeFixture,
  validAgentSettings,
  validUserSettings,
} from './restricted-runtime.test-helper.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('resolveInboxRestrictedModel', () => {
  it('resolves explicit OpenAI-compatible user settings for HTTPS, 127.0.0.1, custom protocol, default provider and env-backed configs', () => {
    expect(
      resolveInboxRestrictedModel(validUserSettings(), { INBOX_KEY: 'sk-1' }),
    ).toEqual({
      model: 'qwen-test',
      baseUrl: 'http://127.0.0.1:43210/v1',
      apiKey: 'sk-1',
      contextWindowSize: 32768,
    });

    expect(
      resolveInboxRestrictedModel(
        {
          security: { auth: { selectedType: AuthType.USE_OPENAI } },
          providerProtocol: { customOpenAi: 'openai' },
          modelProviders: {
            customOpenAi: [
              {
                id: 'custom-chat',
                baseUrl: 'https://api.example.com/v1',
                envKey: 'CUSTOM_KEY',
                generationConfig: { contextWindowSize: 65536 },
              },
            ],
          },
        },
        { CUSTOM_KEY: 'sk-custom' },
      ),
    ).toEqual({
      model: 'custom-chat',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-custom',
      contextWindowSize: 65536,
    });

    expect(
      resolveInboxRestrictedModel(
        {
          security: { auth: { selectedType: AuthType.USE_OPENAI } },
          model: { name: 'shared-id', baseUrl: 'https://b.example.com/v1' },
          modelProviders: {
            openai: [
              {
                id: 'shared-id',
                baseUrl: 'https://a.example.com/v1',
                envKey: 'KEY_A',
                generationConfig: { contextWindowSize: 16384 },
              },
              {
                id: 'shared-id',
                baseUrl: 'https://b.example.com/v1',
                envKey: 'KEY_B',
                generationConfig: { contextWindowSize: 131072 },
              },
            ],
          },
        },
        { KEY_A: 'sk-a', KEY_B: 'sk-b' },
      ),
    ).toEqual({
      model: 'shared-id',
      baseUrl: 'https://b.example.com/v1',
      apiKey: 'sk-b',
      contextWindowSize: 131072,
    });

    expect(
      resolveInboxRestrictedModel(
        {
          model: { generationConfig: { contextWindowSize: 65536 } },
        } as unknown as Settings,
        {
          OPENAI_API_KEY: 'sk-env',
          OPENAI_BASE_URL: 'https://env.example.com/v1',
          OPENAI_MODEL: 'env-model',
        },
      ),
    ).toEqual({
      model: 'env-model',
      baseUrl: 'https://env.example.com/v1',
      apiKey: 'sk-env',
      contextWindowSize: 65536,
    });
  });

  it('rejects missing/invalid contextWindowSize, non-OpenAI protocols, responses wireApi, bad URLs, credential fallback, ambiguity and non-chat models', () => {
    expect(
      resolveInboxRestrictedModel(
        {
          security: { auth: { selectedType: AuthType.USE_OPENAI } },
          model: { name: 'gpt-4o' },
        },
        {
          OPENAI_API_KEY: 'sk-1',
          OPENAI_BASE_URL: 'https://api.openai.com/v1',
        },
      ),
    ).toBeUndefined();

    expect(
      resolveInboxRestrictedModel(
        {
          security: { auth: { selectedType: AuthType.USE_OPENAI } },
          model: {
            name: 'qwen-test',
            generationConfig: { contextWindowSize: 32768 },
          },
          modelProviders: {
            openai: [
              {
                id: 'qwen-test',
                baseUrl: 'https://api.example.com/v1',
                envKey: 'INBOX_KEY',
              },
            ],
          },
        } as unknown as Settings,
        { INBOX_KEY: 'sk-1' },
      ),
    ).toBeUndefined();

    for (const badSize of [0, -1, 12.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        resolveInboxRestrictedModel(
          validUserSettings({
            modelProviders: {
              openai: [
                {
                  id: 'qwen-test',
                  baseUrl: 'https://api.example.com/v1',
                  envKey: 'INBOX_KEY',
                  generationConfig: { contextWindowSize: badSize },
                },
              ],
            },
          }),
          { INBOX_KEY: 'sk-1' },
        ),
      ).toBeUndefined();
    }

    expect(
      resolveInboxRestrictedModel(
        validUserSettings({
          security: { auth: { selectedType: AuthType.USE_ANTHROPIC } },
        }),
        { INBOX_KEY: 'sk-1' },
      ),
    ).toBeUndefined();
    expect(
      resolveInboxRestrictedModel(
        validUserSettings({
          security: {
            auth: {
              selectedType: AuthType.USE_OPENAI,
              enforcedType: AuthType.USE_GEMINI,
            },
          },
        }),
        { INBOX_KEY: 'sk-1' },
      ),
    ).toBeUndefined();
    expect(
      resolveInboxRestrictedModel(
        validUserSettings({
          modelProviders: {
            openai: [
              {
                id: 'qwen-test',
                baseUrl: 'https://api.example.com/v1',
                envKey: 'INBOX_KEY',
                wireApi: 'responses',
                generationConfig: { contextWindowSize: 32768 },
              },
            ],
          },
        }),
        { INBOX_KEY: 'sk-1' },
      ),
    ).toBeUndefined();
    expect(
      resolveInboxRestrictedModel(
        {
          model: { generationConfig: { contextWindowSize: 32768 } },
        } as unknown as Settings,
        {
          OPENAI_API_KEY: 'sk-1',
          OPENAI_BASE_URL: 'https://api.example.com/v1',
          OPENAI_MODEL: 'm1',
          OPENAI_WIRE_API: 'responses',
        },
      ),
    ).toBeUndefined();

    for (const badUrl of [
      'http://api.example.com/v1',
      'http://localhost:8080/v1',
      'http://[::1]:8080/v1',
      'https://user:pass@api.example.com/v1',
      'https://api.example.com/v1?foo=1',
      'https://api.example.com/v1#frag',
      'ftp://api.example.com/v1',
      'https://api.example.com/v1\n',
      '',
    ]) {
      expect(
        resolveInboxRestrictedModel(
          validUserSettings({
            modelProviders: {
              openai: [
                {
                  id: 'qwen-test',
                  baseUrl: badUrl,
                  envKey: 'INBOX_KEY',
                  generationConfig: { contextWindowSize: 32768 },
                },
              ],
            },
          }),
          { INBOX_KEY: 'sk-1' },
        ),
      ).toBeUndefined();
    }

    expect(
      resolveInboxRestrictedModel(
        validUserSettings({
          security: {
            auth: {
              selectedType: AuthType.USE_OPENAI,
              apiKey: 'sk-settings-fallback',
            },
          },
        }),
        { OPENAI_API_KEY: 'sk-wrong-provider' },
      ),
    ).toBeUndefined();
    expect(
      resolveInboxRestrictedModel(validUserSettings(), { INBOX_KEY: '   ' }),
    ).toBeUndefined();
    expect(
      resolveInboxRestrictedModel(validUserSettings(), {
        INBOX_KEY: 'sk-bad\nkey',
      }),
    ).toBeUndefined();

    const dupProviders = {
      openai: [
        {
          id: 'dup',
          baseUrl: 'https://a.example.com/v1',
          envKey: 'INBOX_KEY',
          generationConfig: { contextWindowSize: 32768 },
        },
        {
          id: 'dup',
          baseUrl: 'https://b.example.com/v1',
          envKey: 'INBOX_KEY',
          generationConfig: { contextWindowSize: 32768 },
        },
      ],
    };
    expect(
      resolveInboxRestrictedModel(
        validUserSettings({
          model: { name: 'dup' },
          modelProviders: dupProviders,
        }),
        { INBOX_KEY: 'sk-1' },
      ),
    ).toBeUndefined();
    expect(
      resolveInboxRestrictedModel(
        validUserSettings({
          model: { name: 'dup', baseUrl: 'https://c.example.com/v1' },
          modelProviders: dupProviders,
        }),
        { INBOX_KEY: 'sk-1' },
      ),
    ).toBeUndefined();
    expect(
      resolveInboxRestrictedModel(
        {
          security: { auth: { selectedType: AuthType.USE_OPENAI } },
          modelProviders: dupProviders,
        } as unknown as Settings,
        { INBOX_KEY: 'sk-1' },
      ),
    ).toBeUndefined();

    expect(
      resolveInboxRestrictedModel(
        validUserSettings({
          modelProviders: {
            openai: [
              {
                id: 'qwen-test',
                baseUrl: 'https://api.example.com/v1',
                envKey: 'INBOX_KEY',
                visionOnly: true,
                generationConfig: { contextWindowSize: 32768 },
              },
            ],
          },
        }),
        { INBOX_KEY: 'sk-1' },
      ),
    ).toBeUndefined();
    expect(
      resolveInboxRestrictedModel(
        validUserSettings({
          model: { name: 'whisper-1' },
          modelProviders: {
            openai: [
              {
                id: 'whisper-1',
                baseUrl: 'https://api.example.com/v1',
                envKey: 'INBOX_KEY',
                generationConfig: { contextWindowSize: 32768 },
              },
            ],
          },
        }),
        { INBOX_KEY: 'sk-1' },
      ),
    ).toBeUndefined();
    expect(
      resolveInboxRestrictedModel(
        { model: { name: 123 } } as unknown as Settings,
        { INBOX_KEY: 'sk-1' },
      ),
    ).toBeUndefined();
    expect(
      resolveInboxRestrictedModel(
        {
          ...validUserSettings(),
          modelProviders: {
            openai: [
              {
                id: 'qwen-test',
                baseUrl: 42,
                envKey: 'INBOX_KEY',
                generationConfig: { contextWindowSize: 32768 },
              },
            ],
          },
        } as unknown as Settings,
        { INBOX_KEY: 'sk-1' },
      ),
    ).toBeUndefined();
    for (const placeholder of [
      '$REVIEW_EXEC_KEY',
      '${REVIEW_EXEC_KEY}',
      'sk-${REVIEW_EXEC_KEY}',
      'Bearer $REVIEW_EXEC_KEY',
      '${REVIEW_EXEC-KEY}',
      '$1',
    ]) {
      const settings = validUserSettings({
        model: { name: 'qwen-test' },
        modelProviders: {
          openai: [
            {
              id: 'qwen-test',
              baseUrl: 'https://api.example.com/v1',
              generationConfig: { contextWindowSize: 32768 },
            },
          ],
        },
      });
      settings.security ??= {};
      settings.security.auth = {
        selectedType: AuthType.USE_OPENAI,
        apiKey: placeholder,
      };
      expect(resolveInboxRestrictedModel(settings, {})).toBeUndefined();
      settings.security.auth.apiKey = 'sk-setting-direct';
      expect(resolveInboxRestrictedModel(settings, {})).toEqual({
        model: 'qwen-test',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-setting-direct',
        contextWindowSize: 32768,
      });
    }
  });
});

describe('createRestrictedModelSettingsReader', () => {
  it('resolves placeholders from the frozen environment and ignores live process env, home .env and workspace settings', () => {
    const base = realpathSync(
      mkdtempSync(join(tmpdir(), 'restricted-settings-')),
    );
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const workspace = join(base, 'repo');
    mkdirSync(join(workspace, '.qwen'), { recursive: true });
    writeFileSync(
      join(base, 'settings.json'),
      JSON.stringify(
        validUserSettings({
          modelProviders: {
            openai: [
              {
                id: 'qwen-test',
                baseUrl: '$REVIEW_MODEL_URL',
                envKey: 'INBOX_KEY',
                generationConfig: { contextWindowSize: 32768 },
              },
            ],
          },
        }),
      ),
    );
    writeFileSync(
      join(base, '.env'),
      'REVIEW_MODEL_URL=http://127.0.0.1:55555/v1\n',
    );
    writeFileSync(
      join(workspace, '.qwen', 'settings.json'),
      JSON.stringify(
        validUserSettings({
          model: { name: 'workspace-model' },
          modelProviders: {
            openai: [
              {
                id: 'workspace-model',
                baseUrl: 'http://127.0.0.1:1/v1',
                envKey: 'INBOX_KEY',
                generationConfig: { contextWindowSize: 4096 },
              },
            ],
          },
        }),
      ),
    );
    vi.stubEnv('REVIEW_MODEL_URL', 'http://127.0.0.1:66666/v1');
    const frozenEnv = {
      QWEN_HOME: base,
      HOME: base,
      INBOX_KEY: 'sk-1',
      REVIEW_MODEL_URL: 'http://127.0.0.1:43210/v1',
    };
    const read = createRestrictedModelSettingsReader(workspace, frozenEnv);
    expect(resolveInboxRestrictedModel(read(), frozenEnv)).toEqual({
      model: 'qwen-test',
      baseUrl: 'http://127.0.0.1:43210/v1',
      apiKey: 'sk-1',
      contextWindowSize: 32768,
    });
  });

  it('rejects unresolved settings apiKey placeholders and accepts expanded ones', () => {
    const base = realpathSync(
      mkdtempSync(join(tmpdir(), 'restricted-placeholder-')),
    );
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const workspace = join(base, 'repo');
    mkdirSync(workspace, { recursive: true });
    const settings = validUserSettings({
      model: { name: 'qwen-test' },
      modelProviders: {
        openai: [
          {
            id: 'qwen-test',
            baseUrl: 'https://api.example.com/v1',
            generationConfig: { contextWindowSize: 32768 },
          },
        ],
      },
    });
    settings.security ??= {};
    settings.security.auth = {
      selectedType: AuthType.USE_OPENAI,
      apiKey: '$REVIEW_EXEC_KEY',
    };
    writeFileSync(join(base, 'settings.json'), JSON.stringify(settings));
    const env = { QWEN_HOME: base, HOME: base };
    expect(
      resolveInboxRestrictedModel(
        createRestrictedModelSettingsReader(workspace, env)(),
        env,
      ),
    ).toBeUndefined();
    const withKey = { ...env, REVIEW_EXEC_KEY: 'sk-exec' };
    expect(
      resolveInboxRestrictedModel(
        createRestrictedModelSettingsReader(workspace, withKey)(),
        withKey,
      ),
    ).toEqual({
      model: 'qwen-test',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-exec',
      contextWindowSize: 32768,
    });
  });
});

describe('supports capability gates', () => {
  it('opens create_session only when every hard condition passes and keeps dispatch_playbook/resume_session false', async () => {
    const f = await createRuntimeFixture();
    expect(f.admission.supports(f.workspaceId, 'create_session')).toBe(true);
    expect(
      f.admission.supports(f.workspaceId, 'create_session', randomUUID()),
    ).toBe(false);
    expect(
      f.admission.supports(f.workspaceId, 'dispatch_playbook', randomUUID()),
    ).toBe(false);
    expect(
      f.admission.supports(f.workspaceId, 'resume_session', randomUUID()),
    ).toBe(false);
  });

  it.each([
    'mode_off',
    'workspace_unauthorized',
    'untrusted',
    'internal_workspace',
    'ssh_workspace',
    'generation_closed',
    'managed_draining',
    'use_worktree_true',
    'execution_model_override',
    'missing_session_id_admission',
    'missing_reserve_private',
    'aot_mode',
    'bundle_in_workspace',
    'bundle_non_js',
    'state_dir_loose_mode',
    'missing_inherited_model',
    'closing',
  ] as const)(
    'denies create_session independently when %s fails',
    async (failure) => {
      const f = await createRuntimeFixture();
      expect(f.admission.supports(f.workspaceId, 'create_session')).toBe(true);

      let admission = f.admission;
      switch (failure) {
        case 'mode_off':
          f.setAgentSettings(
            validAgentSettings(f.workspaceId, { mode: 'off' }),
          );
          break;
        case 'workspace_unauthorized':
          f.setAgentSettings(
            validAgentSettings(f.workspaceId, { workspaceIds: [] }),
          );
          break;
        case 'untrusted':
          Object.assign(f.rt, { trusted: false });
          break;
        case 'internal_workspace':
          Object.assign(f.rt, { provenance: 'live-conversation' });
          break;
        case 'ssh_workspace':
          Object.assign(f.rt.routeFileSystemFactory, {
            sshWorkspace: { host: 'remote' },
          });
          break;
        case 'generation_closed':
          f.guard.close();
          break;
        case 'managed_draining':
          f.setManagedState('draining');
          break;
        case 'use_worktree_true':
          f.setAgentSettings(
            validAgentSettings(f.workspaceId, {
              session: {
                ...DEFAULT_INBOX_AGENT_SETTINGS.session,
                strategy: 'new_per_case',
                allowCreate: true,
                useWorktree: true,
              },
            }),
          );
          break;
        case 'execution_model_override':
          f.setAgentSettings(
            validAgentSettings(f.workspaceId, {
              executionModelServiceId: 'openai:other',
            }),
          );
          break;
        case 'missing_session_id_admission': {
          const rtNoIds = createInboxRestrictedRuntime({
            registry: f.registry,
            stateDir: f.stateDir,
            readAgentSettings: f.getAgentSettings,
            readUserSettings: () => validUserSettings(),
            readEnv: () => ({ INBOX_KEY: 'sk-user-only' }),
            isClosing: () => false,
            findCliEntryPath: () => f.bundle,
            isAotMode: () => false,
          });
          admission = createInboxRestrictedAdmission({
            registry: f.registry,
            stateDir: f.stateDir,
            supportsCreate: rtNoIds.canCreate,
            createThread: rtNoIds.createThread,
          });
          break;
        }
        case 'missing_reserve_private':
          Object.assign(f.rt.bridge, { reservePrivateSession: undefined });
          break;
        case 'aot_mode':
          f.setAot(true);
          expect(
            resolveRestrictedCliBundle(
              () => f.bundle,
              () => true,
            ),
          ).toBeUndefined();
          break;
        case 'bundle_in_workspace': {
          const inside = join(f.ws, 'cli.js');
          writeFileSync(inside, '// untrusted\n');
          f.setCliPath(inside);
          break;
        }
        case 'bundle_non_js': {
          const tsEntry = join(f.base, 'cli.ts');
          writeFileSync(tsEntry, '// ts\n');
          f.setCliPath(tsEntry);
          break;
        }
        case 'state_dir_loose_mode':
          chmodSync(f.stateDir, 0o755);
          break;
        case 'missing_inherited_model':
          f.setEnv({});
          break;
        case 'closing':
          f.setClosing(true);
          break;
        default: {
          const exhaustive: never = failure;
          throw new Error(String(exhaustive));
        }
      }

      expect(admission.supports(f.workspaceId, 'create_session')).toBe(false);
      await expect(admission.admit(f.makeOp())).rejects.toThrow();
    },
  );
});

describe('concurrency, idle reclamation, authorization revocation, and internal seams', () => {
  it('enforces maxConcurrentThreads and restores capacity when a worker exits', async () => {
    const f = await createRuntimeFixture({ maxConcurrentThreads: 1 });
    const op1 = f.makeOp();
    const proof = await f.admission.admit(op1);
    expect(proof.sessionId).toBe(op1.sessionId);
    expect(f.runtime.activeCount()).toBe(1);
    expect(f.admission.supports(f.workspaceId, 'create_session')).toBe(false);
    await expect(f.admission.admit(f.makeOp())).rejects.toThrow();

    f.handles[0]!.finish();
    await vi.waitFor(() => expect(f.runtime.activeCount()).toBe(0));
    expect(f.admission.supports(f.workspaceId, 'create_session')).toBe(true);
  });

  it('keeps the last capacity slot usable for a reserved handshake and rejects the next request', async () => {
    const f = await createRuntimeFixture({ maxConcurrentThreads: 1 });
    const op = f.makeOp();
    const optionsSeen: Array<{ reserved?: boolean } | undefined> = [];
    op.assertCurrent = vi.fn((options?: { reserved?: boolean }) => {
      optionsSeen.push(options);
      expect(f.runtime.canCreate(f.workspaceId, options)).toBe(true);
      expect(
        f.admission.supports(
          f.workspaceId,
          'create_session',
          undefined,
          options,
        ),
      ).toBe(true);
    });
    await f.admission.admit(op);
    expect(op.assertCurrent).toHaveBeenCalledTimes(3);
    expect(optionsSeen).toEqual([
      undefined,
      { reserved: true },
      { reserved: true },
    ]);
    expect(f.runtime.activeCount()).toBe(1);
    expect(f.admission.supports(f.workspaceId, 'create_session')).toBe(false);
    await expect(f.admission.admit(f.makeOp())).rejects.toThrow();
  });

  it('removes an uncommitted claim when restricted creation rejects before spawn', async () => {
    const f = await createRuntimeFixture({
      connectImpl: async () => {
        throw new RestrictedNotDeliveredError(
          new Error('TotalSessionLimitExceeded'),
        );
      },
    });
    const op = f.makeOp();
    await expect(f.admission.admit(op)).rejects.toBeInstanceOf(
      RestrictedNotDeliveredError,
    );
    expect(f.runtime.activeCount()).toBe(0);
    expect(existsSync(join(f.stateDir, 'restricted-admission', op.key))).toBe(
      false,
    );
    expect(await f.admission.lookup(f.workspaceId, op.key)).toBeUndefined();
  });

  it('removes a claim when post-claim validation fails before spawning', async () => {
    const connectImpl = vi.fn();
    const f = await createRuntimeFixture({ connectImpl });
    const op = f.makeOp();
    op.assertCurrent = vi.fn(() => {
      throw new Error('PR evidence changed');
    });
    await expect(f.admission.admit(op)).rejects.toBeInstanceOf(
      RestrictedNotDeliveredError,
    );
    expect(connectImpl).not.toHaveBeenCalled();
    expect(f.runtime.activeCount()).toBe(0);
    expect(existsSync(join(f.stateDir, 'restricted-admission', op.key))).toBe(
      false,
    );
    expect(await f.admission.lookup(f.workspaceId, op.key)).toBeUndefined();
  });

  it('releases an uncommitted claim when authorization is revoked during a pre-spawn handshake', async () => {
    const f = await createRuntimeFixture({
      connectImpl: connectRestrictedThread,
    });
    let entered!: () => void;
    let release!: () => void;
    const reservationStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const reservationGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.ids.reserveCreate = async () => {
      entered();
      await reservationGate;
      return { release() {} };
    };
    const op = f.makeOp();
    const pending = f.admission.admit(op);
    await reservationStarted;
    f.setAgentSettings(validAgentSettings(f.workspaceId, { mode: 'off' }));
    const revoking = f.runtime.reconcileAuthorization();
    release();
    await revoking;
    await expect(pending).rejects.toBeInstanceOf(RestrictedNotDeliveredError);
    expect(f.runtime.activeCount()).toBe(0);
    expect(existsSync(join(f.stateDir, 'restricted-admission', op.key))).toBe(
      false,
    );
    expect(await f.admission.lookup(f.workspaceId, op.key)).toBeUndefined();
  });

  it('reclaims idle workers while preserving transcript and receipt, and spares busy workers', async () => {
    vi.useFakeTimers();
    const f = await createRuntimeFixture({ idleTimeoutMs: 1000 });
    const op = f.makeOp();
    const proof = await f.admission.admit(op);
    const handle = f.handles[0]!;
    expect(f.runtime.hasThread(op.sessionId)).toBe(true);
    expect(existsSync(handle.homeDir)).toBe(true);

    handle.busy = true;
    await vi.advanceTimersByTimeAsync(1500);
    expect(handle.close).not.toHaveBeenCalled();
    expect(f.runtime.hasThread(op.sessionId)).toBe(true);

    handle.busy = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(f.runtime.hasThread(op.sessionId)).toBe(false);
    expect(f.sessions.some((s) => s.sessionId === op.sessionId)).toBe(false);
    expect(await f.admission.lookup(f.workspaceId, op.key)).toEqual(proof);
    const transcript = runWithWorkspaceRuntimeStorage(f.rt, () =>
      createWorkspaceRuntimeSessionService(f.rt).getSessionTranscriptPath(
        op.sessionId,
      ),
    );
    expect(existsSync(transcript)).toBe(true);
  });

  it('retains a live worker across an explicit retry window past the default idle timeout', async () => {
    vi.useFakeTimers();
    const f = await createRuntimeFixture();
    const op = f.makeOp();
    await f.admission.admit(op);
    const handle = f.handles[0]!;
    expect(f.runtime.retainLiveSession(op.sessionId)).toBe(true);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(handle.close).not.toHaveBeenCalled();
    expect(f.runtime.hasThread(op.sessionId)).toBe(true);
    const key = randomUUID();
    await f.runtime.runReadOnlyTurn(
      {
        workspaceId: f.workspaceId,
        sessionId: op.sessionId,
        key,
        caseId: op.caseId,
        decisionId: op.decisionId,
        action: 'dispatch_playbook',
      },
      'diagnose read-only',
      () => {},
    );
    expect(f.turns.completedTurn(f.workspaceId, key)?.ceiling).toBe(
      'read-only-workspace',
    );
    await vi.advanceTimersByTimeAsync(300_000);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(f.runtime.hasThread(op.sessionId)).toBe(false);
  });

  it.each([
    'pause',
    'revoke_workspace',
    'enable_worktree',
    'set_execution_model',
    'untrust',
    'generation_closed',
    'model_changed',
    'invalid_model_config',
    'daemon_stop',
  ] as const)(
    'gracefully closes live private workers on %s',
    async (trigger) => {
      const f = await createRuntimeFixture();
      const op = f.makeOp();
      await f.admission.admit(op);
      expect(f.runtime.activeCount()).toBe(1);

      if (trigger === 'pause') {
        f.setAgentSettings(validAgentSettings(f.workspaceId, { mode: 'off' }));
        await f.runtime.reconcileAuthorization();
      } else if (trigger === 'revoke_workspace') {
        f.setAgentSettings(
          validAgentSettings(f.workspaceId, { workspaceIds: [] }),
        );
        await f.runtime.reconcileAuthorization();
      } else if (trigger === 'enable_worktree') {
        f.setAgentSettings(
          validAgentSettings(f.workspaceId, {
            session: {
              ...DEFAULT_INBOX_AGENT_SETTINGS.session,
              strategy: 'new_per_case',
              allowCreate: true,
              useWorktree: true,
            },
          }),
        );
        await f.runtime.reconcileAuthorization();
      } else if (trigger === 'set_execution_model') {
        f.setAgentSettings(
          validAgentSettings(f.workspaceId, {
            executionModelServiceId: 'openai:other',
          }),
        );
        await f.runtime.reconcileAuthorization();
      } else if (trigger === 'untrust') {
        Object.assign(f.rt, { trusted: false });
        await f.runtime.reconcileAuthorization();
      } else if (trigger === 'generation_closed') {
        f.guard.close();
        await f.runtime.reconcileAuthorization();
      } else if (trigger === 'model_changed') {
        f.setEnv({ INBOX_KEY: 'sk-rotated' });
        await f.runtime.reconcileAuthorization();
      } else if (trigger === 'invalid_model_config') {
        f.setUserSettings({
          ...validUserSettings(),
          model: { name: 123 } as unknown as Settings['model'],
        });
        await expect(
          f.runtime.reconcileAuthorization(),
        ).resolves.toBeUndefined();
      } else {
        await f.runtime.closeAll();
      }

      expect(f.handles[0]!.close).toHaveBeenCalledOnce();
      expect(f.runtime.activeCount()).toBe(0);
    },
  );

  it('aborts and cleans up an in-flight worker creation without leaking when closeAll runs mid-connect', async () => {
    let releaseConnect!: () => void;
    const connectStarted = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const closedHandle = vi.fn(async () => {});
    let capturedSignal: AbortSignal | undefined;
    const f = await createRuntimeFixture({
      connectImpl: async (_opts, _rt, _sid, _src, _restore, _guard, signal) => {
        capturedSignal = signal;
        releaseConnect();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) resolve();
          else
            signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          close: closedHandle,
          exited: Promise.resolve(),
          isBusy: () => false,
          isClosed: () => true,
          run: async () => {
            throw new Error('closed');
          },
        };
      },
    });
    const pending = f.admission.admit(f.makeOp());
    await connectStarted;
    expect(f.runtime.activeCount()).toBe(1);
    await f.runtime.closeAll();
    await expect(pending).rejects.toThrow();
    expect(capturedSignal?.aborted).toBe(true);
    expect(closedHandle).toHaveBeenCalledOnce();
    expect(f.runtime.activeCount()).toBe(0);
  });

  it('rejects reusing a live connection for a different source or a failed current check', async () => {
    const f = await createRuntimeFixture();
    const op = f.makeOp();
    const proof = await f.admission.admit(op);
    const original = f.handles[0]!.conn;
    await expect(
      f.runtime.restoreThread({
        runtime: f.rt,
        sessionId: op.sessionId,
        sourceId: randomUUID(),
        assertCurrent: () => {},
      }),
    ).rejects.toThrow();
    const stale = vi.fn(() => {
      throw new Error('stale request');
    });
    await expect(
      f.runtime.restoreThread({
        runtime: f.rt,
        sessionId: op.sessionId,
        sourceId: proof.id,
        assertCurrent: stale,
      }),
    ).rejects.toThrow('stale request');
    expect(stale).toHaveBeenCalledTimes(1);
    const current = vi.fn();
    await expect(
      f.runtime.restoreThread({
        runtime: f.rt,
        sessionId: op.sessionId,
        sourceId: proof.id,
        assertCurrent: current,
      }),
    ).resolves.toBe(original);
    expect(current).toHaveBeenCalledTimes(1);
    expect(f.handles).toHaveLength(1);
  });

  it('retains internal cold restore and tool-free turn capability without exposing resume_session or dispatch_playbook', async () => {
    const f = await createRuntimeFixture();
    const op = f.makeOp();
    const proof = await f.admission.admit(op);
    await f.runtime.closeThread(op.sessionId);
    expect(f.runtime.activeCount()).toBe(0);

    expect(
      f.admission.supports(f.workspaceId, 'resume_session', op.sessionId),
    ).toBe(false);
    expect(
      f.admission.supports(f.workspaceId, 'dispatch_playbook', op.sessionId),
    ).toBe(false);

    await f.runtime.restoreThread({
      runtime: f.rt,
      sessionId: op.sessionId,
      sourceId: proof.id,
      assertCurrent: () => {},
    });
    expect(f.handles.at(-1)?.restore).toBe(true);
    expect(f.runtime.hasThread(op.sessionId)).toBe(true);

    const turnKey = randomUUID();
    const row = await f.runtime.runToolFreeTurn(
      {
        workspaceId: f.workspaceId,
        sessionId: op.sessionId,
        key: turnKey,
        caseId: op.caseId,
        decisionId: op.decisionId,
        action: 'dispatch_playbook',
      },
      'analyze only',
      () => {},
    );
    expect(f.turns.completedTurn(f.workspaceId, turnKey)).toMatchObject({
      turnId: row.turnId,
      ceiling: 'deny-all-tools',
    });

    const roTurnKey = randomUUID();
    const roRow = await f.runtime.runReadOnlyTurn(
      {
        workspaceId: f.workspaceId,
        sessionId: op.sessionId,
        key: roTurnKey,
        caseId: op.caseId,
        decisionId: op.decisionId,
        action: 'dispatch_playbook',
      },
      'inspect workspace read-only',
      () => {},
    );
    expect(f.turns.completedTurn(f.workspaceId, roTurnKey)).toMatchObject({
      turnId: roRow.turnId,
      ceiling: 'read-only-workspace',
    });

    await expect(
      f.runtime.runToolFreeTurn(
        {
          workspaceId: f.workspaceId,
          sessionId: op.sessionId,
          key: randomUUID(),
          caseId: op.caseId,
          decisionId: op.decisionId,
          action: 'dispatch_playbook',
          ceiling: 'read-only-workspace',
        } as never,
        'smuggle',
        () => {},
      ),
    ).rejects.toThrow();
    await f.runtime.closeAll();
  });
});
