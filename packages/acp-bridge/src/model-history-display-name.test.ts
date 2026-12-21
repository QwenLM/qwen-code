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
    'qwen2.5:latest',
    'qwen:plus',
    'model:fp8',
    'qwen:latest',
    'llama3:latest',
    'openai/gpt-4o:latest',
    'ollama/llama3:8b',
    'qwen:v1.5-instruct',
    'Qwen3.8-Max',
    'Claude Sonnet 4.5',
    'API Chat',
    '[DeepSeek] deepseek-chat',
    '[MiniMax] MiniMax-M3',
    '[ModelStudio Token Plan] qwen3.8-max',
    '[OpenRouter] openai/gpt-4o',
    '[Grok] grok-4',
    'codellama:7b',
    'mistral-small:latest',
    'vicuna:latest',
    'dolphin-mixtral:latest',
    'wizardcoder:latest',
    'qwq:latest',
    'starcoder:latest',
    'orca-mini:latest',
    'solar:latest',
    'Ollama (llama3.1:8b)',
    'openai/gpt:latest',
    'ollama/llama:latest',
    'llava:latest',
    'llava:13b',
    'moondream:latest',
    'codestral:latest',
    'codegemma:7b',
    'dbrx:latest',
    'devstral:latest',
    'mathstral:latest',
    'magistral:latest',
    'nomic-embed-text:latest',
    'snowflake-arctic-embed:latest',
    'all-minilm:latest',
    'phind-codellama:latest',
    'samantha-mistral:latest',
    'wizard-math:7b',
    'openhermes:7b',
    'notus:7b',
    'reflection:70b',
    'opencoder:8b',
    'codeqwen:7b',
    'codegeex4:latest',
    'numina-math:7b',
    'smallthinker:latest',
    'bge-m3:latest',
    'mxbai-embed-large:latest',
    'TheBloke/Llama-2-7B-GGUF:Q4_K_M',
    'lmstudio-community/Qwen2.5-7B-Instruct-GGUF:Q4_K_M',
    'o1:latest',
    'o1-mini:latest',
    'o3:mini',
    'o4:latest',
    'olmo2:latest',
    'internvl2:latest',
  ])('accepts display name %s', (name) => {
    expect(isSafeModelHistoryName(name)).toBe(true);
  });

  it.each([
    'http://secret.example/v1',
    'ｈｔｔｐ：／／registry／v1',
    'secret。example。com',
    'sftp:latest',
    'webdav:secret',
    'webdav:latest',
    'git-ssh:secret',
    'git-ssh:latest',
    'http:v1.5',
    'custom+thing:secret',
    'custom+v1:latest',
    'jar:file:secret',
    'jar:file:latest',
    'qwen:model:latest',
    'protox:host.local',
    '//host/share',
    '10.0.0.1',
    '127.1',
    'model-10.0.0.1',
    '2001:db8::abcd',
    '[2001:db8::abcd]',
    '[2001:db8::abcd]:8080',
    '[::1]',
    'fe80::1%eth0',
    '100% safe',
    '\\\\server\\share',
    'registry:8080',
    'model:8080',
    'qwen:8080',
    '0177.0.0.1',
    '10.0.0.1.',
    '10.0.0.1x',
    'model.10.0.0.1',
    'qwen.10.0.0.1/model',
    'q.127.0.0.1',
    'qwen:1.2.3.4.5',
    'qwen:10.0.0.1x',
    'qwen:10.0.1',
    'qwen:1.2.3',
    'qwen:127.1',
    'qwen:127.1.',
    'qwen/127.1',
    'qwen/127.1.',
    '127.1..',
    '127..1',
    'Ollama (qwen:127.1)',
    'Ollama (qwen:10.0.1)',
    '[127.1] qwen',
    '[127.1.] qwen',
    '[10.0.0.1.] qwen',
    'Ollama (127.1.)',
    'foo (qwen.10.0.0.1/model)',
    'registry/api/v1',
    's3:bucket',
    'ip6:host',
    'x:latest',
    'a:b',
    'sftp:secret',
    'https:latest',
    'my.registry.example/v1',
    'metadata.google.internal',
    'host.docker.internal/v1',
    'api.secret.example.com/v1',
    'localhost',
    'webdav:localhost',
    'user@host',
    'bad<name>',
    'bad<name',
    'bad>name',
    'bad\u0000name',
    'bad\u007fname',
    'openai//gpt-4o',
    '[api.secret] x',
    'foo (bar:baz)',
    'bad/route',
    'bad[name]',
    '[foo]bar',
    '[DeepSeek]deepseek-chat',
    'foo (bar) extra',
    '/openai',
    'openai/',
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

  it('stays linear on hyphenated numeric tags', () => {
    const started = performance.now();
    expect(isSafeModelHistoryName(`qwen:1.0${'-a'.repeat(30)}!`)).toBe(false);
    expect(isSafeModelHistoryName(`qwen:1.0${'-a'.repeat(30)} `)).toBe(false);
    expect(isSafeModelHistoryName(`qwen:1.0${'-a'.repeat(59)}!`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
