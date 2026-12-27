/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import {
  computeSessionModelPolicyChannel,
  policyOptions,
} from './session-model-policy.js';

describe('computeSessionModelPolicyChannel catalog parity', () => {
  let home: string;
  let workspace: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-policy-channel-home-'));
    workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-policy-channel-ws-'),
    );
    prevHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function writeUser(settings: Record<string, unknown>) {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ $version: 4, ...settings }, null, 2),
    );
  }

  function optionChannel(
    loaded: ReturnType<typeof loadSettings>,
    environment: Readonly<Record<string, string | undefined>>,
    labelPrefix: string,
  ): string {
    const matches = policyOptions(
      loaded,
      'serve.newSessionModel',
      environment,
    ).filter((option) => option.label.startsWith(labelPrefix));
    expect(matches).toHaveLength(1);
    return matches[0]!.value;
  }

  function load() {
    return loadSettings(workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
  }

  it('matches the live policyOptions catalog hash across base-URL resolution branches', () => {
    const cases: Array<{
      name: string;
      settings: Record<string, unknown>;
      environment: Record<string, string>;
      labelPrefix: string;
      entry: {
        authType: AuthType;
        id: string;
        baseUrl?: string;
        envKey?: string;
      };
    }> = [
      {
        name: 'explicit baseUrl and envKey',
        settings: {
          security: { auth: { selectedType: 'openai' } },
          modelProviders: {
            openai: [
              {
                id: 'oracle-explicit',
                name: 'Oracle Explicit',
                baseUrl: 'https://gateway.example.com/v1',
                envKey: 'ORACLE_KEY',
              },
            ],
          },
        },
        environment: {},
        labelPrefix: 'Oracle Explicit · openai · ',
        entry: {
          authType: AuthType.USE_OPENAI,
          id: 'oracle-explicit',
          baseUrl: 'https://gateway.example.com/v1',
          envKey: 'ORACLE_KEY',
        },
      },
      {
        name: 'OpenAI default baseUrl',
        settings: {
          security: { auth: { selectedType: 'openai' } },
          modelProviders: {
            openai: [{ id: 'oracle-default', name: 'Oracle Default' }],
          },
        },
        environment: {},
        labelPrefix: 'Oracle Default · openai · ',
        entry: { authType: AuthType.USE_OPENAI, id: 'oracle-default' },
      },
      {
        name: 'OPENAI_BASE_URL override',
        settings: {
          security: { auth: { selectedType: 'openai' } },
          modelProviders: {
            openai: [{ id: 'oracle-env', name: 'Oracle Env' }],
          },
        },
        environment: { OPENAI_BASE_URL: 'https://env.example.com/v1' },
        labelPrefix: 'Oracle Env · openai · ',
        entry: { authType: AuthType.USE_OPENAI, id: 'oracle-env' },
      },
      {
        name: 'security.auth.baseUrl override',
        settings: {
          security: {
            auth: {
              selectedType: 'openai',
              baseUrl: 'https://auth.example.com/v1',
            },
          },
          modelProviders: {
            openai: [{ id: 'oracle-auth', name: 'Oracle Auth' }],
          },
        },
        environment: {},
        labelPrefix: 'Oracle Auth · openai · ',
        entry: { authType: AuthType.USE_OPENAI, id: 'oracle-auth' },
      },
      {
        name: 'incompatible selectedType ignores security.auth.baseUrl',
        settings: {
          security: {
            auth: {
              selectedType: 'anthropic',
              baseUrl: 'https://auth.example.com/v1',
            },
          },
          modelProviders: {
            openai: [{ id: 'oracle-mismatch', name: 'Oracle Mismatch' }],
          },
        },
        environment: {},
        labelPrefix: 'Oracle Mismatch · openai · ',
        entry: {
          authType: AuthType.USE_OPENAI,
          id: 'oracle-mismatch',
        },
      },
      {
        name: 'explicit non-OpenAI provider baseUrl',
        settings: {
          security: { auth: { selectedType: 'anthropic' } },
          modelProviders: {
            anthropic: [
              {
                id: 'oracle-anthropic',
                name: 'Oracle Anthropic',
                baseUrl: 'https://anthropic.example.com/v1',
              },
            ],
          },
        },
        environment: {},
        labelPrefix: 'Oracle Anthropic · anthropic · ',
        entry: {
          authType: AuthType.USE_ANTHROPIC,
          id: 'oracle-anthropic',
          baseUrl: 'https://anthropic.example.com/v1',
        },
      },
      {
        name: 'qwen-oauth dynamic default baseUrl',
        settings: {
          security: { auth: { selectedType: 'qwen-oauth' } },
        },
        environment: {},
        labelPrefix: 'coder-model · qwen-oauth · ',
        entry: { authType: AuthType.QWEN_OAUTH, id: 'coder-model' },
      },
      {
        name: 'openai-responses without baseUrl reads the empty default arm',
        settings: {
          security: { auth: { selectedType: 'openai-responses' } },
          modelProviders: {
            'openai-responses': [{ id: 'oracle-resp', name: 'Oracle Resp' }],
          },
        },
        environment: {},
        labelPrefix: 'Oracle Resp · openai-responses · ',
        entry: { authType: AuthType.USE_OPENAI_RESPONSES, id: 'oracle-resp' },
      },
      {
        name: 'gemini without baseUrl reads the empty default arm',
        settings: {
          security: { auth: { selectedType: 'gemini' } },
          modelProviders: {
            gemini: [{ id: 'oracle-gemini', name: 'Oracle Gemini' }],
          },
        },
        environment: {},
        labelPrefix: 'Oracle Gemini · gemini · ',
        entry: { authType: AuthType.USE_GEMINI, id: 'oracle-gemini' },
      },
      {
        name: 'vertex-ai without baseUrl reads the empty default arm',
        settings: {
          security: { auth: { selectedType: 'vertex-ai' } },
          modelProviders: {
            'vertex-ai': [{ id: 'oracle-vertex', name: 'Oracle Vertex' }],
          },
        },
        environment: {},
        labelPrefix: 'Oracle Vertex · vertex-ai · ',
        entry: { authType: AuthType.USE_VERTEX_AI, id: 'oracle-vertex' },
      },
      {
        name: 'anthropic without baseUrl reads the empty default arm',
        settings: {
          security: { auth: { selectedType: 'anthropic' } },
          modelProviders: {
            anthropic: [{ id: 'oracle-anth-nourl', name: 'Oracle Anth NoUrl' }],
          },
        },
        environment: {},
        labelPrefix: 'Oracle Anth NoUrl · anthropic · ',
        entry: { authType: AuthType.USE_ANTHROPIC, id: 'oracle-anth-nourl' },
      },
      {
        name: 'explicit baseUrl wins over an env base-URL override',
        settings: {
          security: { auth: { selectedType: 'openai' } },
          modelProviders: {
            openai: [
              {
                id: 'oracle-both',
                name: 'Oracle Both',
                baseUrl: 'https://explicit.example.com/v1',
              },
            ],
          },
        },
        environment: { OPENAI_BASE_URL: 'https://env.example.com/v1' },
        labelPrefix: 'Oracle Both · openai · ',
        entry: {
          authType: AuthType.USE_OPENAI,
          id: 'oracle-both',
          baseUrl: 'https://explicit.example.com/v1',
        },
      },
    ];

    for (const testCase of cases) {
      writeUser(testCase.settings);
      const loaded = load();
      const expected = optionChannel(
        loaded,
        testCase.environment,
        testCase.labelPrefix,
      );
      const actual = computeSessionModelPolicyChannel(
        testCase.entry,
        { merged: loaded.merged },
        testCase.environment,
      );
      expect(actual).toBe(expected);
    }
  });

  it('normalizes subscription endpoint and envKey to the fixed catalog channel', () => {
    writeUser({
      security: { auth: { selectedType: 'qwen-subscription' } },
    });
    const loaded = load();
    const channelFor = (baseUrl?: string, envKey?: string) =>
      computeSessionModelPolicyChannel(
        {
          authType: AuthType.QWEN_SUBSCRIPTION,
          id: 'qwen3-coder',
          baseUrl,
          envKey,
        },
        { merged: loaded.merged },
        {},
      );
    const a = channelFor('https://one.example.com/v1', 'KEY_A');
    const b = channelFor('https://two.example.com/v1', 'KEY_B');
    const c = channelFor();
    expect(a).toBe(b);
    expect(a).toBe(c);
  });
});
