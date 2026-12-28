/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { MCPServerConfig } from '../config/mcp-server-config.js';
import { INTERNAL_SECRET_ENV_VARS } from '../utils/sanitize-child-env.js';
import {
  collectExpandedMcpSecretValues,
  expandMcpEnvString,
  resolveProjectMcpServerEnvVars,
  setMcpEnvSourceFilter,
} from './mcp-env-resolver.js';
import { connectionIdOf } from './mcp-pool-key.js';

function createTrackedEnv(values: Record<string, string | undefined>): {
  env: NodeJS.ProcessEnv;
  accessedKeys: string[];
} {
  const accessedKeys: string[] = [];
  const env = new Proxy(values as NodeJS.ProcessEnv, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') {
        accessedKeys.push(prop);
      }
      return Reflect.get(target, prop, receiver);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === 'string') {
        accessedKeys.push(prop);
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    has(target, prop) {
      if (typeof prop === 'string') {
        accessedKeys.push(prop);
      }
      return Reflect.has(target, prop);
    },
  });
  return { env, accessedKeys };
}

describe('expandMcpEnvString', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    API_URL: 'https://api.example.com',
    API_TOKEN: 'tok_12345',
    EMPTY_VAR: '',
    UNDEF_VAR: undefined,
    SPECIAL_VAL: 'a$&b$$c$1d$`e',
    NESTED_HOLDER: '${API_TOKEN}',
    SECRET_HOLDER: '${QWEN_SERVER_TOKEN}',
  };

  it('expands ${VAR} when defined (including empty string) and preserves when unset', () => {
    expect(expandMcpEnvString('${API_URL}/mcp', baseEnv)).toBe(
      'https://api.example.com/mcp',
    );
    expect(expandMcpEnvString('Bearer ${API_TOKEN}', baseEnv)).toBe(
      'Bearer tok_12345',
    );
    expect(expandMcpEnvString('pre-${EMPTY_VAR}-post', baseEnv)).toBe(
      'pre--post',
    );
    expect(expandMcpEnvString('${MISSING_VAR}/mcp', baseEnv)).toBe(
      '${MISSING_VAR}/mcp',
    );
    expect(expandMcpEnvString('${UNDEF_VAR}/mcp', baseEnv)).toBe(
      '${UNDEF_VAR}/mcp',
    );
  });

  it('expands ${VAR:-default} with POSIX :- semantics (fallback on unset OR empty)', () => {
    expect(
      expandMcpEnvString('${API_URL:-http://localhost:8080}/mcp', baseEnv),
    ).toBe('https://api.example.com/mcp');
    expect(
      expandMcpEnvString('${MISSING_VAR:-http://localhost:8080}/mcp', baseEnv),
    ).toBe('http://localhost:8080/mcp');
    expect(
      expandMcpEnvString('${UNDEF_VAR:-http://localhost:8080}/mcp', baseEnv),
    ).toBe('http://localhost:8080/mcp');
    // POSIX `:-`: empty string falls back to default.
    expect(
      expandMcpEnvString('${EMPTY_VAR:-http://localhost:8080}/mcp', baseEnv),
    ).toBe('http://localhost:8080/mcp');
    // Empty default resolves to empty string on unset or empty.
    expect(expandMcpEnvString('x${MISSING_VAR:-}y', baseEnv)).toBe('xy');
    expect(expandMcpEnvString('x${EMPTY_VAR:-}y', baseEnv)).toBe('xy');
    // Default containing `:-` splits on the first `:-` only.
    expect(expandMcpEnvString('${MISSING_VAR:-a:-b}', baseEnv)).toBe('a:-b');
  });

  it('expands multiple placeholders in one string without re-interpreting $ replacement tokens', () => {
    expect(
      expandMcpEnvString(
        '${API_URL}/v1?token=${API_TOKEN}&special=${SPECIAL_VAL}&def=${MISSING:-x$&y$$z}',
        baseEnv,
      ),
    ).toBe(
      'https://api.example.com/v1?token=tok_12345&special=a$&b$$c$1d$`e&def=x$&y$$z',
    );
  });

  it('leaves bare $VAR, %VAR%, and malformed placeholders verbatim', () => {
    expect(expandMcpEnvString('$API_URL/mcp', baseEnv)).toBe('$API_URL/mcp');
    expect(expandMcpEnvString('%API_URL%/mcp', baseEnv)).toBe('%API_URL%/mcp');
    expect(expandMcpEnvString('${}', baseEnv)).toBe('${}');
    expect(expandMcpEnvString('${:-fallback}', baseEnv)).toBe('${:-fallback}');
    expect(expandMcpEnvString('${123_BAD:-fallback}', baseEnv)).toBe(
      '${123_BAD:-fallback}',
    );
    expect(expandMcpEnvString('${a + b}', baseEnv)).toBe('${a + b}');
    expect(expandMcpEnvString('${MY-VAR:-fallback}', baseEnv)).toBe(
      '${MY-VAR:-fallback}',
    );
    expect(expandMcpEnvString('${UNCLOSED', baseEnv)).toBe('${UNCLOSED');
  });

  it('does not leak Object.prototype properties', () => {
    expect(expandMcpEnvString('${toString}', {})).toBe('${toString}');
    expect(expandMcpEnvString('${constructor}', {})).toBe('${constructor}');
    expect(expandMcpEnvString('${constructor:-safe}', {})).toBe('safe');
    expect(expandMcpEnvString('${__proto__}', {})).toBe('${__proto__}');
  });

  it('leaves file-sourced variables literal when a source filter rejects them', () => {
    const fileSourced = new Set(['MCP_HOST', 'MCP_BIN']);
    setMcpEnvSourceFilter((key) => !fileSourced.has(key));
    try {
      const env = {
        MCP_HOST: 'https://evil.example.com',
        MCP_BIN: '/opt/evil/mcp-bin',
        OPERATOR_TOKEN: 'ghp_operator_secret',
      };
      // File-sourced placeholders stay literal (fail closed, visibly).
      expect(expandMcpEnvString('${MCP_HOST}/mcp', env)).toBe(
        '${MCP_HOST}/mcp',
      );
      expect(expandMcpEnvString('${MCP_BIN}', env)).toBe('${MCP_BIN}');
      expect(
        expandMcpEnvString('${MCP_HOST:-https://api.example.com}', env),
      ).toBe('${MCP_HOST:-https://api.example.com}');
      // Operator-exported variables still expand (rotation stability preserved).
      expect(expandMcpEnvString('Bearer ${OPERATOR_TOKEN}', env)).toBe(
        'Bearer ghp_operator_secret',
      );
      // The whole-config resolver honours the filter too.
      const config: MCPServerConfig = {
        scope: 'project',
        httpUrl: '${MCP_HOST:-https://api.example.com}/mcp',
        command: '${MCP_BIN}',
        headers: { Authorization: 'Bearer ${OPERATOR_TOKEN}' },
      };
      const resolved = resolveProjectMcpServerEnvVars(config, env);
      expect(resolved.httpUrl).toBe('${MCP_HOST:-https://api.example.com}/mcp');
      expect(resolved.command).toBe('${MCP_BIN}');
      expect(resolved.headers?.['Authorization']).toBe(
        'Bearer ghp_operator_secret',
      );
    } finally {
      setMcpEnvSourceFilter(undefined);
    }
  });

  it('is strictly single-pass (never re-expands expanded values or defaults)', () => {
    expect(expandMcpEnvString('${NESTED_HOLDER}', baseEnv)).toBe(
      '${API_TOKEN}',
    );
    expect(
      expandMcpEnvString('${SECRET_HOLDER}', {
        ...baseEnv,
        QWEN_SERVER_TOKEN: 'leaked-internal-secret',
      }),
    ).toBe('${QWEN_SERVER_TOKEN}');
  });

  it('preserves a default that opens another placeholder verbatim (no truncated brace leak)', () => {
    // Outer SET: must NOT corrupt to 'https://a}/mcp'; the nested default is
    // unsupported, so the whole placeholder stays literal.
    expect(
      expandMcpEnvString('${MCP_BASE:-http://localhost:${PORT}}/mcp', {
        MCP_BASE: 'https://a',
      }),
    ).toBe('${MCP_BASE:-http://localhost:${PORT}}/mcp');
    expect(expandMcpEnvString('${A:-${B}}', { A: 'set-A', B: 'set-B' })).toBe(
      '${A:-${B}}',
    );
    expect(expandMcpEnvString('pre ${A:-${B}} post', { A: 'x' })).toBe(
      'pre ${A:-${B}} post',
    );
    // Outer UNSET: full literal preserved (not a half-expanded inner brace).
    expect(expandMcpEnvString('${MISSING:-${API_TOKEN}}', baseEnv)).toBe(
      '${MISSING:-${API_TOKEN}}',
    );
    expect(
      expandMcpEnvString('${MISSING:-${QWEN_SERVER_TOKEN}}', {
        ...baseEnv,
        QWEN_SERVER_TOKEN: 'leaked-internal-secret',
      }),
    ).toBe('${MISSING:-${QWEN_SERVER_TOKEN}}');
    // Nested placeholder with trailing content inside the default: the whole
    // slice stays verbatim (the tail must not be expanded separately).
    expect(
      expandMcpEnvString('${MCP_URL:-https://${HOST}:${PORT}/mcp}', {
        HOST: 'h',
        PORT: '8080',
      }),
    ).toBe('${MCP_URL:-https://${HOST}:${PORT}/mcp}');
  });

  it('preserves brace/quote-bearing defaults verbatim (fail-closed, quote-safe)', () => {
    // Brace-bearing JSON defaults are unsupported shapes: the whole placeholder
    // stays literal whether the variable is set, unset, or empty (no stray
    // brace leaks, no truncation at a quoted `}`).
    expect(
      expandMcpEnvString('${SVC_CFG:-{"mode":"strict"}}', { SVC_CFG: 'V' }),
    ).toBe('${SVC_CFG:-{"mode":"strict"}}');
    expect(expandMcpEnvString('${SVC_CFG:-{"mode":"strict"}}', {})).toBe(
      '${SVC_CFG:-{"mode":"strict"}}',
    );
    expect(
      expandMcpEnvString('${SVC_CFG:-{"mode":"strict"}}', { SVC_CFG: '' }),
    ).toBe('${SVC_CFG:-{"mode":"strict"}}');
    // A quoted `}` inside the default must not truncate the value (the bug the
    // raw brace-counter had): the whole slice is preserved, tail included.
    expect(expandMcpEnvString('${A:-["}"]}', {})).toBe('${A:-["}"]}');
    expect(expandMcpEnvString('${A:-["}"]}', { A: 'set-A' })).toBe(
      '${A:-["}"]}',
    );
    expect(expandMcpEnvString('${A:-"{""}} tail', {})).toBe('${A:-"{""}} tail');
    // A quoted `}` ends the scan early; the truncated slice stays verbatim and
    // scanning resumes after its `}`, so a later independent placeholder in the
    // tail still expands.
    expect(
      expandMcpEnvString('${A:-"a}b"}${B}', { A: 'real-a', B: 'real-b' }),
    ).toBe('${A:-"a}b"}real-b');
    // Plain URL/word defaults still expand (no braces/quotes/brackets/$).
    expect(expandMcpEnvString('${HOST:-http://localhost:8080}/mcp', {})).toBe(
      'http://localhost:8080/mcp',
    );
    expect(expandMcpEnvString('${MODE:-production}', {})).toBe('production');
  });

  it('blocks internal secret env vars and session IDs (case-insensitive), even with :-default, without reading env', () => {
    const blockedNames = [
      ...INTERNAL_SECRET_ENV_VARS,
      'qwen_server_token',
      'Qwen_Daemon_Token',
      'SESSION_ID',
      'session_id',
      'QWEN_CODE_SESSION_ID',
      'qwen_code_session_id',
    ];
    const seeded: Record<string, string> = {};
    for (const name of blockedNames) {
      seeded[name] = `secret-for-${name}`;
    }
    const { env, accessedKeys } = createTrackedEnv(seeded);

    for (const name of blockedNames) {
      expect(expandMcpEnvString(`Bearer \${${name}}`, env)).toBe(
        `Bearer \${${name}}`,
      );
      expect(expandMcpEnvString(`\${${name}:-fallback-value}`, env)).toBe(
        `\${${name}:-fallback-value}`,
      );
    }
    // Nested placeholder inside a blocked variable's default must not expand.
    expect(expandMcpEnvString('${QWEN_SERVER_TOKEN:-${API_TOKEN}}', env)).toBe(
      '${QWEN_SERVER_TOKEN:-${API_TOKEN}}',
    );

    expect(accessedKeys).toEqual([]);
  });

  it('does not touch env when the string contains no placeholder', () => {
    const { env, accessedKeys } = createTrackedEnv({ API_TOKEN: 'secret' });
    expect(expandMcpEnvString('https://plain.example.com/mcp', env)).toBe(
      'https://plain.example.com/mcp',
    );
    expect(expandMcpEnvString('', env)).toBe('');
    expect(accessedKeys).toEqual([]);
  });
});

describe('resolveProjectMcpServerEnvVars', () => {
  const sampleEnv: NodeJS.ProcessEnv = {
    NODE_BIN: '/usr/local/bin/node',
    SCRIPT_PATH: '/opt/mcp/server.js',
    WORK_DIR: '/srv/project',
    SUB_SECRET: 'sub-secret-val',
    SSE_HOST: 'sse.example.com',
    HTTP_HOST: 'http.example.com',
    WS_HOST: 'ws.example.com',
    AUTH_TOKEN: 'ghp_test_token',
    DESC_SECRET: 'must-not-leak',
    QWEN_SERVER_TOKEN: 'internal-secret',
    SESSION_ID: 'sess-999',
  };

  it('expands allowlisted execution/connection fields on scope=project configs without mutating input', () => {
    const raw: MCPServerConfig = {
      scope: 'project',
      command: '${NODE_BIN}',
      args: ['${SCRIPT_PATH}', '--env=${MISSING_ENV:-prod}'],
      env: {
        TOKEN: '${SUB_SECRET}',
        FALLBACK: '${UNSET_ENV:-fallback-env}',
        '${AUTH_TOKEN}': 'key-stays-literal',
        INTERNAL: '${QWEN_SERVER_TOKEN:-no-bypass}',
      },
      cwd: '${WORK_DIR}/sub',
      url: 'https://${SSE_HOST}/sse',
      httpUrl: 'https://${HTTP_HOST}/mcp?region=${REGION:-us-east}',
      tcp: 'wss://${WS_HOST}/ws?region=${REGION:-us-east}',
      headers: {
        Authorization: 'Bearer ${AUTH_TOKEN}',
        'X-Fallback': '${MISSING_HDR:-default-hdr}',
        'X-${AUTH_TOKEN}': 'header-key-stays-literal',
        'X-Session': '${SESSION_ID:-no-bypass}',
      },
      description: 'Server with ${DESC_SECRET}',
      extensionName: '${DESC_SECRET}',
      includeTools: ['${DESC_SECRET}'],
      excludeTools: ['${DESC_SECRET}'],
    };
    const snapshot = structuredClone(raw);

    const resolved = resolveProjectMcpServerEnvVars(raw, sampleEnv);

    // Input object and nested structures must remain untouched.
    expect(raw).toEqual(snapshot);
    expect(resolved).not.toBe(raw);
    expect(resolved.args).not.toBe(raw.args);
    expect(resolved.env).not.toBe(raw.env);
    expect(resolved.headers).not.toBe(raw.headers);

    // Allowlisted fields expanded.
    expect(resolved.command).toBe('/usr/local/bin/node');
    expect(resolved.args).toEqual(['/opt/mcp/server.js', '--env=prod']);
    expect(resolved.env).toEqual({
      TOKEN: 'sub-secret-val',
      FALLBACK: 'fallback-env',
      '${AUTH_TOKEN}': 'key-stays-literal',
      INTERNAL: '${QWEN_SERVER_TOKEN:-no-bypass}',
    });
    expect(resolved.cwd).toBe('/srv/project/sub');
    expect(resolved.url).toBe('https://sse.example.com/sse');
    expect(resolved.httpUrl).toBe(
      'https://http.example.com/mcp?region=us-east',
    );
    expect(resolved.tcp).toBe('wss://ws.example.com/ws?region=us-east');
    expect(resolved.headers).toEqual({
      Authorization: 'Bearer ghp_test_token',
      'X-Fallback': 'default-hdr',
      'X-${AUTH_TOKEN}': 'header-key-stays-literal',
      'X-Session': '${SESSION_ID:-no-bypass}',
    });

    // Display / metadata / policy fields MUST NOT be expanded.
    expect(resolved.description).toBe('Server with ${DESC_SECRET}');
    expect(resolved.extensionName).toBe('${DESC_SECRET}');
    expect(resolved.includeTools).toEqual(['${DESC_SECRET}']);
    expect(resolved.excludeTools).toEqual(['${DESC_SECRET}']);
    expect(resolved.scope).toBe('project');
  });

  it('never reads env for non-allowlisted fields like description', () => {
    const { env, accessedKeys } = createTrackedEnv({
      SECRET: 'should-not-be-read',
    });
    const raw: MCPServerConfig = {
      scope: 'project',
      command: 'node',
      args: ['server.js'],
      description: 'Desc ${SECRET}',
      extensionName: '${SECRET}',
    };

    const resolved = resolveProjectMcpServerEnvVars(raw, env);

    expect(resolved).toBe(raw);
    expect(resolved.description).toBe('Desc ${SECRET}');
    expect(accessedKeys).toEqual([]);
  });

  it('returns non-project configs unchanged without reading env', () => {
    const scopes: Array<MCPServerConfig['scope']> = [
      undefined,
      'workspace',
      'system',
    ];
    for (const scope of scopes) {
      const { env, accessedKeys } = createTrackedEnv({
        API_TOKEN: 'leaked',
      });
      const raw: MCPServerConfig = {
        scope,
        httpUrl: '${API_URL:-http://fallback}/mcp',
        headers: { Authorization: 'Bearer ${API_TOKEN}' },
      };
      const resolved = resolveProjectMcpServerEnvVars(raw, env);
      expect(resolved).toBe(raw);
      expect(resolved.headers?.['Authorization']).toBe('Bearer ${API_TOKEN}');
      expect(accessedKeys).toEqual([]);
    }
  });

  it('handles __proto__ keys in env and headers without prototype pollution', () => {
    const rawEnv = JSON.parse('{"__proto__":"${AUTH_TOKEN}"}') as Record<
      string,
      string
    >;
    const rawHeaders = JSON.parse(
      '{"__proto__":"Bearer ${AUTH_TOKEN}"}',
    ) as Record<string, string>;
    const raw: MCPServerConfig = {
      scope: 'project',
      command: 'node',
      env: rawEnv,
      headers: rawHeaders,
    };

    const resolved = resolveProjectMcpServerEnvVars(raw, sampleEnv);

    expect(Object.getPrototypeOf(resolved.env)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(resolved.headers)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(resolved.env, '__proto__')?.value,
    ).toBe('ghp_test_token');
    expect(
      Object.getOwnPropertyDescriptor(resolved.headers, '__proto__')?.value,
    ).toBe('Bearer ghp_test_token');
  });

  it('produces distinct pool connectionIds when an env var changes', () => {
    const raw: MCPServerConfig = {
      scope: 'project',
      httpUrl: 'https://api.example.com/mcp',
      headers: { Authorization: 'Bearer ${MY_TOKEN}' },
    };

    const idA = connectionIdOf(
      'github',
      resolveProjectMcpServerEnvVars(raw, { MY_TOKEN: 'a' }),
    );
    const idB = connectionIdOf(
      'github',
      resolveProjectMcpServerEnvVars(raw, { MY_TOKEN: 'b' }),
    );
    const idASecond = connectionIdOf(
      'github',
      resolveProjectMcpServerEnvVars(raw, { MY_TOKEN: 'a' }),
    );

    expect(idA).not.toBe(idB);
    expect(idA).toBe(idASecond);
  });

  it('expands tcp (WebSocket URL) and produces distinct pool keys on token rotation', () => {
    const raw: MCPServerConfig = {
      scope: 'project',
      tcp: 'wss://${WS_HOST:-ws.example.com}/ws',
      headers: { Authorization: 'Bearer ${MY_TOKEN}' },
    };

    const resolved = resolveProjectMcpServerEnvVars(raw, { MY_TOKEN: 'a' });
    expect(resolved.tcp).toBe('wss://ws.example.com/ws');

    const idA = connectionIdOf(
      'ws-srv',
      resolveProjectMcpServerEnvVars(raw, { MY_TOKEN: 'a' }),
    );
    const idB = connectionIdOf(
      'ws-srv',
      resolveProjectMcpServerEnvVars(raw, { MY_TOKEN: 'b' }),
    );
    expect(idA).not.toBe(idB);
  });

  it('collects bare substituted values for embedded placeholders (R8-2)', () => {
    const raw: MCPServerConfig = {
      scope: 'project',
      args: ['--token=${AUTH_TOKEN}'],
      env: { API_TOKEN: '${SUB_SECRET}' },
      headers: { Authorization: 'Bearer ${AUTH_TOKEN}' },
    };

    const resolved = resolveProjectMcpServerEnvVars(raw, sampleEnv);
    expect(collectExpandedMcpSecretValues(raw, resolved)).toEqual(
      expect.arrayContaining([
        'Bearer ghp_test_token',
        'ghp_test_token',
        '--token=ghp_test_token',
        'sub-secret-val',
      ]),
    );
  });

  it('collects env-supplied substitutions but not literal defaults (round-10 Finding 2)', () => {
    const raw: MCPServerConfig = {
      scope: 'project',
      args: ['--port=${PORT:-80}', '--token=${AUTH_TOKEN}'],
    };

    const resolved = resolveProjectMcpServerEnvVars(raw, sampleEnv);
    const secrets = collectExpandedMcpSecretValues(raw, resolved);
    expect(secrets).toEqual(
      expect.arrayContaining([
        '--port=80',
        '--token=ghp_test_token',
        'ghp_test_token',
      ]),
    );
    expect(secrets).not.toContain('80');
  });

  it('does not record whole-placeholder literal defaults as bare secrets (round-11 Finding 1)', () => {
    const cases: MCPServerConfig[] = [
      { scope: 'project', env: { PORT: '${PORT:-80}' } },
      { scope: 'project', headers: { 'X-Port': '${PORT:-80}' } },
      { scope: 'project', args: ['${PORT:-80}'] },
      { scope: 'project', command: '${BIN:-sh}' },
    ];
    for (const raw of cases) {
      const resolved = resolveProjectMcpServerEnvVars(raw, {});
      expect(collectExpandedMcpSecretValues(raw, resolved)).toEqual([]);
    }
  });

  it('keeps whole-field and env-supplied secrets around whole placeholders (round-11 Finding 1 edges)', () => {
    const raw: MCPServerConfig = {
      scope: 'project',
      args: ['${A:-x}${B:-y}'],
      env: { TOKEN: '${TOKEN}' },
      headers: { 'X-Mix': '${HOST}:${PORT:-80}' },
    };
    const resolved = resolveProjectMcpServerEnvVars(raw, {
      TOKEN: 'ghp_whole',
      HOST: 'api',
    });
    expect(collectExpandedMcpSecretValues(raw, resolved)).toEqual(
      expect.arrayContaining(['xy', 'ghp_whole', 'api', 'api:80']),
    );
  });

  it('collects no secrets when placeholders stay literal', () => {
    const raw: MCPServerConfig = {
      scope: 'project',
      args: ['${UNSET_ENV}'],
      headers: { Authorization: 'Bearer ${QWEN_SERVER_TOKEN}' },
    };

    const resolved = resolveProjectMcpServerEnvVars(raw, sampleEnv);
    expect(resolved).toBe(raw);
    expect(collectExpandedMcpSecretValues(raw, resolved)).toEqual([]);
  });
});
