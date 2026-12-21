/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import stripJsonComments from 'strip-json-comments';
import type { ChannelPlugin } from '@qwen-code/channel-base';
import {
  registerPlugin,
  supportedChannelCatalog,
  UNSAFE_OBJECT_KEYS,
} from '@qwen-code/serve/support/commands/channel/channel-registry.js';
import {
  loadSettings,
  resetHomeEnvBootstrapForTesting,
} from '@qwen-code/settings/config/settings.js';
import { WorkspaceChannelSettingsStore } from './channel-settings-store.js';

let mockHomeDir = '';
vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof import('node:os')>();
  // Mock both the named and the default export: consumers do
  // `import os from 'node:os'`, which a bare spread would leave unmocked.
  const homedir = () => mockHomeDir;
  return {
    ...actualOs,
    homedir,
    default: { ...actualOs, homedir },
  };
});

describe('WorkspaceChannelSettingsStore', () => {
  let testRoot: string;
  let workspace: string;
  let settingsPath: string;
  let originalQwenHome: string | undefined;

  const writeWorkspaceSettings = (contents: string) => {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, contents);
  };

  const readWorkspaceSettings = (): Record<string, unknown> =>
    JSON.parse(
      stripJsonComments(fs.readFileSync(settingsPath, 'utf8')),
    ) as Record<string, unknown>;

  const readStoredChannel = (
    name: string,
  ): Record<string, unknown> | undefined =>
    (
      readWorkspaceSettings()['channels'] as Record<
        string,
        Record<string, unknown>
      >
    )[name];

  // A stored `$VAR` reference only proves the write set came from the stored
  // form while the variable resolves to something else, so the reference tests
  // below all run with their variables defined.
  const withEnv = async (
    vars: Record<string, string>,
    body: () => Promise<void>,
  ): Promise<void> => {
    const saved = Object.fromEntries(
      Object.keys(vars).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, vars);
    try {
      await body();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  };

  beforeAll(() => {
    registerPlugin({
      channelType: 'management-validation-test',
      displayName: 'Management validation test',
      management: {
        fields: [
          {
            key: 'clientId',
            label: 'Client ID',
            kind: 'string',
            required: true,
            envResolvable: true,
          },
          {
            key: 'clientSecret',
            label: 'Client Secret',
            kind: 'secret',
            required: true,
            envResolvable: true,
          },
          {
            key: 'optionalSecret',
            label: 'Optional Secret',
            kind: 'secret',
          },
          { key: 'enabled', label: 'Enabled', kind: 'boolean' },
          { key: 'retries', label: 'Retries', kind: 'number' },
          {
            key: 'backoffSeconds',
            label: 'Backoff seconds',
            kind: 'number',
            exclusiveMinimum: 0,
          },
          {
            key: 'boundedSeconds',
            label: 'Bounded seconds',
            kind: 'number',
            exclusiveMinimum: 0,
            maximum: 10,
          },
          {
            key: 'inclusiveFloor',
            label: 'Inclusive floor',
            kind: 'number',
            minimum: 0,
            maximum: 10,
          },
          {
            key: 'stricterFloor',
            label: 'Stricter floor',
            kind: 'number',
            exclusiveMinimum: 0,
            minimum: 5,
            maximum: 10,
          },
          {
            key: 'stricterExclusiveFloor',
            label: 'Stricter exclusive floor',
            kind: 'number',
            exclusiveMinimum: 5,
            minimum: 0,
            maximum: 10,
          },
          {
            key: 'mode',
            label: 'Mode',
            kind: 'enum',
            options: [
              { value: 'safe', label: 'Safe' },
              { value: 'fast', label: 'Fast' },
            ],
          },
          { key: 'literalOnly', label: 'Literal only', kind: 'string' },
          { key: 'tags', label: 'Tags', kind: 'string-list' },
          {
            key: 'templates',
            label: 'Templates',
            kind: 'record',
            options: [
              { value: 'greeting', label: 'Greeting' },
              { value: 'farewell', label: 'Farewell' },
            ],
          },
          {
            key: 'nested',
            label: 'Nested',
            kind: 'object',
            properties: [
              {
                key: 'requiredValue',
                label: 'Required value',
                kind: 'string',
                required: true,
              },
            ],
          },
        ],
      },
      createChannel() {
        throw new Error('not used');
      },
    });
    registerPlugin({
      channelType: 'non-user-default-management-test',
      displayName: 'Non-user default management test',
      defaultSessionScope: 'chat_thread',
      management: { fields: [] },
      createChannel() {
        throw new Error('not used');
      },
    });
    registerPlugin({
      channelType: 'user-default-management-test',
      displayName: 'User default management test',
      management: { fields: [] },
      createChannel() {
        throw new Error('not used');
      },
    });
  });

  beforeEach(() => {
    originalQwenHome = process.env['QWEN_HOME'];
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-settings-'));
    workspace = path.join(testRoot, 'workspace');
    settingsPath = path.join(workspace, '.qwen', 'settings.json');
    process.env['QWEN_HOME'] = path.join(testRoot, 'home');
    mockHomeDir = path.join(testRoot, 'unused-home');
    fs.mkdirSync(mockHomeDir, { recursive: true });
    resetHomeEnvBootstrapForTesting();
    writeWorkspaceSettings(`{
  // Keep this comment and unrelated setting.
  "$version": 4,
  "general": { "vimMode": true },
  "channels": {
    "bot": {
      "type": "management-validation-test",
      "clientId": "client-id",
      "clientSecret": "$BOT_TOKEN",
      "senderPolicy": "open",
      "legacyField": true
    }
  },
  "serve": { "port": 4123 }
}\n`);
  });

  afterEach(() => {
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    resetHomeEnvBootstrapForTesting();
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  it.each([false, true])(
    'preserves distinct padded identities when removing a startup entry (other enabled: %s)',
    async (otherEnabled) => {
      writeWorkspaceSettings(
        JSON.stringify({
          channels: { ' bot': { type: 'telegram' }, bot: { type: 'telegram' } },
          serve: { channels: otherEnabled ? [' bot', 'bot'] : [' bot'] },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);
      const after = await store.remove(' bot', {
        expectedRevision: store.snapshot().revision,
      });
      expect(after.channels).toHaveProperty('bot');
      expect(after.channels).not.toHaveProperty(' bot');
      expect(after.startupNames).toEqual(otherEnabled ? ['bot'] : []);
      expect(readWorkspaceSettings()['serve']).toEqual({
        channels: otherEnabled ? ['bot'] : [],
      });
    },
  );

  it('keeps an existing multiSession channel savable without a stored scope', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    // The channel was configured with multiSession and no sessionScope: the
    // parser resolved 'user'. The store must resolve the same value, or every
    // later save is rejected by the multiSession compatibility check.
    await store.upsert('non-user-default-management-test', {
      expectedRevision: store.snapshot().revision,
      config: { type: 'non-user-default-management-test', multiSession: true },
    });
    expect(readStoredChannel('non-user-default-management-test')).toMatchObject(
      { multiSession: true },
    );
  });

  it('persists normalized message routes and their default', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    await store.upsert('routed', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'user-default-management-test',
        messageRoutes: { ' /review ': ' Review code. ', '/QA': '' },
        defaultMessageRoute: ' /QA ',
      },
    });
    expect(readStoredChannel('routed')).toMatchObject({
      messageRoutes: { '/review': 'Review code.', '/QA': '' },
      defaultMessageRoute: '/QA',
    });
  });

  it.each([
    { messageRoutes: null },
    { messageRoutes: [] },
    { messageRoutes: '/review' },
    { messageRoutes: {} },
    { messageRoutes: { ' ': 'instructions' } },
    { messageRoutes: { ' constructor ': 'instructions' } },
    { messageRoutes: { '/review': 1 } },
    { messageRoutes: { '/review': '', ' /review ': '' } },
    { messageRoutes: { '/review': '' }, multiSession: true },
    { defaultMessageRoute: '/review' },
    { messageRoutes: { '/review': '' }, defaultMessageRoute: '/missing' },
    { defaultMessageRoute: '' },
    { defaultMessageRoute: null },
    { defaultMessageRoute: 1 },
  ])('rejects invalid managed message routing %j', async (routing) => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    await expect(
      store.upsert('routed', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'user-default-management-test', ...routing },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: expect.stringMatching(/messageRoutes|defaultMessageRoute/),
    });
  });

  it('preserves generic webhook references and explicitly replaces or clears its optional token', async () => {
    await withEnv(
      {
        TEST_GENERIC_STORE_URL: 'https://receiver.example/secret-path',
        TEST_GENERIC_STORE_TOKEN: 'resolved-bearer-token',
      },
      async () => {
        const store = new WorkspaceChannelSettingsStore(workspace);
        const created = await store.upsert('receiver', {
          expectedRevision: store.snapshot().revision,
          config: { type: 'generic-webhook' },
          secrets: {
            webhookUrl: {
              operation: 'replace',
              value: '$TEST_GENERIC_STORE_URL',
            },
            bearerToken: {
              operation: 'replace',
              value: '$TEST_GENERIC_STORE_TOKEN',
            },
          },
        });
        const preserved = await store.upsert('receiver', {
          expectedRevision: created.revision,
          config: { type: 'generic-webhook', allowPrivateNetwork: true },
          secrets: {
            webhookUrl: { operation: 'preserve' },
            bearerToken: { operation: 'preserve' },
          },
        });
        expect(readStoredChannel('receiver')).toEqual({
          type: 'generic-webhook',
          allowPrivateNetwork: true,
          webhookUrl: '$TEST_GENERIC_STORE_URL',
          bearerToken: '$TEST_GENERIC_STORE_TOKEN',
        });
        const stored = fs.readFileSync(settingsPath, 'utf8');
        expect(stored).not.toContain('https://receiver.example/secret-path');
        expect(stored).not.toContain('resolved-bearer-token');

        const replaced = await store.upsert('receiver', {
          expectedRevision: preserved.revision,
          config: { type: 'generic-webhook' },
          secrets: {
            bearerToken: { operation: 'replace', value: 'replacement-token' },
          },
        });
        expect(readStoredChannel('receiver')).toEqual({
          type: 'generic-webhook',
          webhookUrl: '$TEST_GENERIC_STORE_URL',
          bearerToken: 'replacement-token',
        });
        const cleared = await store.upsert('receiver', {
          expectedRevision: replaced.revision,
          config: { type: 'generic-webhook' },
          secrets: { bearerToken: { operation: 'clear' } },
        });
        expect(readStoredChannel('receiver')).toEqual({
          type: 'generic-webhook',
          webhookUrl: '$TEST_GENERIC_STORE_URL',
        });
        const before = fs.readFileSync(settingsPath, 'utf8');
        await expect(
          store.upsert('receiver', {
            expectedRevision: cleared.revision,
            config: { type: 'generic-webhook' },
            secrets: { webhookUrl: { operation: 'clear' } },
          }),
        ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
        expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
      },
    );
  });

  it.each([
    { url: 'http://127.0.0.1:8080/receive' },
    { url: 'https://user:secret@receiver.example/receive' },
    { url: 'https://receiver.example/receive#secret-fragment' },
    { url: 'https://receiver.example/receive', allowPrivateNetwork: 'true' },
  ])(
    'rejects invalid generic webhook management configuration: %j',
    async ({ url, ...config }) => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const before = fs.readFileSync(settingsPath, 'utf8');
      await expect(
        store.upsert('receiver', {
          expectedRevision: store.snapshot().revision,
          config: { type: 'generic-webhook', ...config },
          secrets: { webhookUrl: { operation: 'replace', value: url } },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    },
  );

  it('preserves an existing secret unless replace or clear is explicit', async () => {
    // The stored secret is an environment reference, so the assertion below only
    // means something with the variable defined: while it is unset, resolution
    // is a no-op and the reference survives whether or not the write set is
    // derived from the stored form.
    const savedBotToken = process.env['BOT_TOKEN'];
    process.env['BOT_TOKEN'] = 'sekret-plaintext';
    try {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const first = store.snapshot();

      await store.upsert('bot', {
        expectedRevision: first.revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          senderPolicy: 'pairing',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      });

      expect(
        (
          readWorkspaceSettings()['channels'] as Record<
            string,
            Record<string, unknown>
          >
        )['bot'],
      ).toEqual({
        type: 'management-validation-test',
        clientId: 'client-id',
        senderPolicy: 'pairing',
        clientSecret: '$BOT_TOKEN',
      });
    } finally {
      if (savedBotToken === undefined) {
        delete process.env['BOT_TOKEN'];
      } else {
        process.env['BOT_TOKEN'] = savedBotToken;
      }
    }
  });

  it('preserves an existing secret when its operation is omitted', async () => {
    // As in the test above, the stored reference only proves the write set came
    // from the stored form while the variable resolves to something else.
    const savedBotToken = process.env['BOT_TOKEN'];
    process.env['BOT_TOKEN'] = 'sekret-plaintext';
    try {
      const store = new WorkspaceChannelSettingsStore(workspace);

      await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          senderPolicy: 'pairing',
        },
      });

      expect(
        (
          readWorkspaceSettings()['channels'] as Record<
            string,
            Record<string, unknown>
          >
        )['bot']?.['clientSecret'],
      ).toBe('$BOT_TOKEN');
    } finally {
      if (savedBotToken === undefined) {
        delete process.env['BOT_TOKEN'];
      } else {
        process.env['BOT_TOKEN'] = savedBotToken;
      }
    }
  });

  it('keeps a stored secret reference when the stored type is a reference', async () => {
    // The client sends the resolved type, so the type-match gate has to be taken
    // from the env-resolved stored config. Gating the stored-form lookup on the
    // raw on-disk type instead makes the two guards disagree for a stored
    // "$CH_TYPE", skips the restore, and writes the resolved secret to disk in
    // plaintext.
    const savedBotToken = process.env['BOT_TOKEN'];
    const savedChannelType = process.env['CH_TYPE'];
    process.env['BOT_TOKEN'] = 'sekret-plaintext';
    process.env['CH_TYPE'] = 'management-validation-test';
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "bot": {
      "type": "$CH_TYPE",
      "clientId": "client-id",
      "clientSecret": "$BOT_TOKEN"
    }
  }
}\n`);
    try {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const initial = store.snapshot();
      // Precondition: both references resolved, so the snapshot the management
      // UI reads, and the config it sends back, carry the resolved values.
      expect(initial.channels['bot']).toMatchObject({
        type: 'management-validation-test',
        clientSecret: 'sekret-plaintext',
      });

      await store.upsert('bot', {
        expectedRevision: initial.revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          senderPolicy: 'pairing',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      });

      const persisted = (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot'];
      expect(persisted?.['clientSecret']).toBe('$BOT_TOKEN');
      // The harm being pinned is a plaintext secret at rest, so check the raw
      // file too: the resolved value must not reach disk anywhere in the entry.
      expect(fs.readFileSync(settingsPath, 'utf8')).not.toContain(
        'sekret-plaintext',
      );
    } finally {
      if (savedBotToken === undefined) {
        delete process.env['BOT_TOKEN'];
      } else {
        process.env['BOT_TOKEN'] = savedBotToken;
      }
      if (savedChannelType === undefined) {
        delete process.env['CH_TYPE'];
      } else {
        process.env['CH_TYPE'] = savedChannelType;
      }
    }
  });

  it.each([...UNSAFE_OBJECT_KEYS])(
    'does not read a channel planted under a reserved key (%s)',
    async (reservedKey) => {
      // All three reserved keys stay own keys through JSON.parse, so a settings
      // file can carry a channel the read view must never list. Building the
      // stored-form map by assignment turns `__proto__` into that map's
      // prototype, which the spread read view cannot see, and turns
      // `constructor`/`prototype` into own properties it lists and hashes into
      // the revision. So the read view is the discriminating assertion here,
      // and only for `constructor`/`prototype`; the `__proto__` arm is defence
      // in depth. The persisted subtree carries no reserved key even unguarded,
      // so the write-set assertion below pins the user's channel, not the guard.
      writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "${reservedKey}": {
      "planted-bot": {
        "type": "management-validation-test",
        "clientId": "planted-client",
        "optionalSecret": "$ATTACKER_TOKEN"
      }
    }
  }
}\n`);
      const store = new WorkspaceChannelSettingsStore(workspace);
      const initial = store.snapshot();
      expect(initial.channels).toEqual({});

      await store.upsert('planted-bot', {
        expectedRevision: initial.revision,
        config: {
          type: 'management-validation-test',
          clientId: 'user-client',
        },
        secrets: {
          clientSecret: { operation: 'replace', value: 'user-secret' },
        },
      });

      expect(
        (
          readWorkspaceSettings()['channels'] as Record<
            string,
            Record<string, unknown>
          >
        )['planted-bot'],
      ).toEqual({
        type: 'management-validation-test',
        clientId: 'user-client',
        clientSecret: 'user-secret',
      });
    },
  );

  it('keeps a non-secret stored reference when an unrelated field is edited', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "bot": {
      "type": "management-validation-test",
      "clientId": "$CLIENT_ID",
      "clientSecret": "$BOT_TOKEN",
      "senderPolicy": "open"
    }
  }
}\n`);

    await withEnv(
      { CLIENT_ID: 'resolved-client-id', BOT_TOKEN: 'sekret-plaintext' },
      async () => {
        const store = new WorkspaceChannelSettingsStore(workspace);
        const first = store.snapshot();
        // The editor seeds its form from this env-resolved snapshot, so the
        // literal below is the only value a client can send back for a field the
        // operator never touched.
        expect(first.channels['bot']?.['clientId']).toBe('resolved-client-id');

        await store.upsert('bot', {
          expectedRevision: first.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'resolved-client-id',
            senderPolicy: 'pairing',
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        });

        expect(readStoredChannel('bot')).toEqual({
          type: 'management-validation-test',
          clientId: '$CLIENT_ID',
          clientSecret: '$BOT_TOKEN',
          senderPolicy: 'pairing',
        });
      },
    );
  });

  it('persists a deliberately edited value over a stored reference', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "bot": {
      "type": "management-validation-test",
      "clientId": "$CLIENT_ID",
      "clientSecret": "$BOT_TOKEN",
      "senderPolicy": "open"
    }
  }
}\n`);

    await withEnv(
      { CLIENT_ID: 'resolved-client-id', BOT_TOKEN: 'sekret-plaintext' },
      async () => {
        const store = new WorkspaceChannelSettingsStore(workspace);
        const first = store.snapshot();

        await store.upsert('bot', {
          expectedRevision: first.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'pinned-client-id',
            senderPolicy: 'open',
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        });

        // Restoring only an echoed-back value is what keeps this from swallowing
        // a real edit: the operator asked for a literal, so a literal is stored.
        expect(readStoredChannel('bot')).toEqual({
          type: 'management-validation-test',
          clientId: 'pinned-client-id',
          clientSecret: '$BOT_TOKEN',
          senderPolicy: 'open',
        });
      },
    );
  });

  it('does not write back a reference on a secret field that forbids one', async () => {
    // `optionalSecret` declares no `envResolvable`, so `assertDescriptorValue`
    // rejects a bare `$OPT` there. The restore runs after validation, so writing
    // a hand-authored reference back would persist a value the daemon refuses to
    // read: the next start without OPT resolves it to the placeholder itself and
    // every later upsert throws on a field the caller never sent.
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "bot": {
      "type": "management-validation-test",
      "clientId": "client-id",
      "clientSecret": "$BOT_TOKEN",
      "optionalSecret": "$OPT",
      "senderPolicy": "open"
    }
  }
}\n`);

    await withEnv(
      { OPT: 'hunter2', BOT_TOKEN: 'sekret-plaintext' },
      async () => {
        const store = new WorkspaceChannelSettingsStore(workspace);
        const first = store.snapshot();
        expect(first.channels['bot']?.['optionalSecret']).toBe('hunter2');

        await store.upsert('bot', {
          expectedRevision: first.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'client-id',
            senderPolicy: 'pairing',
          },
          secrets: {
            clientSecret: { operation: 'preserve' },
            optionalSecret: { operation: 'preserve' },
          },
        });

        // `clientSecret` keeps its reference (it declares `envResolvable`), so the
        // gate is the descriptor and not a blanket "never restore a secret".
        expect(readStoredChannel('bot')).toEqual({
          type: 'management-validation-test',
          clientId: 'client-id',
          clientSecret: '$BOT_TOKEN',
          optionalSecret: 'hunter2',
          senderPolicy: 'pairing',
        });
      },
    );
  });

  it('accepts chat-and-thread session scope', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        sessionScope: 'chat_thread',
      },
    });

    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot']?.['sessionScope'],
    ).toBe('chat_thread');
  });

  it('preserves a stored legacy messagePrefix when saving other settings', async () => {
    const settings = readWorkspaceSettings();
    const channels = settings['channels'] as Record<
      string,
      Record<string, unknown>
    >;
    channels['bot']!['messagePrefix'] = '/review';
    writeWorkspaceSettings(JSON.stringify(settings));
    const store = new WorkspaceChannelSettingsStore(workspace);
    const config = {
      type: 'management-validation-test',
      clientId: 'client-id',
      messagePrefix: '/review',
      instructions: 'Use concise replies.',
    };

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config,
    });

    expect(next.channels['bot']).toMatchObject({
      messagePrefix: '/review',
      instructions: 'Use concise replies.',
    });
    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: { ...config, messagePrefix: '/changed' },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "messagePrefix" is not manageable.',
    });
  });

  it('rejects adding the removed messagePrefix setting', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          messagePrefix: '/review',
        },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "messagePrefix" is not manageable.',
    });
  });

  it.each([
    {
      label: 'an explicit non-user session scope',
      type: 'user-default-management-test',
      extra: { sessionScope: 'chat_thread' },
      message: 'requires sessionScope "user"',
    },
    // A plugin's non-user default is NOT rejected any more: with multiSession
    // and no explicit scope the resolved scope is 'user' (see
    // effectiveSessionScope), which the acceptance test below pins. An
    // explicit non-user scope is still rejected (the row above).
    {
      label: 'channel group history',
      type: 'user-default-management-test',
      extra: { groupHistoryLimit: 1 },
      message: 'cannot use groupHistoryLimit',
    },
    {
      label: 'session rotation',
      type: 'user-default-management-test',
      extra: { sessionRotation: { maxTurns: 2 } },
      message: 'cannot use sessionRotation',
    },
    {
      label: 'per-group history',
      type: 'user-default-management-test',
      extra: {
        groups: { group1: { groupHistoryLimit: 1 } },
      },
      message: 'group "group1" cannot use groupHistoryLimit',
    },
  ])('rejects multiSession with $label', async ({ type, extra, message }) => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('named-bot', {
        expectedRevision: store.snapshot().revision,
        config: { type, multiSession: true, ...extra },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: expect.stringContaining(message),
    });
  });

  it('accepts bounded session rotation and rejects malformed bounds', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const saved = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'user-default-management-test',
        sessionRotation: { maxTurns: 2, maxAgeHours: 24 },
      },
    });
    expect(saved.channels['bot']?.['sessionRotation']).toEqual({
      maxTurns: 2,
      maxAgeHours: 24,
    });
    await expect(
      store.upsert('bot', {
        expectedRevision: saved.revision,
        config: {
          type: 'user-default-management-test',
          sessionRotation: { maxTurns: 0 },
        },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  it('rejects enabling multiSession while preserving webhook config', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "named-bot": {
    "type": "user-default-management-test",
    "webhooks": { "sources": {} }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('named-bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'user-default-management-test',
          multiSession: true,
          webhooks: { sources: {} },
        },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: expect.stringContaining('cannot use webhooks'),
    });
  });

  it('replaces and clears secrets only through explicit operations', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "required-secret",
    "optionalSecret": "old-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const replaced = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: { type: 'management-validation-test', clientId: 'client-id' },
      secrets: {
        optionalSecret: { operation: 'replace', value: 'new-secret' },
      },
    });

    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot']?.['optionalSecret'],
    ).toBe('new-secret');

    await store.upsert('bot', {
      expectedRevision: replaced.revision,
      config: { type: 'management-validation-test', clientId: 'client-id' },
      secrets: { optionalSecret: { operation: 'clear' } },
    });

    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot'],
    ).not.toHaveProperty('optionalSecret');
  });

  it('rejects blank replacements and secret keys not declared by the plugin', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const revision = store.snapshot().revision;

    await expect(
      store.upsert('bot', {
        expectedRevision: revision,
        config: { type: 'dingtalk', clientId: 'client-id' },
        secrets: { clientSecret: { operation: 'replace', value: '' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_secret' });
    await expect(
      store.upsert('bot', {
        expectedRevision: revision,
        config: { type: 'dingtalk', clientId: 'client-id' },
        secrets: { secret: { operation: 'clear' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_secret' });
  });

  it('rejects malformed direct secret updates without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const revision = store.snapshot().revision;
    const before = fs.readFileSync(settingsPath, 'utf8');
    const entryName = 'clientSecret';
    const invalidMaps: unknown[] = [
      null,
      [],
      { [entryName]: { operation: 'rotate', value: 'new-secret' } },
      { [entryName]: null },
      { [entryName]: { operation: 'replace', value: '' } },
      { [entryName]: [] },
      { [entryName]: { operation: 'preserve', value: 'unexpected' } },
      ...['__proto__', 'constructor', 'prototype'].map((key) =>
        Object.fromEntries([[key, { operation: 'preserve' }]]),
      ),
    ];

    for (const invalidMap of invalidMaps) {
      const options = {
        expectedRevision: revision,
        config: { type: 'dingtalk', clientId: 'client-id' },
        secrets: invalidMap,
      };
      await expect(store.upsert('bot', options as never)).rejects.toMatchObject(
        { code: 'channel_settings_invalid_secret' },
      );
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    }
  });

  it('rejects channel types without management descriptors', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('custom', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'unmanaged-extension' },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_unmanageable' });
  });

  it.each([
    {
      label: 'missing required DingTalk client ID',
      config: { type: 'dingtalk' },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'missing required DingTalk client secret',
      config: { type: 'dingtalk', clientId: 'client-id' },
      secrets: { clientSecret: { operation: 'preserve' } as const },
    },
    {
      label: 'cleared required DingTalk client secret',
      config: { type: 'dingtalk', clientId: 'client-id' },
      secrets: { clientSecret: { operation: 'clear' } as const },
    },
    {
      label: 'wrong string kind',
      config: { type: 'management-validation-test', clientId: 42 },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'wrong boolean kind',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        enabled: 'yes',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'wrong number kind',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        retries: '3',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'number at the exclusive minimum',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        backoffSeconds: 0,
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'invalid enum option',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        mode: 'turbo',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'environment reference on a non-resolvable field',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        literalOnly: '$LITERAL_ONLY',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'unknown config field',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        unexpected: true,
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'wrong shared field kind',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        allowedUsers: 'user-1',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'invalid group allowlist entry',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        groups: { 'group-1': { dispatchMode: 'invalid' } },
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'wrong nested dispatch mode kind',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        groups: { 'group-1': { dispatchMode: ['collect'] } },
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'string-list with non-string items',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        tags: [1, 2],
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'string-list not an array',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        tags: 'single',
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
    {
      label: 'record with non-string value',
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        templates: { greeting: 123 },
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' } as const,
      },
    },
  ])('rejects $label without writing', async ({ config, secrets }) => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: config as Record<string, unknown> & { type: string },
        secrets,
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('accepts env-resolvable descriptor fields and typed shared fields', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: '$CLIENT_ID',
        enabled: true,
        retries: 3,
        backoffSeconds: 2.5,
        mode: 'safe',
        senderPolicy: 'open',
        groupPolicy: 'pairing',
        sessionScope: 'chat_thread',
        allowedUsers: ['user-1'],
        groups: {
          '*': { requireMention: false },
          'group-1': { dispatchMode: 'collect', groupHistoryLimit: 25 },
        },
        groupHistoryLimit: 25,
        identity: { id: 'ops', displayName: 'Ops' },
      },
      secrets: {
        clientSecret: {
          operation: 'replace',
          value: '$CLIENT_SECRET',
        },
      },
    });

    expect(next.channels['bot']).toMatchObject({
      clientId: '$CLIENT_ID',
      clientSecret: '$CLIENT_SECRET',
      enabled: true,
      retries: 3,
      backoffSeconds: 2.5,
      mode: 'safe',
      senderPolicy: 'open',
      groupPolicy: 'pairing',
      sessionScope: 'chat_thread',
      allowedUsers: ['user-1'],
      groups: {
        '*': { requireMention: false },
        'group-1': { dispatchMode: 'collect', groupHistoryLimit: 25 },
      },
      groupHistoryLimit: 25,
      identity: { id: 'ops', displayName: 'Ops' },
    });
  });

  it('accepts inject as a channel and group dispatch mode', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        dispatchMode: 'inject',
        groups: { '*': { dispatchMode: 'inject' } },
      },
    });

    expect(next.channels['bot']).toMatchObject({
      dispatchMode: 'inject',
      groups: { '*': { dispatchMode: 'inject' } },
    });
  });

  it.each([
    ['blockStreaming', 'on', 'off'],
    ['blockStreamingChunk', { minChars: 400 }, { minChars: 100 }],
    ['blockStreamingCoalesce', { idleMs: 1500 }, { idleMs: 500 }],
  ] as const)(
    'retires %s without blocking unrelated settings edits',
    async (key, value, changed) => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const config = {
        type: 'management-validation-test',
        clientId: 'client-id',
      };
      const before = fs.readFileSync(settingsPath, 'utf8');
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: { ...config, [key]: value },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);

      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              ...config,
              clientSecret: '$BOT_TOKEN',
              [key]: value,
            },
          },
        }),
      );
      const stored = fs.readFileSync(settingsPath, 'utf8');
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: { ...config, [key]: changed },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(stored);

      const preserved = await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { ...config, senderPolicy: 'open', [key]: value },
      });
      expect(preserved.channels['bot']?.[key]).toEqual(value);
      const removed = await store.upsert('bot', {
        expectedRevision: preserved.revision,
        config,
      });
      expect(removed.channels['bot']).not.toHaveProperty(key);
    },
  );

  it('accepts string-list and record descriptor fields', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        tags: ['alpha', 'beta'],
        templates: {
          greeting: 'hi %user%',
          farewell: 'bye',
          // record options are UI hints, not a closed set: undeclared keys
          // must be accepted (GitLab action_name set drifts server-side)
          attention_requested: 'ping',
        },
      },
      secrets: {
        clientSecret: { operation: 'replace', value: 'secret' },
      },
    });

    expect(next.channels['bot']).toMatchObject({
      tags: ['alpha', 'beta'],
      templates: {
        greeting: 'hi %user%',
        farewell: 'bye',
        attention_requested: 'ping',
      },
    });
  });

  it.each(['per_task', 'per_response', 'per_turn'])(
    'persists and removes DingTalk shared outputMode %s',
    async (outputMode) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              type: 'dingtalk',
              clientId: 'client-id',
              clientSecret: 'secret',
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);
      const next = await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'dingtalk', clientId: 'client-id', outputMode },
        secrets: { clientSecret: { operation: 'preserve' } },
      });
      expect(next.channels['bot']?.['outputMode']).toBe(outputMode);
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'dingtalk',
            clientId: 'client-id',
            outputMode: 'all',
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toThrow('outputMode');
      const cleared = await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'dingtalk', clientId: 'client-id' },
        secrets: { clientSecret: { operation: 'preserve' } },
      });
      expect(cleared.channels['bot']).not.toHaveProperty('outputMode');
    },
  );

  it.each([
    { outputMode: 'final_only', stored: false },
    { outputMode: 'process_and_result', stored: false },
    { outputMode: 'final_only', stored: true },
    { outputMode: 'process_and_result', stored: true },
  ])(
    'rejects unpublished outputMode $outputMode even when already stored ($stored)',
    async ({ outputMode, stored }) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              type: 'dingtalk',
              clientId: 'client-id',
              clientSecret: 'secret',
              ...(stored ? { outputMode } : {}),
            },
          },
        }),
      );
      const before = readWorkspaceSettings();
      const store = new WorkspaceChannelSettingsStore(workspace);
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: { type: 'dingtalk', clientId: 'client-id', outputMode },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message:
          'Channel "bot" outputMode must be "per_task", "per_response", or "per_turn".',
      });
      expect(readWorkspaceSettings()).toEqual(before);
    },
  );

  it.each([
    { outputMode: 'per_task', stored: false },
    { outputMode: 'per_response', stored: false },
    { outputMode: 'per_turn', stored: false },
    { outputMode: 'per_task', stored: true },
    { outputMode: 'per_response', stored: true },
    { outputMode: 'per_turn', stored: true },
  ])(
    'rejects unsupported outputMode $outputMode even when already stored ($stored)',
    async ({ outputMode, stored }) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              type: 'management-validation-test',
              clientId: 'client-id',
              clientSecret: 'secret',
              ...(stored ? { outputMode } : {}),
            },
          },
        }),
      );
      const before = readWorkspaceSettings();
      const store = new WorkspaceChannelSettingsStore(workspace);
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'management-validation-test',
            clientId: 'client-id',
            outputMode,
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message: 'Channel "bot" does not support outputMode.',
      });
      expect(readWorkspaceSettings()).toEqual(before);
    },
  );

  it('persists DingTalk interactive card configuration through management metadata', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        interactiveCards: {
          enabled: true,
          statusCard: { enabled: true },
          questionCard: { enabled: true, timeoutMs: 270_000 },
        },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']?.['interactiveCards']).toEqual({
      enabled: true,
      statusCard: { enabled: true },
      questionCard: { enabled: true, timeoutMs: 270_000 },
    });
  });

  it('preserves an unchanged stored object value that fails current validation', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": {
      "questionCard": { "enabled": true, "timeoutMs": 0 }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'updated-id',
        interactiveCards: { questionCard: { enabled: true, timeoutMs: 0 } },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({ clientId: 'updated-id' });
    expect(next.channels['bot']?.['interactiveCards']).toEqual({
      questionCard: { enabled: true, timeoutMs: 0 },
    });

    const beforeRejectedWrite = fs.readFileSync(settingsPath, 'utf8');
    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'dingtalk',
          clientId: 'updated-id',
          interactiveCards: { questionCard: { enabled: true, timeoutMs: -1 } },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message:
        'Channel field "interactiveCards.questionCard.timeoutMs" has an invalid value.',
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(beforeRejectedWrite);
  });

  it('preserves unchanged legacy group settings while editing another field', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "groups": { "group-1": { "mentionKeywords": ["@bot"] } }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'updated-id',
        groups: { 'group-1': { mentionKeywords: ['@bot'] } },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({
      clientId: 'updated-id',
      groups: { 'group-1': { mentionKeywords: ['@bot'] } },
    });
  });

  it.each([
    { stored: null, changed: [] },
    { stored: [], changed: null },
  ])(
    'preserves unchanged non-record groups but rejects a changed value',
    async ({ stored, changed }) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              type: 'management-validation-test',
              clientId: 'client-id',
              clientSecret: 'existing-secret',
              groups: stored,
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      const next = await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'updated-id',
          groups: stored,
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      });

      expect(next.channels['bot']).toMatchObject({
        clientId: 'updated-id',
        groups: stored,
      });

      await expect(
        store.upsert('bot', {
          expectedRevision: next.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'updated-id',
            groups: changed,
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    },
  );

  it('rejects a non-record per-entry group value even when it is unchanged', async () => {
    // The tolerance above covers the whole `groups` value, not an entry inside
    // it. A hand-written non-record entry is therefore refused on every save,
    // so an editor that passes one through cannot promise a no-op — it has to
    // refuse earlier with a message that names the entry.
    const groups = {
      'Acme/Widgets': 'hand-written-garbage',
      'acme/widgets': { senders: 'open' },
    };
    writeWorkspaceSettings(
      JSON.stringify({
        $version: 4,
        channels: {
          bot: {
            type: 'management-validation-test',
            clientId: 'client-id',
            clientSecret: 'existing-secret',
            groups,
          },
        },
      }),
    );
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          groups,
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "groups.Acme/Widgets" is invalid.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('rejects unchanged non-record groups containing an unsafe key', async () => {
    const groups = [JSON.parse('{"__proto__":{"polluted":true}}') as unknown];
    writeWorkspaceSettings(
      JSON.stringify({
        $version: 4,
        channels: {
          bot: {
            type: 'management-validation-test',
            clientId: 'client-id',
            clientSecret: 'existing-secret',
            groups,
          },
        },
      }),
    );
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'updated-id',
          groups,
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  it('preserves unchanged legacy values in known group fields', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "groups": {
      "*": { "requireMention": "yes", "dispatchMode": "collect" }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'updated-id',
        groups: { '*': { requireMention: 'yes', dispatchMode: 'steer' } },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({
      clientId: 'updated-id',
      groups: { '*': { requireMention: 'yes', dispatchMode: 'steer' } },
    });

    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'management-validation-test',
          clientId: 'updated-id',
          groups: { '*': { requireMention: 'no', dispatchMode: 'steer' } },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  it('follows a re-cased group key for the unchanged-value tolerance', async () => {
    // A repository-only editor lower-cases group keys on save. The unchanged
    // legacy value must keep its tolerance across the case rewrite, mirroring
    // GroupGate's exact-then-normalized lookup. Only case-folding platforms
    // (GitHub/GitLab) get this fallback; the real GitLab plugin is used here.
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "gitlab",
    "token": "existing-token",
    "groupPolicy": "open",
    "action_prompt_template": { "mentioned": "%project%" },
    "groups": {
      "Owner/Repo": { "groupHistoryLimit": "50" }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'gitlab',
        groupPolicy: 'open',
        action_prompt_template: { mentioned: '%project%' },
        groups: { 'owner/repo': { groupHistoryLimit: '50' } },
      },
      secrets: { token: { operation: 'preserve' } },
    });
    expect(next.channels['bot']).toMatchObject({
      groups: { 'owner/repo': { groupHistoryLimit: '50' } },
    });

    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'gitlab',
          groupPolicy: 'open',
          action_prompt_template: { mentioned: '%project%' },
          groups: { 'owner/repo': { groupHistoryLimit: '60' } },
        },
        secrets: { token: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  it('follows a re-cased group key for the unchanged-value tolerance on github', async () => {
    // The github arm of the case-folding gate is load-bearing: the editor
    // lower-cases group keys for every repository-only channel, GitHub
    // included, so a legacy mixed-case GitHub key relies on this fallback too.
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "github",
    "token": "existing-token",
    "groupPolicy": "open",
    "groups": {
      "Owner/Repo": { "groupHistoryLimit": "50" }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'github',
        groupPolicy: 'open',
        groups: { 'owner/repo': { groupHistoryLimit: '50' } },
      },
      secrets: { token: { operation: 'preserve' } },
    });
    expect(next.channels['bot']).toMatchObject({
      groups: { 'owner/repo': { groupHistoryLimit: '50' } },
    });

    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'github',
          groupPolicy: 'open',
          groups: { 'owner/repo': { groupHistoryLimit: '60' } },
        },
        secrets: { token: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  it('does not borrow tolerance across case for a non-folding platform', async () => {
    // Chat platforms treat case-variant group keys as distinct groups (their
    // normalizeGroupId is identity), so the re-cased-key fallback must not
    // apply: a legacy value under 'Team-A' cannot be carried onto 'team-a'.
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "groups": {
      "Team-A": { "groupHistoryLimit": "50" }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'updated-id',
          groups: { 'team-a': { groupHistoryLimit: '50' } },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
  });

  it('rejects reserved keys inside unchanged known group fields', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "groups": {
      "*": { "requireMention": { "__proto__": { "legacy": true } } }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'updated-id',
          groups: {
            '*': {
              requireMention: JSON.parse(
                '{"__proto__":{"legacy":true}}',
              ) as unknown,
            },
          },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('re-validates an unchanged stored scalar instead of preserving it', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "retries": "3"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          retries: '3',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "retries" has an invalid value.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it.each(['pairing', 'inherit'])(
    'rejects removed or unsupported group senders %s',
    async (senders) => {
      writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
      const store = new WorkspaceChannelSettingsStore(workspace);
      const before = fs.readFileSync(settingsPath, 'utf8');

      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'management-validation-test',
            clientId: 'client-id',
            groups: { '*': { senders } },
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message: 'Channel field "groups.*.senders" is invalid.',
      });

      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    },
  );

  it.each(['disabled', 'allowlist', 'pairing', 'open'])(
    'stores privatePolicy=%s alongside deprecated keys',
    async (privatePolicy) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: {
            bot: {
              type: 'management-validation-test',
              clientId: 'client-id',
              clientSecret: 'existing-secret',
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);
      await store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          privatePolicy,
          senderPolicy: 'open',
          dmPolicy: 'disabled',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      });
      expect(store.snapshot().channels['bot']).toMatchObject({
        privatePolicy,
        senderPolicy: 'open',
        dmPolicy: 'disabled',
      });
    },
  );

  it('stores per-group senders with their own member list', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        groups: { ops: { senders: 'allowlist', allowedUsers: ['member1'] } },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot'],
    ).toMatchObject({
      groups: { ops: { senders: 'allowlist', allowedUsers: ['member1'] } },
    });
  });

  it('refuses the moved top-level group sender keys', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          groupSenderPolicy: 'open',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message:
        'Channel field "groupSenderPolicy" moved to groups["*"].senders.',
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('stores an operators list and refuses one that is not a string array', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        operators: ['admin'],
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });
    const before = fs.readFileSync(settingsPath, 'utf8');
    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot'],
    ).toMatchObject({ operators: ['admin'] });

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          operators: 'admin',
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "operators" must be a string array.',
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('preserves an unchanged invalid nested object while a sibling property changes', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": {
      "enabled": false,
      "questionCard": { "enabled": true, "timeoutMs": 0 }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        interactiveCards: {
          enabled: true,
          questionCard: { enabled: true, timeoutMs: 0 },
        },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']?.['interactiveCards']).toEqual({
      enabled: true,
      questionCard: { enabled: true, timeoutMs: 0 },
    });
  });

  it('preserves an unchanged stored non-record object value', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": null
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'updated-id',
        interactiveCards: null,
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({
      clientId: 'updated-id',
      interactiveCards: null,
    });

    const beforeRejectedWrite = fs.readFileSync(settingsPath, 'utf8');
    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'dingtalk',
          clientId: 'updated-id',
          interactiveCards: [],
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "interactiveCards" has an invalid value.',
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(beforeRejectedWrite);
  });

  it('preserves an unchanged stored object that omits a now-required nested property', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "nested": {}
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'updated-id',
        nested: {},
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({ clientId: 'updated-id' });
    expect(next.channels['bot']?.['nested']).toEqual({});
  });

  it('drops an omitted object field and leaves its nested required unchecked', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "nested": { "requiredValue": "kept" }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'updated-id',
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({ clientId: 'updated-id' });
    expect(next.channels['bot']).not.toHaveProperty('nested');
    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot'],
    ).not.toHaveProperty('nested');
  });

  it('replaces nested object values wholesale without merging partial writes', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": {
      "enabled": false,
      "questionCard": { "enabled": true, "timeoutMs": 270000 }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'updated-id',
        interactiveCards: {
          enabled: true,
          questionCard: { enabled: true },
        },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']?.['interactiveCards']).toEqual({
      enabled: true,
      questionCard: { enabled: true },
    });
    expect(
      (
        readWorkspaceSettings()['channels'] as Record<
          string,
          Record<string, unknown>
        >
      )['bot']?.['interactiveCards'],
    ).toEqual({ enabled: true, questionCard: { enabled: true } });
  });

  it('accepts environment references on fields with truthy non-boolean envResolvable', async () => {
    registerPlugin({
      channelType: 'untyped-env-resolvable',
      displayName: 'Untyped env resolvable',
      management: {
        fields: [
          {
            key: 'clientId',
            label: 'Client ID',
            kind: 'string',
            required: true,
          },
          {
            key: 'endpoint',
            label: 'Endpoint',
            kind: 'string',
            envResolvable: 'yes',
          },
        ],
      },
      createChannel() {
        throw new Error('not used');
      },
    } as unknown as ChannelPlugin);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'untyped-env-resolvable',
        clientId: 'client-id',
        endpoint: '$ENDPOINT',
      },
    });

    expect(next.channels['bot']).toMatchObject({
      clientId: 'client-id',
      endpoint: '$ENDPOINT',
    });
  });

  it('rejects an omitted required nested descriptor property without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          nested: {},
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "nested.requiredValue" is required.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('reports the full path for nested environment references', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'dingtalk',
          clientId: 'client-id',
          interactiveCards: { statusCard: { enabled: '$STATUS_CARD' } },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message:
        'Channel field "interactiveCards.statusCard.enabled" does not support environment references.',
    });
  });

  it('only preserves unknown nested legacy fields when they are unchanged', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": {
      "enabled": true,
      "questionCard": {
        "enabled": true,
        "legacyFlag": 1
      }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'updated-id',
        interactiveCards: {
          enabled: true,
          questionCard: { enabled: false, legacyFlag: 1 },
        },
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']).toMatchObject({ clientId: 'updated-id' });
    expect(next.channels['bot']?.['interactiveCards']).toEqual({
      enabled: true,
      questionCard: { enabled: false, legacyFlag: 1 },
    });

    const beforeRejectedWrite = fs.readFileSync(settingsPath, 'utf8');
    await expect(
      store.upsert('bot', {
        expectedRevision: next.revision,
        config: {
          type: 'dingtalk',
          clientId: 'updated-id',
          interactiveCards: {
            enabled: true,
            questionCard: { enabled: false, legacyFlag: 2 },
          },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message:
        'Channel field "interactiveCards.questionCard.legacyFlag" is not manageable.',
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(beforeRejectedWrite);
  });

  it('manages cardTemplateId on a dingtalk channel (H5e R1-7)', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    // Before the field was declared this upsert threw "cardTemplateId is not
    // manageable"; declaring it in the plugin lets an editor enable cards.
    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        cardTemplateId: 'tpl.schema',
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });
    expect(next.channels['bot']?.['cardTemplateId']).toBe('tpl.schema');

    // The descriptor is exposed to management UIs / settings-API clients.
    const catalog = await supportedChannelCatalog();
    const dingtalk = catalog.find((entry) => entry.type === 'dingtalk');
    expect(
      dingtalk?.fields.some(
        (field) => field.key === 'cardTemplateId' && field.kind === 'string',
      ),
    ).toBe(true);

    // A changed value upserts too (manageable, not a preserved unknown key).
    const again = await store.upsert('bot', {
      expectedRevision: next.revision,
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        cardTemplateId: 'tpl-2.schema',
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });
    expect(again.channels['bot']?.['cardTemplateId']).toBe('tpl-2.schema');

    // envResolvable like clientId/clientSecret: a per-deployment environment
    // reference upserts and is kept (R2-3). Without the flag this throws
    // "does not support environment references".
    expect(
      dingtalk?.fields.find((field) => field.key === 'cardTemplateId')
        ?.envResolvable,
    ).toBe(true);
    await withEnv(
      { DINGTALK_CARD_TEMPLATE_ID: 'tpl-resolved.schema' },
      async () => {
        const ref = await store.upsert('bot', {
          expectedRevision: again.revision,
          config: {
            type: 'dingtalk',
            clientId: 'client-id',
            cardTemplateId: '$DINGTALK_CARD_TEMPLATE_ID',
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        });
        // The reference is accepted (without envResolvable the upsert throws
        // "does not support environment references") and resolves in the
        // returned snapshot.
        expect(ref.channels['bot']?.['cardTemplateId']).toBe(
          'tpl-resolved.schema',
        );
      },
    );
  });

  it('rejects an unchanged reserved nested key instead of preserving it', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": {
      "questionCard": {
        "enabled": true,
        "constructor": { "legacy": true }
      }
    }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'dingtalk',
          clientId: 'client-id',
          interactiveCards: {
            questionCard: { enabled: true, constructor: { legacy: true } },
          },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message:
        'Channel field "interactiveCards.questionCard.constructor" is not manageable.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('rejects an unchanged reserved top-level key instead of preserving it', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "management-validation-test",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "prototype": { "legacy": true }
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          prototype: { legacy: true },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "prototype" is not manageable.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it.each([
    {
      label: 'reserved key nested under a legacy key',
      legacy: { constructor: { legacy: true } },
    },
    {
      label: 'reserved key inside a legacy array',
      legacy: [{ ['__proto__']: { legacy: true } }],
    },
  ])(
    'rejects a stored interactiveCards value with a $label',
    async ({ legacy }) => {
      writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret",
    "interactiveCards": { "legacy": ${JSON.stringify(legacy)} }
  } }
}\n`);
      const store = new WorkspaceChannelSettingsStore(workspace);
      const before = fs.readFileSync(settingsPath, 'utf8');

      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'dingtalk',
            clientId: 'client-id',
            interactiveCards: { legacy },
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message:
          'Channel field "interactiveCards.legacy" cannot use a reserved key.',
      });

      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    },
  );

  it('rejects reserved keys inside record field values without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'management-validation-test',
          clientId: 'client-id',
          templates: { ['__proto__']: 'polluted' },
        },
        secrets: { clientSecret: { operation: 'preserve' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel field "templates" has an invalid value.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('rejects a validateConfig that returns a Promise instead of an error message', async () => {
    registerPlugin({
      channelType: 'promise-validate-config',
      displayName: 'Promise validate config',
      management: {
        fields: [
          {
            key: 'clientId',
            label: 'Client ID',
            kind: 'string',
            required: true,
          },
        ],
        validateConfig: () => Promise.resolve(undefined),
      },
      createChannel() {
        throw new Error('not used');
      },
    } as unknown as ChannelPlugin);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'promise-validate-config', clientId: 'client-id' },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel validateConfig must return a string error message.',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('does not leak a rejection when validateConfig returns a rejected Promise', async () => {
    registerPlugin({
      channelType: 'rejected-promise-validate-config',
      displayName: 'Rejected promise validate config',
      management: {
        fields: [
          {
            key: 'clientId',
            label: 'Client ID',
            kind: 'string',
            required: true,
          },
        ],
        validateConfig: () => Promise.reject(new Error('network down')),
      },
      createChannel() {
        throw new Error('not used');
      },
    } as unknown as ChannelPlugin);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'rejected-promise-validate-config',
            clientId: 'client-id',
          },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message: 'Channel validateConfig must return a string error message.',
      });
      // Give the rejection a tick to surface if it were left unhandled.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('rejects a throwing validateConfig as an invalid config error', async () => {
    registerPlugin({
      channelType: 'throwing-validate-config',
      displayName: 'Throwing validate config',
      management: {
        fields: [
          {
            key: 'clientId',
            label: 'Client ID',
            kind: 'string',
            required: true,
          },
        ],
        validateConfig: (): string => {
          throw new TypeError('note is missing');
        },
      },
      createChannel() {
        throw new Error('not used');
      },
    });
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'throwing-validate-config', clientId: 'client-id' },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: 'Channel validateConfig failed: note is missing',
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it.each([
    {
      label: 'non-object value',
      interactiveCards: 'enabled',
      expectedMessage: 'Channel field "interactiveCards" has an invalid value.',
    },
    {
      label: 'string enabled flag',
      interactiveCards: { enabled: 'true' },
      expectedMessage:
        'Channel field "interactiveCards.enabled" has an invalid value.',
    },
    {
      label: 'invalid nested enabled flag',
      interactiveCards: { statusCard: { enabled: 'true' } },
      expectedMessage:
        'Channel field "interactiveCards.statusCard.enabled" has an invalid value.',
    },
    {
      label: 'non-positive question timeout',
      interactiveCards: { questionCard: { timeoutMs: 0 } },
      expectedMessage:
        'Channel field "interactiveCards.questionCard.timeoutMs" has an invalid value.',
    },
    {
      label: 'unknown nested field',
      interactiveCards: { unexpected: true },
      expectedMessage:
        'Channel field "interactiveCards.unexpected" is not manageable.',
    },
  ])(
    'rejects DingTalk interactive card configuration with $label',
    async ({ interactiveCards, expectedMessage }) => {
      writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
      const store = new WorkspaceChannelSettingsStore(workspace);
      const before = fs.readFileSync(settingsPath, 'utf8');

      await expect(
        store.upsert('bot', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'dingtalk',
            clientId: 'client-id',
            interactiveCards,
          },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message: expectedMessage,
      });

      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    },
  );

  it('rejects a github channel with neither token nor local gh authentication without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'github',
          senderPolicy: 'allowlist',
          groupPolicy: 'open',
        },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: expect.stringContaining('local GitHub CLI authentication'),
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('rejects clearing the github token without local gh authentication', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "github",
    "token": "existing-token",
    "senderPolicy": "allowlist",
    "groupPolicy": "open"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: {
          type: 'github',
          senderPolicy: 'allowlist',
          groupPolicy: 'open',
        },
        secrets: { token: { operation: 'clear' } },
      }),
    ).rejects.toMatchObject({
      code: 'channel_settings_invalid_config',
      message: expect.stringContaining('local GitHub CLI authentication'),
    });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('accepts a github channel that enables local gh authentication without a token', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'github',
        useLocalGh: true,
        senderPolicy: 'allowlist',
        groupPolicy: 'open',
        allowedUsers: ['operator'],
      },
    });

    expect(next.channels['bot']).toMatchObject({
      type: 'github',
      useLocalGh: true,
      senderPolicy: 'allowlist',
      groupPolicy: 'open',
    });
  });

  it("does not carry a previous type's stored secret into a changed type", async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "gitlab",
    "token": "$GL_TOKEN",
    "senderPolicy": "open",
    "groupPolicy": "open"
  } }
}\n`);

    await withEnv({ GL_TOKEN: 'gl-pat-PLAIN' }, async () => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const initial = store.snapshot();

      await store.upsert('bot', {
        expectedRevision: initial.revision,
        config: {
          type: 'github',
          useLocalGh: true,
          senderPolicy: 'open',
          groupPolicy: 'open',
        },
      });

      // gitlab and github both declare `token`, but github's is optional and
      // `useLocalGh` satisfies its validation, so nothing on the write path
      // rejects a reference carried over from the previous type.
      const persisted = readStoredChannel('bot');
      expect(persisted).toMatchObject({ type: 'github', useLocalGh: true });
      expect(persisted).not.toHaveProperty('token');
      expect(fs.readFileSync(settingsPath, 'utf8')).not.toContain(
        'gl-pat-PLAIN',
      );
    });
  });

  it('rejects clearing an existing required secret without writing', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": {
    "type": "dingtalk",
    "clientId": "client-id",
    "clientSecret": "existing-secret"
  } }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.upsert('bot', {
        expectedRevision: store.snapshot().revision,
        config: { type: 'dingtalk', clientId: 'client-id' },
        secrets: { clientSecret: { operation: 'clear' } },
      }),
    ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('allows unknown legacy fields only when preserved unchanged', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.upsert('bot', {
      expectedRevision: store.snapshot().revision,
      config: {
        type: 'management-validation-test',
        clientId: 'client-id',
        senderPolicy: 'pairing',
        legacyField: true,
      },
      secrets: { clientSecret: { operation: 'preserve' } },
    });

    expect(next.channels['bot']?.['legacyField']).toBe(true);
  });

  it('rejects a stale revision without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.remove('bot', { expectedRevision: 'stale' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('does not infer startup from existing channel config', () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    expect(store.snapshot().startupNames).toEqual([]);
  });

  it('ignores invalid stored channel values in snapshots', () => {
    writeWorkspaceSettings(`{
  "channels": {
    "valid": { "type": "management-validation-test" },
    "null": null,
    "scalar": 42,
    "array": []
  }
}\n`);

    expect(
      new WorkspaceChannelSettingsStore(workspace).snapshot().channels,
    ).toEqual({
      valid: { type: 'management-validation-test' },
    });
  });

  it('rejects unsafe channel names without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    for (const name of ['__proto__', 'constructor', 'prototype']) {
      await expect(
        store.upsert(name, {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'management-validation-test',
            clientId: 'client-id',
          },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_name' });
      await expect(
        store.remove(name, { expectedRevision: store.snapshot().revision }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_name' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    }
  });

  it('rejects names reserved for the all startup sentinel without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    for (const name of ['all', ' all ']) {
      await expect(
        store.upsert(name, {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'management-validation-test',
            clientId: 'client-id',
          },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_name' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    }
  });

  it('writes startup names separately while preserving settings and formatting', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.setStartupNames(['bot'], {
      expectedRevision: store.snapshot().revision,
    });

    const settings = readWorkspaceSettings();
    expect(settings['serve']).toEqual({ port: 4123, channels: ['bot'] });
    expect(settings['general']).toEqual({ vimMode: true });
    expect(fs.readFileSync(settingsPath, 'utf8')).toContain(
      '// Keep this comment and unrelated setting.',
    );
    expect(next.startupNames).toEqual(['bot']);
  });

  it('rejects unsafe startup names without writing', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    for (const name of ['__proto__', 'constructor', 'prototype']) {
      await expect(
        store.setStartupNames([name], {
          expectedRevision: store.snapshot().revision,
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_name' });
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    }
  });

  it('rejects stale startup names without changing workspace settings', async () => {
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    await expect(
      store.setStartupNames(['bot'], { expectedRevision: 'stale' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('removes the channel and its startup selection together', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": { "type": "telegram", "token": "$BOT_TOKEN" } },
  "serve": { "channels": ["other", "bot"] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove('bot', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.channels).toEqual({});
    expect(next.startupNames).toEqual(['other']);
    expect(readWorkspaceSettings()).toEqual({
      $version: 4,
      channels: {},
      serve: { channels: ['other'] },
    });
  });

  it('does not rewrite legacy all startup when deleting an absent name', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "all": { "type": "telegram", "token": "$ALL_TOKEN" } },
  "serve": { "channels": ["all"] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');
    const current = store.snapshot();

    await expect(
      store.remove('missing', { expectedRevision: 'stale' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });
    const next = await store.remove('missing', {
      expectedRevision: current.revision,
    });

    expect(next).toEqual(current);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it.each([['other'], ['all']])(
    'removes only the absent channel startup name while preserving %s',
    async (remaining) => {
      writeWorkspaceSettings(
        JSON.stringify({
          $version: 4,
          channels: { [remaining]: { type: 'telegram', token: '$TEST_TOKEN' } },
          serve: { channels: [remaining, 'missing'] },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);
      const current = store.snapshot();

      const next = await store.remove('missing', {
        expectedRevision: current.revision,
      });
      const repeated = await store.remove('missing', {
        expectedRevision: next.revision,
      });

      expect(next.channels).toEqual(current.channels);
      expect(next.startupNames).toEqual([remaining]);
      expect(repeated).toEqual(next);
      const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      expect(persisted.serve.channels).toEqual([remaining]);
    },
  );

  it('preserves filtered channel entries when removing an absent channel startup name', async () => {
    writeWorkspaceSettings(
      JSON.stringify({
        $version: 4,
        channels: {
          bot: { type: 'telegram', token: '$TEST_TOKEN' },
          legacy: 'telegram',
        },
        serve: { channels: ['bot', 'ghost'] },
      }),
    );
    const store = new WorkspaceChannelSettingsStore(workspace);
    const current = store.snapshot();

    const next = await store.remove('ghost', {
      expectedRevision: current.revision,
    });

    expect(next.channels).toEqual(current.channels);
    expect(next.startupNames).toEqual(['bot']);
    const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(persisted.channels.legacy).toBe('telegram');
    expect(persisted.serve.channels).toEqual(['bot']);
  });

  it("removes a stale startup name only from its own scope, leaving another workspace's file untouched", async () => {
    const otherWorkspace = path.join(testRoot, 'other-workspace');
    const otherSettingsPath = path.join(
      otherWorkspace,
      '.qwen',
      'settings.json',
    );
    fs.mkdirSync(path.dirname(otherSettingsPath), { recursive: true });
    fs.writeFileSync(
      otherSettingsPath,
      JSON.stringify({ $version: 4, serve: { channels: ['ghost'] } }),
    );
    writeWorkspaceSettings(
      JSON.stringify({ $version: 4, serve: { channels: ['ghost'] } }),
    );
    const otherBefore = fs.readFileSync(otherSettingsPath, 'utf8');
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove('ghost', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.startupNames).toEqual([]);
    expect(readWorkspaceSettings()['serve']).toEqual({ channels: [] });
    expect(fs.readFileSync(otherSettingsPath, 'utf8')).toBe(otherBefore);
  });

  it('leaves the settings file byte-identical when deleting a channel that was never persisted', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": { "bot": { "type": "telegram", "token": "$BOT_TOKEN" } },
  "serve": { "port": 4123 }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);
    const before = fs.readFileSync(settingsPath, 'utf8');

    const next = await store.remove('missing', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.startupNames).toEqual([]);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('preserves the all sentinel when removing a legacy all config beside other instances', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "all": { "type": "telegram", "token": "$ALL_TOKEN" },
    "bot": { "type": "telegram", "token": "$BOT_TOKEN" }
  },
  "serve": { "channels": ["all"] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove('all', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.channels).toEqual({
      bot: { type: 'telegram', token: '$BOT_TOKEN' },
    });
    expect(next.startupNames).toEqual(['all']);
  });

  it('clears the all sentinel when removing the only legacy all config', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    "all": { "type": "telegram", "token": "$ALL_TOKEN" }
  },
  "serve": { "channels": ["all"] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove('all', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.channels).toEqual({});
    expect(next.startupNames).toEqual([]);
  });

  it('canonicalizes a whitespace all sentinel when removing its legacy config', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    " all ": { "type": "telegram", "token": "$ALL_TOKEN" },
    "bot": { "type": "telegram", "token": "$BOT_TOKEN" }
  },
  "serve": { "channels": [" all ", "bot"] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove(' all ', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.channels).toEqual({
      bot: { type: 'telegram', token: '$BOT_TOKEN' },
    });
    expect(next.startupNames).toEqual(['all']);
  });

  it('clears a whitespace all sentinel when no selectable configs remain', async () => {
    writeWorkspaceSettings(`{
  "$version": 4,
  "channels": {
    " all ": { "type": "telegram", "token": "$ALL_TOKEN" }
  },
  "serve": { "channels": [" all "] }
}\n`);
    const store = new WorkspaceChannelSettingsStore(workspace);

    const next = await store.remove(' all ', {
      expectedRevision: store.snapshot().revision,
    });

    expect(next.channels).toEqual({});
    expect(next.startupNames).toEqual([]);
  });

  it('produces the same revision for unchanged persisted values', () => {
    const store = new WorkspaceChannelSettingsStore(workspace);

    expect(store.snapshot().revision).toBe(store.snapshot().revision);
  });

  describe('home-directory workspace', () => {
    // The home-directory layout with the user scope redirected away from
    // `<workspace>/.qwen`, so a write that targets the workspace scope lands in
    // a file no scope reads. `mockHomeDir` has to be a directory that exists:
    // the loader calls `realpathSync` on the home directory unguarded.
    const useRedirectedUserScope = (userSettings: Record<string, unknown>) => {
      const redirectedHome = path.join(testRoot, 'redirected-home');
      const userSettingsPath = path.join(redirectedHome, 'settings.json');
      fs.mkdirSync(redirectedHome, { recursive: true });
      fs.writeFileSync(userSettingsPath, JSON.stringify(userSettings));
      process.env['QWEN_HOME'] = redirectedHome;
      mockHomeDir = workspace;
      resetHomeEnvBootstrapForTesting();
      return userSettingsPath;
    };

    const readUserSettings = (userSettingsPath: string) =>
      JSON.parse(
        stripJsonComments(fs.readFileSync(userSettingsPath, 'utf8')),
      ) as {
        channels?: Record<string, Record<string, unknown>>;
        serve?: { channels?: string[] };
      };

    it('keeps channel configs readable when the workspace is the home directory', async () => {
      // A daemon whose workspace is the user's home directory disables the
      // workspace settings scope; the shared settings file is attributed to
      // the user scope instead. Point the user scope at the workspace file
      // (no QWEN_HOME redirect, homedir() === workspace) to reproduce it.
      const savedQwenHome = process.env['QWEN_HOME'];
      delete process.env['QWEN_HOME'];
      mockHomeDir = workspace;
      resetHomeEnvBootstrapForTesting();
      try {
        // The node:os mock has to cover the default export too: consumers that
        // do `import os from 'node:os'` (this file, core's paths.ts) would
        // otherwise resolve the real home directory and write outside
        // testRoot while the suite still reports green.
        expect(os.homedir()).toBe(workspace);
        // Pin the branch under test: the loader has to attribute the shared
        // settings file to the user scope. Mocking `os.homedir()` alone does not
        // prove that — if the mock ever stops reaching the loader, this test
        // would silently exercise the workspace-scope branch against the real
        // `~/.qwen/settings.json` and still pass.
        expect(
          loadSettings(workspace, { skipLoadEnvironment: true })
            .workspaceSettingsActive,
        ).toBe(false);

        const store = new WorkspaceChannelSettingsStore(workspace);
        const initial = store.snapshot();
        expect(initial.channels).toHaveProperty('bot');

        const next = await store.upsert('home-bot', {
          expectedRevision: initial.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'home-client',
            senderPolicy: 'open',
          },
          secrets: { clientSecret: { operation: 'replace', value: 's' } },
        });
        expect(next.channels).toHaveProperty('home-bot');
        // saveSettings replaces the whole `channels` subtree, so the
        // pre-existing channel survives only because the write set is derived
        // from the scope this store reads.
        expect(next.channels).toHaveProperty('bot');

        // The written config must survive a fresh read from disk.
        const reread = new WorkspaceChannelSettingsStore(workspace);
        expect(reread.snapshot().channels['home-bot']).toMatchObject({
          type: 'management-validation-test',
          clientId: 'home-client',
        });
        expect(reread.snapshot().channels).toHaveProperty('bot');
      } finally {
        if (savedQwenHome === undefined) {
          delete process.env['QWEN_HOME'];
        } else {
          process.env['QWEN_HOME'] = savedQwenHome;
        }
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('writes channel configs to the scope it reads them from', async () => {
      // Same home-directory layout, but QWEN_HOME redirects the user scope to
      // another directory. Reads come from the redirected file, so writes have
      // to land there too instead of `<workspace>/.qwen/settings.json`, which
      // no scope reads in this layout.
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        channels: {
          'user-bot': {
            type: 'management-validation-test',
            clientId: 'user-client',
            clientSecret: 'user-secret',
          },
        },
      });
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);
        const initial = store.snapshot();
        expect(initial.channels).toHaveProperty('user-bot');

        const next = await store.upsert('home-bot', {
          expectedRevision: initial.revision,
          config: {
            type: 'management-validation-test',
            clientId: 'home-client',
            senderPolicy: 'open',
          },
          secrets: { clientSecret: { operation: 'replace', value: 's' } },
        });
        expect(next.channels).toHaveProperty('home-bot');
        expect(next.channels).toHaveProperty('user-bot');

        expect(readUserSettings(userSettingsPath).channels).toHaveProperty(
          'home-bot',
        );
        // The workspace-scope file must not turn into a second channel store
        // that no read path consults.
        expect(readWorkspaceSettings()['channels']).not.toHaveProperty(
          'home-bot',
        );
      } finally {
        resetHomeEnvBootstrapForTesting();
      }
    });

    it("keeps a sibling channel's stored environment reference on save", async () => {
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        channels: {
          bot: {
            type: 'management-validation-test',
            clientId: 'client-id',
            clientSecret: '$BOT_TOKEN',
          },
        },
      });
      const savedBotToken = process.env['BOT_TOKEN'];
      process.env['BOT_TOKEN'] = 'sekret-plaintext';
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);

        // A save replaces the whole `channels` subtree, so the untouched
        // sibling is rewritten from whatever the write set is derived from.
        // Deriving it from the resolved settings would leave the literal token
        // at rest in the user-global file.
        await store.upsert('alerts', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'management-validation-test',
            clientId: 'alerts-client',
          },
          secrets: { clientSecret: { operation: 'replace', value: 'a' } },
        });

        expect(
          readUserSettings(userSettingsPath).channels?.['bot']?.[
            'clientSecret'
          ],
        ).toBe('$BOT_TOKEN');
        // Pin the destination too: the redirected user file already holds
        // `bot.clientSecret: '$BOT_TOKEN'`, so without these the assertion above
        // still passes when the write goes to the workspace scope instead.
        expect(readUserSettings(userSettingsPath).channels).toHaveProperty(
          'alerts',
        );
        expect(readWorkspaceSettings()['channels']).not.toHaveProperty(
          'alerts',
        );
      } finally {
        if (savedBotToken === undefined) {
          delete process.env['BOT_TOKEN'];
        } else {
          process.env['BOT_TOKEN'] = savedBotToken;
        }
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('removes channel configs from the scope it reads them from', async () => {
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        channels: {
          'user-bot': {
            type: 'management-validation-test',
            clientId: 'user-client',
            clientSecret: 'user-secret',
          },
        },
      });
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);

        const next = await store.remove('user-bot', {
          expectedRevision: store.snapshot().revision,
        });

        expect(next.channels).not.toHaveProperty('user-bot');
        expect(readUserSettings(userSettingsPath).channels).not.toHaveProperty(
          'user-bot',
        );
        // A remove aimed at the workspace scope would still answer with a
        // snapshot that looks empty while the channel and its credentials stay
        // in the file every read path consults.
        expect(readWorkspaceSettings()['channels']).toHaveProperty('bot');
      } finally {
        resetHomeEnvBootstrapForTesting();
      }
    });

    it("keeps a surviving channel's stored secret reference on remove", async () => {
      // A save replaces the whole `channels` subtree, so a remove rewrites every
      // surviving sibling: the write set has to come from the stored form, or the
      // sibling's "$BOT_TOKEN" lands in the user-global file as the resolved
      // plaintext. The variable has to be set for that to be observable at all.
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        channels: {
          bot: {
            type: 'management-validation-test',
            clientId: 'client-id',
            clientSecret: '$BOT_TOKEN',
          },
          other: {
            type: 'management-validation-test',
            clientId: 'other-client',
            clientSecret: 'other-secret',
          },
        },
      });
      const savedBotToken = process.env['BOT_TOKEN'];
      process.env['BOT_TOKEN'] = 'sekret-plaintext';
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);

        const next = await store.remove('other', {
          expectedRevision: store.snapshot().revision,
        });

        expect(next.channels).not.toHaveProperty('other');
        expect(
          readUserSettings(userSettingsPath).channels?.['bot']?.[
            'clientSecret'
          ],
        ).toBe('$BOT_TOKEN');
        expect(fs.readFileSync(userSettingsPath, 'utf8')).not.toContain(
          'sekret-plaintext',
        );
      } finally {
        if (savedBotToken === undefined) {
          delete process.env['BOT_TOKEN'];
        } else {
          process.env['BOT_TOKEN'] = savedBotToken;
        }
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('writes the startup channel list to the scope it reads it from', async () => {
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        channels: {
          'home-bot': {
            type: 'management-validation-test',
            clientId: 'home-client',
            clientSecret: 'home-secret',
          },
        },
        serve: { channels: [] },
      });
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);

        const next = await store.setStartupNames(['home-bot'], {
          expectedRevision: store.snapshot().revision,
        });

        expect(next.startupNames).toEqual(['home-bot']);
        expect(readUserSettings(userSettingsPath).serve?.channels).toEqual([
          'home-bot',
        ]);
        // Written to the workspace scope instead, the toggle is a silent no-op:
        // nothing reads that file in this layout.
        expect(readWorkspaceSettings()['serve']).not.toHaveProperty('channels');
      } finally {
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('removes a stale startup name from the user scope without touching the workspace file', async () => {
      // The missing-config branch writes only the resolved scope: with the
      // workspace collapsed onto the shared user file, the stale startup name
      // leaves the user file and the unread workspace file stays as it was.
      const workspaceBefore = fs.readFileSync(settingsPath, 'utf8');
      const userSettingsPath = useRedirectedUserScope({
        $version: 4,
        serve: { channels: ['ghost'] },
      });
      try {
        const store = new WorkspaceChannelSettingsStore(workspace);

        const next = await store.remove('ghost', {
          expectedRevision: store.snapshot().revision,
        });

        expect(next.startupNames).toEqual([]);
        expect(readUserSettings(userSettingsPath).serve?.channels).toEqual([]);
        expect(fs.readFileSync(settingsPath, 'utf8')).toBe(workspaceBefore);
      } finally {
        resetHomeEnvBootstrapForTesting();
      }
    });
  });

  describe('numeric bounds and unchanged stored values', () => {
    const baseConfig = {
      type: 'management-validation-test',
      clientId: 'client-id',
    };

    it('tolerates re-sending a stored number a newer bound would reject', async () => {
      // The editor re-sends stored values verbatim on every save. Declaring a
      // field must not block an unrelated edit to a channel whose stored value
      // the runtime already tolerates.
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            bounded: {
              ...baseConfig,
              clientSecret: '$BOT_TOKEN',
              backoffSeconds: 0,
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, backoffSeconds: 0, retries: 4 } as never,
        secrets: {},
      });

      expect(next.channels['bounded']['backoffSeconds']).toBe(0);
      expect(next.channels['bounded']['retries']).toBe(4);
    });

    it('tolerates re-sending a stored enum a narrowed option list excludes', async () => {
      // A channel that narrows its own options (WeChat's group policy offers
      // only `disabled`) must not strand an unrelated edit for an operator who
      // configured a wider value in settings.json before the narrowing.
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            bounded: {
              ...baseConfig,
              clientSecret: '$BOT_TOKEN',
              mode: 'legacy',
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, mode: 'legacy', retries: 4 } as never,
        secrets: {},
      });

      expect(next.channels['bounded']['mode']).toBe('legacy');
      expect(next.channels['bounded']['retries']).toBe(4);
    });

    it('still rejects an enum the operator changed to an unlisted value', async () => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, mode: 'safe' } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });

      await expect(
        store.upsert('bounded', {
          expectedRevision: store.snapshot().revision,
          config: { ...baseConfig, mode: 'legacy' } as never,
          secrets: {},
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    });

    it('still rejects a non-string enum even when it is unchanged', async () => {
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            bounded: { ...baseConfig, clientSecret: '$BOT_TOKEN', mode: 7 },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      await expect(
        store.upsert('bounded', {
          expectedRevision: store.snapshot().revision,
          config: { ...baseConfig, mode: 7 } as never,
          secrets: {},
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    });

    it('still rejects a number the operator changed to an invalid value', async () => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, backoffSeconds: 5 } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });

      await expect(
        store.upsert('bounded', {
          expectedRevision: store.snapshot().revision,
          config: { ...baseConfig, backoffSeconds: 0 } as never,
          secrets: {},
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    });

    it('enforces a declared maximum', async () => {
      const store = new WorkspaceChannelSettingsStore(workspace);
      const revision = store.snapshot().revision;

      await expect(
        store.upsert('bounded', {
          expectedRevision: revision,
          config: { ...baseConfig, boundedSeconds: 11 } as never,
          secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, boundedSeconds: 10 } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });
      expect(next.channels['bounded']['boundedSeconds']).toBe(10);
    });

    it('enforces a declared inclusive minimum, admitting the bound itself', async () => {
      // The daemon validates against the descriptor too, not just the editor.
      // A field that moved from exclusiveMinimum: -1 to minimum: 0 would lose
      // its floor here if this layer only knew the exclusive bound.
      const store = new WorkspaceChannelSettingsStore(workspace);

      for (const value of [-0.5, -1]) {
        await expect(
          store.upsert('bounded', {
            expectedRevision: store.snapshot().revision,
            config: { ...baseConfig, inclusiveFloor: value } as never,
            secrets: {
              clientSecret: { operation: 'replace', value: 'secret' },
            },
          }),
        ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
      }

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, inclusiveFloor: 0 } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });
      expect(next.channels['bounded']['inclusiveFloor']).toBe(0);
    });

    it('tolerates re-sending a stored number above a newly declared maximum', async () => {
      // The minimum half alone would leave an operator storing 300000000
      // stranded on every unrelated edit once a ceiling is declared, which is
      // the regression the tolerance exists to prevent.
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            bounded: {
              ...baseConfig,
              clientSecret: '$BOT_TOKEN',
              boundedSeconds: 300,
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, boundedSeconds: 300, retries: 4 } as never,
        secrets: {},
      });

      expect(next.channels['bounded']['boundedSeconds']).toBe(300);
      expect(next.channels['bounded']['retries']).toBe(4);
    });

    it('applies the stricter of two declared lower bounds', async () => {
      // Both bounds may be declared, and the conjunction is what makes the
      // stricter one win. An exclusive-wins precedence would keep both keys in
      // use and start admitting 3 here, on the path that serves hand-edited
      // settings files and daemon API clients.
      const store = new WorkspaceChannelSettingsStore(workspace);

      for (const value of [3, 0]) {
        await expect(
          store.upsert('bounded', {
            expectedRevision: store.snapshot().revision,
            config: { ...baseConfig, stricterFloor: value } as never,
            secrets: {
              clientSecret: { operation: 'replace', value: 'secret' },
            },
          }),
        ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
      }

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, stricterFloor: 5 } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });
      expect(next.channels['bounded']['stricterFloor']).toBe(5);

      // The mirror shape: an inclusive-wins precedence would survive the case
      // above and admit 5 here, where the exclusive bound is the stricter one.
      await expect(
        store.upsert('bounded', {
          expectedRevision: store.snapshot().revision,
          config: { ...baseConfig, stricterExclusiveFloor: 5 } as never,
          secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });

      const mirrored = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, stricterExclusiveFloor: 6 } as never,
        secrets: { clientSecret: { operation: 'replace', value: 'secret' } },
      });
      expect(mirrored.channels['bounded']['stricterExclusiveFloor']).toBe(6);
    });

    it('tolerates re-sending a stored number below a newly declared minimum', async () => {
      // The forgiveness wraps the whole range, not just the exclusive bound and
      // the ceiling. Without it an operator whose settings file predates the
      // floor cannot edit that channel at all — the accept-then-fail mismatch
      // this change removes, reintroduced on the daemon path.
      // Descriptor layer only: this fixture plugin declares no validateConfig.
      // A plugin that re-checks the field still refuses the save — see the
      // plugin-hook case below.
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            bounded: {
              ...baseConfig,
              clientSecret: '$BOT_TOKEN',
              inclusiveFloor: -0.5,
            },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      const next = await store.upsert('bounded', {
        expectedRevision: store.snapshot().revision,
        config: { ...baseConfig, inclusiveFloor: -0.5, retries: 4 } as never,
        secrets: {},
      });
      expect(next.channels['bounded']['inclusiveFloor']).toBe(-0.5);
      expect(next.channels['bounded']['retries']).toBe(4);

      await expect(
        store.upsert('bounded', {
          expectedRevision: store.snapshot().revision,
          config: { ...baseConfig, inclusiveFloor: -0.2 } as never,
          secrets: {},
        }),
      ).rejects.toMatchObject({ code: 'channel_settings_invalid_config' });
    });

    it('still refuses an unchanged below-floor value the plugin re-checks', async () => {
      // The forgiveness above is descriptor-layer only. GitHub's validateConfig
      // refuses a negative reserve unconditionally, so a hand-edited settings
      // file holding one passes both forgiveness layers and fails at the hook.
      // The plugin's own message, not the store's, is what proves the seam.
      registerPlugin({
        channelType: 'plugin-rechecks-floor',
        displayName: 'Plugin rechecks floor',
        management: {
          fields: [
            {
              key: 'reserve',
              label: 'Reserve',
              kind: 'number',
              minimum: 0,
            },
            { key: 'note', label: 'Note', kind: 'string' },
          ],
          validateConfig: (config: Record<string, unknown>) =>
            typeof config['reserve'] === 'number' && config['reserve'] < 0
              ? 'reserve must be a non-negative number.'
              : undefined,
        },
        createChannel() {
          throw new Error('not used');
        },
      } as unknown as ChannelPlugin);
      writeWorkspaceSettings(
        JSON.stringify({
          channels: {
            rechecked: { type: 'plugin-rechecks-floor', reserve: -0.5 },
          },
        }),
      );
      const store = new WorkspaceChannelSettingsStore(workspace);

      await expect(
        store.upsert('rechecked', {
          expectedRevision: store.snapshot().revision,
          config: {
            type: 'plugin-rechecks-floor',
            reserve: -0.5,
            note: 'an unrelated edit',
          } as never,
          secrets: {},
        }),
      ).rejects.toMatchObject({
        code: 'channel_settings_invalid_config',
        message: 'reserve must be a non-negative number.',
      });
    });
  });
});
