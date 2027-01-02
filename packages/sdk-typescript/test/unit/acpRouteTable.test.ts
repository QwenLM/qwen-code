/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { ROUTE_TABLE } from '../../src/daemon/acpRouteTable.js';
import { matchRoute } from '../../src/daemon/acpTransportUtils.js';

// ---------------------------------------------------------------------------
// ROUTE_TABLE shape
// ---------------------------------------------------------------------------

describe('acpRouteTable – ROUTE_TABLE', () => {
  it('is a non-empty readonly array', () => {
    expect(Array.isArray(ROUTE_TABLE)).toBe(true);
    expect(ROUTE_TABLE.length).toBeGreaterThan(0);
  });

  it('every entry has httpMethod, pattern, and mapping', () => {
    for (const entry of ROUTE_TABLE) {
      expect(typeof entry.httpMethod).toBe('string');
      expect(entry.pattern).toBeInstanceOf(RegExp);
      expect(typeof entry.mapping.method).toBe('string');
      expect(typeof entry.mapping.extractParams).toBe('function');
    }
  });
});

// ---------------------------------------------------------------------------
// matchRoute – session routes
// ---------------------------------------------------------------------------

describe('acpRouteTable – matchRoute', () => {
  // ---- POST /session → session/new ------------------------------------

  it('POST /session maps to session/new', () => {
    const result = matchRoute('/session', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/new');
  });

  it('POST /session/ (trailing slash) maps to session/new', () => {
    const result = matchRoute('/session/', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/new');
  });

  it('POST /session passes body through as params', () => {
    const result = matchRoute('/session', 'POST')!;
    const params = result.mapping.extractParams(
      result.segments,
      { model: 'gpt-4' },
      'POST',
    );
    expect(params).toEqual({ model: 'gpt-4' });
  });

  it('preserves startup configuration and explicit scope for daemon validation', () => {
    const result = matchRoute('/session', 'POST')!;
    const body = {
      startupConfig: {
        modelServiceId: 'gpt-5.4(openai)',
        reasoningEffort: 'high',
      },
      sessionScope: 'single',
    };
    expect(result.mapping.extractParams(result.segments, body, 'POST')).toEqual(
      body,
    );
  });

  it('preserves startup scope when mapping a caller-supplied session id', () => {
    const route = matchRoute('/session', 'POST')!;
    const startupConfig = { modelServiceId: 'gpt-5.4(openai)' };
    const sessionId = '550E8400-E29B-41D4-A716-446655440000';
    expect(
      route.mapping.extractParams(
        route.segments,
        { sessionId, startupConfig, sessionScope: 'single' },
        'POST',
      ),
    ).toEqual({
      startupConfig,
      sessionScope: 'single',
      _meta: { 'qwen-code/sessionId': sessionId },
    });
  });

  it('POST /session maps sessionId into ACP metadata', () => {
    const result = matchRoute('/session', 'POST')!;
    const params = result.mapping.extractParams(
      result.segments,
      {
        sessionId: '550E8400-E29B-41D4-A716-446655440000',
        sessionScope: 'single',
        _meta: { existing: true },
      },
      'POST',
    );
    expect(params).toEqual({
      _meta: {
        existing: true,
        'qwen-code/sessionId': '550E8400-E29B-41D4-A716-446655440000',
      },
    });
  });

  it('POST /session with non-record body returns empty params', () => {
    const result = matchRoute('/session', 'POST')!;
    const params = result.mapping.extractParams(
      result.segments,
      'not-an-object',
      'POST',
    );
    expect(params).toEqual({});
  });

  // ---- POST /session/:id/prompt → session/prompt ---------------------

  it('POST /session/:id/prompt maps to session/prompt', () => {
    const result = matchRoute('/session/abc-123/prompt', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/prompt');
  });

  it('POST /session/:id/prompt extracts sessionId', () => {
    const result = matchRoute('/session/abc-123/prompt', 'POST')!;
    expect(result.segments[0]).toBe('abc-123');
    const params = result.mapping.extractParams(
      result.segments,
      { message: 'hello' },
      'POST',
    );
    expect(params).toEqual({ sessionId: 'abc-123', message: 'hello' });
  });

  // ---- POST /session/:id/cancel → session/cancel (notification) ------

  it('POST /session/:id/cancel maps to session/cancel', () => {
    const result = matchRoute('/session/s1/cancel', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/cancel');
    expect(result!.mapping.notification).toBe(true);
  });

  it('POST /session/:id/cancel extracts sessionId', () => {
    const result = matchRoute('/session/s1/cancel', 'POST')!;
    const params = result.mapping.extractParams(result.segments, {}, 'POST');
    expect(params).toEqual({ sessionId: 's1' });
  });

  // ---- DELETE /session/:id → session/close ----------------------------

  it('DELETE /session/:id maps to session/close', () => {
    const result = matchRoute('/session/s2', 'DELETE');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/close');
  });

  it('DELETE /session/:id/ (trailing slash) maps to session/close', () => {
    const result = matchRoute('/session/s2/', 'DELETE');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/close');
  });

  it('DELETE /session/:id carries requireIdle when requested', () => {
    const result = matchRoute('/session/s2', 'DELETE')!;
    expect(result.mapping.responseStatus).toBe(204);
    expect(
      result.mapping.extractParams(
        result.segments,
        undefined,
        'DELETE',
        new URLSearchParams('requireIdle=true'),
      ),
    ).toEqual({ sessionId: 's2', requireIdle: true });
    expect(
      result.mapping.extractParams(
        result.segments,
        undefined,
        'DELETE',
        new URLSearchParams(),
      ),
    ).toEqual({ sessionId: 's2' });
    expect(
      result.mapping.extractParams(
        result.segments,
        undefined,
        'DELETE',
        new URLSearchParams('requireIdle=false'),
      ),
    ).toEqual({ sessionId: 's2', requireIdle: false });
    expect(
      result.mapping.extractParams(
        result.segments,
        undefined,
        'DELETE',
        new URLSearchParams('requireIdle=yes'),
      ),
    ).toEqual({ sessionId: 's2', requireIdle: 'yes' });
    expect(
      result.mapping.extractParams(
        result.segments,
        undefined,
        'DELETE',
        new URLSearchParams('requireIdle=true&requireIdle=false'),
      ),
    ).toEqual({ sessionId: 's2', requireIdle: ['true', 'false'] });
  });

  // ---- POST /session/:id/load → session/load --------------------------

  it('POST /session/:id/load maps to session/load', () => {
    const result = matchRoute('/session/s3/load', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/load');
    const params = result!.mapping.extractParams(
      result!.segments,
      { resumeFrom: 5 },
      'POST',
    );
    expect(params).toEqual({ sessionId: 's3', resumeFrom: 5 });
  });

  // ---- POST /session/:id/resume → session/resume ----------------------

  it('POST /session/:id/resume maps to session/resume', () => {
    const result = matchRoute('/session/s4/resume', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/resume');
  });

  // ---- POST /session/:id/permission/:reqId → session/permission ------

  it('POST /session/:id/permission/:reqId maps to session/permission', () => {
    const result = matchRoute('/session/s5/permission/req-7', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/permission');
    const params = result!.mapping.extractParams(
      result!.segments,
      { allow: true },
      'POST',
    );
    expect(params).toEqual({
      sessionId: 's5',
      requestId: 'req-7',
      allow: true,
    });
  });

  // ---- POST /permission/:reqId (no session prefix) --------------------

  it('POST /permission/:reqId maps to session/permission', () => {
    const result = matchRoute('/permission/req-9', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/permission');
    const params = result!.mapping.extractParams(
      result!.segments,
      { allow: false },
      'POST',
    );
    expect(params).toEqual({ requestId: 'req-9', allow: false });
  });

  // ---- GET /capabilities → _capabilities (special) -------------------

  it('GET /capabilities maps to _capabilities', () => {
    const result = matchRoute('/capabilities', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_capabilities');
  });

  it('GET /capabilities/ (trailing slash) maps to _capabilities', () => {
    const result = matchRoute('/capabilities/', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_capabilities');
  });

  // ---- GET /health → _qwen/health ------------------------------------

  it('GET /health maps to _qwen/health', () => {
    const result = matchRoute('/health', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/health');
  });

  it('GET /workspace/:id/sessions maps to session/list', () => {
    const result = matchRoute('/workspace/%2Fwork%2Fa/sessions', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/list');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
      new URLSearchParams('size=50&archiveState=archived&cursor=123'),
    );
    expect(params).toEqual({
      workspaceCwd: '/work/a',
      cursor: '123',
      archiveState: 'archived',
      _meta: { size: 50 },
    });
  });

  it('GET /workspace/:id/sessions extracts organized view filters', () => {
    const result = matchRoute('/workspace/%2Fwork%2Fa/sessions', 'GET');
    expect(result).not.toBeNull();
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
      new URLSearchParams('view=organized&group=pinned&size=25'),
    );
    expect(params).toEqual({
      workspaceCwd: '/work/a',
      view: 'organized',
      group: 'pinned',
      _meta: { size: 25 },
    });
  });

  // ---- POST /session/:id/model → session/set_model --------------------

  it('POST /session/:id/model maps to session/set_model', () => {
    const result = matchRoute('/session/s7/model', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/set_model');
  });

  it.each([
    { configId: 'workflow_mode', value: 'off' },
    { configId: 'reasoning_effort', value: 'high', persist: false },
  ])(
    'maps config options without dropping server validation fields: %j',
    (body) => {
      const result = matchRoute('/session/owner%2FB/config-option', 'POST');
      expect(result?.mapping.method).toBe('session/set_config_option');
      expect(
        result?.mapping.extractParams(
          result.segments,
          { ...body, sessionId: 'forged-owner' },
          'POST',
        ),
      ).toEqual({ ...body, sessionId: 'owner/B' });
    },
  );

  // ---- Vendor session extensions (_qwen/ prefix) ----------------------

  it('PATCH /session/:id/metadata maps to _qwen/session/update_metadata', () => {
    const result = matchRoute('/session/s6/metadata', 'PATCH');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/update_metadata');
  });

  it('PATCH /session/:id/organization maps to _qwen/session/update_organization', () => {
    const result = matchRoute('/session/s6/organization', 'PATCH');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/update_organization');
    expect(
      result!.mapping.extractParams(
        result!.segments,
        { isPinned: true, groupId: 'g-1' },
        'PATCH',
      ),
    ).toEqual({ sessionId: 's6', isPinned: true, groupId: 'g-1' });
  });

  it('keeps URL session id when organization body contains sessionId', () => {
    const result = matchRoute('/session/s6/organization', 'PATCH');
    expect(result).not.toBeNull();
    expect(
      result!.mapping.extractParams(
        result!.segments,
        { sessionId: 'other', isPinned: true },
        'PATCH',
      ),
    ).toEqual({ sessionId: 's6', isPinned: true });
  });

  it('maps session group CRUD routes to _qwen workspace methods', () => {
    const list = matchRoute('/workspace/%2Fwork%2Fa/session-groups', 'GET');
    expect(list?.mapping.method).toBe('_qwen/workspace/session_groups/list');
    expect(
      list!.mapping.extractParams(list!.segments, undefined, 'GET'),
    ).toEqual({ workspaceCwd: '/work/a' });

    const create = matchRoute('/workspace/%2Fwork%2Fa/session-groups', 'POST');
    expect(create?.mapping.method).toBe(
      '_qwen/workspace/session_groups/create',
    );
    expect(
      create!.mapping.extractParams(
        create!.segments,
        { workspaceCwd: '/other', name: 'Frontend', color: 'blue' },
        'POST',
      ),
    ).toEqual({ workspaceCwd: '/work/a', name: 'Frontend', color: 'blue' });

    const update = matchRoute(
      '/workspace/%2Fwork%2Fa/session-groups/g-1',
      'PATCH',
    );
    expect(update?.mapping.method).toBe(
      '_qwen/workspace/session_groups/update',
    );
    expect(
      update!.mapping.extractParams(
        update!.segments,
        {
          workspaceCwd: '/other',
          groupId: 'other-group',
          name: 'UI',
        },
        'PATCH',
      ),
    ).toEqual({ workspaceCwd: '/work/a', groupId: 'g-1', name: 'UI' });

    const remove = matchRoute(
      '/workspace/%2Fwork%2Fa/session-groups/g-1',
      'DELETE',
    );
    expect(remove?.mapping.method).toBe(
      '_qwen/workspace/session_groups/delete',
    );
    expect(
      remove!.mapping.extractParams(remove!.segments, undefined, 'DELETE'),
    ).toEqual({ workspaceCwd: '/work/a', groupId: 'g-1' });
  });

  it('POST /session/:id/heartbeat maps to _qwen/session/heartbeat', () => {
    const result = matchRoute('/session/s8/heartbeat', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/heartbeat');
  });

  it('GET /session/:id/artifacts maps to _qwen/session/artifacts', () => {
    const result = matchRoute('/session/s8/artifacts', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/artifacts');
    expect(
      result!.mapping.extractParams(result!.segments, undefined, 'GET'),
    ).toEqual({ sessionId: 's8' });
    expect(
      result!.mapping.extractParams(
        result!.segments,
        undefined,
        'GET',
        new URLSearchParams('turnId=turn-1&turnIds=turn%2C2&turnIds=turn-3'),
      ),
    ).toEqual({
      sessionId: 's8',
      turnId: 'turn-1',
      turnIds: ['turn,2', 'turn-3'],
    });
  });

  it('POST /session/:id/artifacts maps to _qwen/session/artifacts/add', () => {
    const result = matchRoute('/session/s8/artifacts', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/artifacts/add');
    expect(
      result!.mapping.extractParams(
        result!.segments,
        {
          sessionId: 'body-session',
          title: 'Lineage',
          url: 'https://example.com/lineage',
        },
        'POST',
      ),
    ).toEqual({
      sessionId: 's8',
      title: 'Lineage',
      url: 'https://example.com/lineage',
    });
  });

  it('DELETE /session/:id/artifacts/:artifactId maps to _qwen/session/artifacts/remove', () => {
    const result = matchRoute('/session/s8/artifacts/art%201', 'DELETE');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/artifacts/remove');
    expect(
      result!.mapping.extractParams(result!.segments, undefined, 'DELETE'),
    ).toEqual({
      sessionId: 's8',
      artifactId: 'art 1',
    });
    expect(
      result!.mapping.extractParams(
        result!.segments,
        {
          clientId: 'client-a',
          sessionId: 'body-session',
          artifactId: 'body-artifact',
          deleteContent: true,
        },
        'DELETE',
      ),
    ).toEqual({
      sessionId: 's8',
      artifactId: 'art 1',
      clientId: 'client-a',
    });
  });

  it('POST /session/:id/recap maps to _qwen/session/recap', () => {
    const result = matchRoute('/session/s9/recap', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/recap');
    expect(
      result!.mapping.extractParams(
        result!.segments,
        { trigger: 'automatic', sessionId: 'wrong' },
        'POST',
      ),
    ).toEqual({ sessionId: 's9', trigger: 'automatic' });
    expect(result!.mapping.extractParams(result!.segments, {}, 'POST')).toEqual(
      { sessionId: 's9' },
    );
  });

  it('POST /session/:id/btw maps to _qwen/session/btw', () => {
    const result = matchRoute('/session/s10/btw', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/btw');
  });

  it('POST /session/:id/shell maps to _qwen/session/shell', () => {
    const result = matchRoute('/session/s11/shell', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/shell');
  });

  it('POST /session/:id/branch maps to session/fork', () => {
    const result = matchRoute('/session/s13/branch', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('session/fork');
  });

  it('POST /session/:id/detach maps to _qwen/session/detach with 204 status', () => {
    const result = matchRoute('/session/s14/detach', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/detach');
    expect(result!.mapping.responseStatus).toBe(204);
  });

  // ---- Session diagnostic routes (_qwen/ prefix) ----------------------

  it('GET /session/:id/context maps to _qwen/session/context', () => {
    const result = matchRoute('/session/s14/context', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/context');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params).toEqual({ sessionId: 's14' });
  });

  it('GET /session/:id/context-usage maps to _qwen/session/context_usage', () => {
    const result = matchRoute('/session/s15/context-usage', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/context_usage');
  });

  it('GET /session/:id/supported-commands maps to _qwen/session/supported_commands', () => {
    const result = matchRoute('/session/s16/supported-commands', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/supported_commands');
  });

  it('GET /session/:id/tasks maps to _qwen/session/tasks', () => {
    const result = matchRoute('/session/s17/tasks', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/tasks');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
      new URLSearchParams('includeWorkflows=true'),
    );
    expect(params).toEqual({ sessionId: 's17', includeWorkflows: true });
  });

  it('POST /session/:id/tasks/:taskId/cancel maps to _qwen/session/tasks/cancel', () => {
    const result = matchRoute('/session/s17/tasks/task%2F1/cancel', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/tasks/cancel');
    const params = result!.mapping.extractParams(
      result!.segments,
      { kind: 'workflow' },
      'POST',
    );
    expect(params).toEqual({
      sessionId: 's17',
      taskId: 'task/1',
      kind: 'workflow',
    });
  });

  it('routes a video download retry using only the session and task from the path', () => {
    const result = matchRoute(
      '/session/s17/tasks/vid_1/retry-download',
      'POST',
    )!;
    expect(result.mapping.method).toBe('_qwen/session/tasks/retry_download');
    expect(
      result.mapping.extractParams(
        result.segments,
        { taskId: 'vid_2', url: 'bogus' },
        'POST',
      ),
    ).toEqual({
      sessionId: 's17',
      taskId: 'vid_1',
    });
  });

  it('POST /session/:id/tasks/:taskId/workflow-action maps to _qwen/session/tasks/workflow_action', () => {
    const result = matchRoute(
      '/session/s17/tasks/workflow%201/workflow-action',
      'POST',
    );
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/tasks/workflow_action');
    const params = result!.mapping.extractParams(
      result!.segments,
      { action: 'retry' },
      'POST',
    );
    expect(params).toEqual({
      sessionId: 's17',
      taskId: 'workflow 1',
      action: 'retry',
    });
  });

  it('GET /session/:id/agents maps to _qwen/session/agents', () => {
    const result = matchRoute('/session/s17/agents', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/agents');
  });

  it('GET /session/:id/agent-trace maps its optional root filter', () => {
    const result = matchRoute('/session/s17/agent-trace', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/agent_trace');
    expect(
      result!.mapping.extractParams(
        result!.segments,
        undefined,
        'GET',
        new URLSearchParams('rootAgentId=root-1'),
      ),
    ).toEqual({ sessionId: 's17', rootAgentId: 'root-1' });
  });

  it('GET /session/:id/attachments maps to _qwen/session/attachments', () => {
    const result = matchRoute('/session/s17/attachments', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/attachments');
    expect(
      result!.mapping.extractParams(result!.segments, undefined, 'GET'),
    ).toEqual({ sessionId: 's17' });
  });

  it('GET /session/:id/lsp maps to _qwen/session/lsp', () => {
    const result = matchRoute('/session/s18/lsp', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/lsp');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params).toEqual({ sessionId: 's18' });
  });

  it('GET /session/:id/saved-workflows/:name maps to _qwen/session/saved_workflow', () => {
    const result = matchRoute(
      '/session/s19/saved-workflows/deep%20review',
      'GET',
    );
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/session/saved_workflow');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params).toEqual({ sessionId: 's19', name: 'deep review' });
  });

  // ---- Granular workspace routes ----------------------------------------

  it('GET /workspace/mcp maps to _qwen/workspace/mcp', () => {
    const result = matchRoute('/workspace/mcp', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/mcp');
  });

  it('POST /workspace/mcp/reload maps to _qwen/workspace/mcp/reload', () => {
    const result = matchRoute('/workspace/mcp/reload', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/mcp/reload');
  });

  it('GET /workspace/skills maps to _qwen/workspace/skills', () => {
    const result = matchRoute('/workspace/skills', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/skills');
  });

  it('GET /workspace/providers maps to _qwen/workspace/providers', () => {
    const result = matchRoute('/workspace/providers', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/providers');
  });

  it('GET /workspace/env maps to _qwen/workspace/env', () => {
    const result = matchRoute('/workspace/env', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/env');
  });

  it('GET /workspace/preflight maps to _qwen/workspace/preflight', () => {
    const result = matchRoute('/workspace/preflight', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/preflight');
  });

  it('POST /workspace/init maps to _qwen/workspace/init', () => {
    const result = matchRoute('/workspace/init', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/init');
  });

  it('GET /workspace/trust maps to _qwen/workspace/trust', () => {
    const result = matchRoute('/workspace/trust', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/trust');
  });

  it('POST /workspace/trust/request maps to _qwen/workspace/trust/request', () => {
    const result = matchRoute('/workspace/trust/request', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/trust/request');
    const params = result!.mapping.extractParams(
      result!.segments,
      { desiredState: 'trusted', reason: 'operator prompt' },
      'POST',
    );
    expect(params).toEqual({
      desiredState: 'trusted',
      reason: 'operator prompt',
    });
  });

  it('POST /workspace/trust/grant maps to _qwen/workspace/trust/grant', () => {
    const result = matchRoute('/workspace/trust/grant', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/trust/grant');
    expect(result!.mapping.extractParams(result!.segments, {}, 'POST')).toEqual(
      {},
    );
  });

  it('GET /workspace/permissions maps to _qwen/workspace/permissions', () => {
    const result = matchRoute('/workspace/permissions', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/permissions');
  });

  it('POST /workspace/permissions maps to _qwen/workspace/permissions/set', () => {
    const body = {
      scope: 'workspace',
      ruleType: 'deny',
      rules: ['Read(.env)'],
    };
    const result = matchRoute('/workspace/permissions', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/permissions/set');
    expect(result!.mapping.extractParams(result!.segments, body, 'POST')).toBe(
      body,
    );
  });

  it('GET /workspace/voice maps to _qwen/workspace/voice', () => {
    const result = matchRoute('/workspace/voice', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/voice');
    expect(
      result!.mapping.extractParams(
        result!.segments,
        undefined,
        'GET',
        new URLSearchParams(),
      ),
    ).toEqual({});
    expect(
      result!.mapping.extractParams(
        result!.segments,
        undefined,
        'GET',
        new URLSearchParams('includeModels=false'),
      ),
    ).toEqual({ includeModels: false });
  });

  it('POST /workspace/voice maps to _qwen/workspace/voice/set', () => {
    const body = {
      enabled: true,
      mode: 'tap',
      language: 'english',
      voiceModel: 'qwen3-asr-flash',
    };
    const result = matchRoute('/workspace/voice', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/voice/set');
    expect(result!.mapping.extractParams(result!.segments, body, 'POST')).toBe(
      body,
    );
  });

  it('POST /workspace/setup-github maps to _qwen/workspace/setup-github', () => {
    const body = { consent: true };
    const result = matchRoute('/workspace/setup-github', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/setup-github');
    expect(result!.mapping.extractParams(result!.segments, body, 'POST')).toBe(
      body,
    );
  });

  it('GET /workspace/tools maps to _qwen/workspace/tools', () => {
    const result = matchRoute('/workspace/tools', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/tools');
  });

  it('GET /workspace/memory maps to _qwen/workspace/memory', () => {
    const result = matchRoute('/workspace/memory', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/memory');
  });

  it('POST /workspace/memory maps to _qwen/workspace/memory/write', () => {
    const result = matchRoute('/workspace/memory', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/memory/write');
    const params = result!.mapping.extractParams(
      result!.segments,
      { content: 'hi' },
      'POST',
    );
    expect(params).toEqual({ content: 'hi' });
  });

  it('POST /workspace/memory/remember maps to _qwen/workspace/memory/remember', () => {
    const result = matchRoute('/workspace/memory/remember', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/memory/remember');
    const params = result!.mapping.extractParams(
      result!.segments,
      { content: 'hi', contextMode: 'clean' },
      'POST',
    );
    expect(params).toEqual({ content: 'hi', contextMode: 'clean' });
  });

  it('GET /workspace/memory/remember/:taskId maps to _qwen/workspace/memory/remember/get', () => {
    const result = matchRoute('/workspace/memory/remember/remember%2Fa', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/memory/remember/get');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params).toEqual({ taskId: 'remember/a' });
  });

  it('POST /workspace/memory/forget maps to _qwen/workspace/memory/forget', () => {
    const result = matchRoute('/workspace/memory/forget', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/memory/forget');
    const params = result!.mapping.extractParams(
      result!.segments,
      { query: 'old preference' },
      'POST',
    );
    expect(params).toEqual({ query: 'old preference' });
  });

  it('GET /workspace/memory/forget/:taskId maps to _qwen/workspace/memory/forget/get', () => {
    const result = matchRoute('/workspace/memory/forget/forget%2Fa', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/memory/forget/get');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params).toEqual({ taskId: 'forget/a' });
  });

  it('POST /workspace/memory/dream maps to _qwen/workspace/memory/dream', () => {
    const result = matchRoute('/workspace/memory/dream', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/memory/dream');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'POST',
    );
    expect(params).toEqual({});
  });

  it('GET /workspace/memory/dream/:taskId maps to _qwen/workspace/memory/dream/get', () => {
    const result = matchRoute('/workspace/memory/dream/dream%2Fa', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/memory/dream/get');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params).toEqual({ taskId: 'dream/a' });
  });

  it('GET /workspace/agents maps to _qwen/workspace/agents/list', () => {
    const result = matchRoute('/workspace/agents', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/agents/list');
  });

  it('POST /workspace/agents maps to _qwen/workspace/agents/create', () => {
    const result = matchRoute('/workspace/agents', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/agents/create');
  });

  it('GET /workspace/agents/:agentType maps to _qwen/workspace/agents/get', () => {
    const result = matchRoute('/workspace/agents/coder', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/agents/get');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params).toEqual({ agentType: 'coder' });
  });

  it('DELETE /workspace/agents/:agentType maps to _qwen/workspace/agents/delete', () => {
    const result = matchRoute('/workspace/agents/coder', 'DELETE');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/agents/delete');
    const params = result!.mapping.extractParams(
      result!.segments,
      { scope: 'workspace' },
      'DELETE',
    );
    expect(params).toEqual({ agentType: 'coder', scope: 'workspace' });
  });

  it('GET /workspace/mcp/:server/tools maps to _qwen/workspace/mcp/tools', () => {
    const result = matchRoute('/workspace/mcp/fs/tools', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/mcp/tools');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params).toEqual({ serverName: 'fs' });
  });

  it('GET /workspace/mcp/:server/resources maps to _qwen/workspace/mcp/resources', () => {
    const result = matchRoute('/workspace/mcp/fs/resources', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/mcp/resources');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params).toEqual({ serverName: 'fs' });
  });

  it('POST /workspace/mcp/servers maps to _qwen/workspace/mcp/servers/add', () => {
    const result = matchRoute('/workspace/mcp/servers', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/mcp/servers/add');
    const params = result!.mapping.extractParams(
      result!.segments,
      { name: 'test', config: {} },
      'POST',
    );
    expect(params).toEqual({ name: 'test', config: {} });
  });

  it('DELETE /workspace/mcp/servers/:name maps to _qwen/workspace/mcp/servers/remove', () => {
    const result = matchRoute('/workspace/mcp/servers/test', 'DELETE');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/mcp/servers/remove');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'DELETE',
    );
    expect(params).toEqual({ name: 'test' });
  });

  it('POST /workspace/set-tool-enabled maps to _qwen/workspace/set_tool_enabled', () => {
    const result = matchRoute('/workspace/set-tool-enabled', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/set_tool_enabled');
  });

  it('POST /workspace/mcp/:server/restart maps to _qwen/workspace/restart_mcp_server', () => {
    const result = matchRoute('/workspace/mcp/fs/restart', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/restart_mcp_server');
    const params = result!.mapping.extractParams(
      result!.segments,
      { entryIndex: 0 },
      'POST',
    );
    expect(params).toEqual({ serverName: 'fs', entryIndex: 0 });
  });

  it('GET /workspace/auth/status maps to _qwen/workspace/auth/status', () => {
    const result = matchRoute('/workspace/auth/status', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/auth/status');
  });

  it('POST /workspace/auth/device-flow maps to _qwen/workspace/auth/device_flow/start', () => {
    const result = matchRoute('/workspace/auth/device-flow', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe(
      '_qwen/workspace/auth/device_flow/start',
    );
  });

  it('GET /workspace/auth/device-flow/:id maps to _qwen/workspace/auth/device_flow/get', () => {
    const result = matchRoute('/workspace/auth/device-flow/flow-1', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/workspace/auth/device_flow/get');
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params).toEqual({ id: 'flow-1' });
  });

  it('DELETE /workspace/auth/device-flow/:id maps to _qwen/workspace/auth/device_flow/cancel', () => {
    const result = matchRoute('/workspace/auth/device-flow/flow-1', 'DELETE');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe(
      '_qwen/workspace/auth/device_flow/cancel',
    );
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'DELETE',
    );
    expect(params).toEqual({ id: 'flow-1' });
  });

  // ---- File system routes -----------------------------------------------

  it('GET /file maps to _qwen/file/read', () => {
    const result = matchRoute('/file', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/file/read');
  });

  it('GET /file/ (trailing slash) maps to _qwen/file/read', () => {
    const result = matchRoute('/file/', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/file/read');
  });

  it('GET /file/bytes maps to _qwen/file/read_bytes', () => {
    const result = matchRoute('/file/bytes', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/file/read_bytes');
  });

  it('GET /stat maps to _qwen/file/stat', () => {
    const result = matchRoute('/stat', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/file/stat');
  });

  it('GET /list maps to _qwen/file/list', () => {
    const result = matchRoute('/list', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/file/list');
  });

  it('GET /glob maps to _qwen/file/glob', () => {
    const result = matchRoute('/glob', 'GET');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/file/glob');
  });

  it('POST /file/write maps to _qwen/file/write', () => {
    const result = matchRoute('/file/write', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/file/write');
    const params = result!.mapping.extractParams(
      result!.segments,
      { path: '/a.txt', content: 'hi' },
      'POST',
    );
    expect(params).toEqual({ path: '/a.txt', content: 'hi' });
  });

  it('POST /file/edit maps to _qwen/file/edit', () => {
    const result = matchRoute('/file/edit', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/file/edit');
    const params = result!.mapping.extractParams(
      result!.segments,
      { path: '/b.txt', oldText: 'a', newText: 'b' },
      'POST',
    );
    expect(params).toEqual({ path: '/b.txt', oldText: 'a', newText: 'b' });
  });

  // ---- Bulk session operations -------------------------------------------

  it('POST /sessions/delete maps to _qwen/sessions/delete', () => {
    const result = matchRoute('/sessions/delete', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/sessions/delete');
    const params = result!.mapping.extractParams(
      result!.segments,
      { sessionIds: ['a', 'b'] },
      'POST',
    );
    expect(params).toEqual({ sessionIds: ['a', 'b'] });
  });

  it('POST /sessions/archive maps to _qwen/sessions/archive', () => {
    const result = matchRoute('/sessions/archive', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/sessions/archive');
    expect(
      result!.mapping.extractParams([], { sessionIds: ['s-1'] }, 'POST'),
    ).toEqual({ sessionIds: ['s-1'] });
  });

  it('POST /sessions/unarchive maps to _qwen/sessions/unarchive', () => {
    const result = matchRoute('/sessions/unarchive', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.method).toBe('_qwen/sessions/unarchive');
  });

  // ---- Removed routes (no dispatcher handler) ----------------------------

  it('returns null for removed route /session/:id/approval-mode', () => {
    expect(matchRoute('/session/s12/approval-mode', 'POST')).toBeNull();
  });

  it('keeps rewind routes off ACP so strict REST auth cannot be bypassed', () => {
    expect(matchRoute('/session/s12/rewind/snapshots', 'GET')).toBeNull();
    expect(matchRoute('/session/s12/rewind', 'POST')).toBeNull();
  });

  // ---- Unknown/unmatched routes ---------------------------------------

  it('returns null for unknown path', () => {
    expect(matchRoute('/unknown/path', 'GET')).toBeNull();
  });

  it('returns null for wrong HTTP method on known path', () => {
    // /session is POST-only
    expect(matchRoute('/session', 'GET')).toBeNull();
    // /capabilities is GET-only
    expect(matchRoute('/capabilities', 'POST')).toBeNull();
  });

  it('returns null for empty path', () => {
    expect(matchRoute('', 'GET')).toBeNull();
  });

  // ---- URL-encoded path segments --------------------------------------

  it('decodes URL-encoded sessionId from path', () => {
    const result = matchRoute('/session/has%20space/prompt', 'POST');
    expect(result).not.toBeNull();
    expect(result!.segments[0]).toBe('has space');
  });
});

// ---------------------------------------------------------------------------
// Query-backed routes coerce searchParams into typed JSON-RPC params
// ---------------------------------------------------------------------------

describe('acpRouteTable – query param coercion', () => {
  function extract(path: string, method: string) {
    const url = new URL(`http://d${path}`);
    const m = matchRoute(url.pathname, method)!;
    expect(m).not.toBeNull();
    return {
      method: m.mapping.method,
      params: m.mapping.extractParams(
        m.segments,
        undefined,
        method,
        url.searchParams,
      ),
    };
  }

  it('GET /file forwards typed range and cursor params', () => {
    const { method, params } = extract(
      '/file?path=src%2Fa.ts&maxBytes=123&line=4&limit=10&cursor=next%201',
      'GET',
    );
    expect(method).toBe('_qwen/file/read');
    expect(params).toEqual({
      path: 'src/a.ts',
      maxBytes: 123,
      line: 4,
      limit: 10,
      cursor: 'next 1',
    });
    // The daemon requires real numbers — a regression to strings would break it.
    expect(typeof params['maxBytes']).toBe('number');
  });

  it('GET /file omits absent optional params', () => {
    const { params } = extract('/file?path=a.ts', 'GET');
    expect(params).toEqual({ path: 'a.ts' });
  });

  it('GET /file treats an EMPTY numeric param as absent, not 0 (M3BYd)', () => {
    // `?maxBytes=` is present-but-empty; `Number('')` is 0 — must be omitted so
    // the daemon doesn't honor an unintended 0.
    const { params } = extract('/file?path=a.ts&maxBytes=', 'GET');
    expect(params).toEqual({ path: 'a.ts' });
    expect('maxBytes' in params).toBe(false);
  });

  it('GET /file/bytes forwards path + offset/maxBytes as numbers', () => {
    const { method, params } = extract(
      '/file/bytes?path=a.bin&offset=8&maxBytes=64',
      'GET',
    );
    expect(method).toBe('_qwen/file/read_bytes');
    expect(params).toEqual({ path: 'a.bin', offset: 8, maxBytes: 64 });
  });

  it('GET /stat, /list forward path', () => {
    expect(extract('/stat?path=a.ts', 'GET').params).toEqual({ path: 'a.ts' });
    expect(extract('/list?path=dir', 'GET').params).toEqual({ path: 'dir' });
  });

  it('GET /glob forwards pattern', () => {
    expect(extract('/glob?pattern=**%2F*.ts', 'GET').params).toEqual({
      pattern: '**/*.ts',
    });
  });

  it('forwards context inspection keys and a numeric byte budget', () => {
    expect(
      extract(
        '/session/s1/context-usage/item?category=skills&itemKey=a%26b&part=body&maxBytes=2048',
        'GET',
      ),
    ).toEqual({
      method: '_qwen/session/context_usage_item',
      params: {
        sessionId: 's1',
        category: 'skills',
        itemKey: 'a&b',
        part: 'body',
        maxBytes: 2048,
      },
    });
  });

  it.each(['', '&part=0'])(
    'forwards the message revision for item reads%s',
    (part) => {
      expect(
        extract(
          `/session/s1/context-usage/item?category=messages&itemKey=2${part}&snapshotRevision=v1%3A4%3A3%3A120%3A1`,
          'GET',
        ),
      ).toEqual({
        method: '_qwen/session/context_usage_item',
        params: {
          sessionId: 's1',
          category: 'messages',
          itemKey: '2',
          ...(part && { part: '0' }),
          snapshotRevision: 'v1:4:3:120:1',
        },
      });
    },
  );

  it.each([
    ['maxbytes=1024', { maxbytes: '1024' }],
    ['maxBytes=', { maxBytes: '' }],
    ['maxBytes=1e5', { maxBytes: '1e5' }],
    ['maxBytes=1&maxBytes=2', { maxBytes: [1, '2'] }],
    [
      'snapshotRevision=v1&snapshotRevision=v2',
      { snapshotRevision: ['v1', 'v2'] },
    ],
  ])(
    'forwards malformed context item query %s for daemon validation',
    (query, expected) => {
      const { method, params } = extract(
        `/session/s1/context-usage/item?category=messages&itemKey=0&${query}`,
        'GET',
      );
      expect(method).toBe('_qwen/session/context_usage_item');
      expect(params).toMatchObject({
        sessionId: 's1',
        category: 'messages',
        itemKey: '0',
        ...expected,
      });
    },
  );

  it.each([
    '/session/s1/context-usage/item?category=systemPrompt&__proto__=polluted',
    '/session/s1/context-usage/messages?__proto__=polluted',
  ])('rejects the __proto__ query key on %s before ACP dispatch', (path) => {
    expect(() => extract(path, 'GET')).toThrow('Invalid query parameters');
  });

  it('GET context-usage/messages coerces pagination and filter params', () => {
    expect(
      extract(
        '/session/s1/context-usage/messages?offset=10&limit=25&sort=tokens_desc&filter=tool',
        'GET',
      ),
    ).toEqual({
      method: '_qwen/session/context_usage_messages',
      params: {
        sessionId: 's1',
        offset: 10,
        limit: 25,
        sort: 'tokens_desc',
        filter: 'tool',
      },
    });
  });

  it.each([
    ['unknown=1', { unknown: '1' }],
    ['offset=', { offset: '' }],
    ['offset=-1', { offset: '-1' }],
    ['offset=1e2', { offset: '1e2' }],
    ['limit=abc', { limit: 'abc' }],
    ['limit=10&limit=20', { limit: [10, '20'] }],
    ['filter=all&filter=tool', { filter: ['all', 'tool'] }],
  ])(
    'forwards malformed context messages query %s for daemon validation',
    (query, expected) => {
      const { method, params } = extract(
        `/session/s1/context-usage/messages?${query}`,
        'GET',
      );
      expect(method).toBe('_qwen/session/context_usage_messages');
      expect(params).toMatchObject({
        sessionId: 's1',
        ...expected,
      });
    },
  );

  it('GET context-usage coerces detail to the boolean true', () => {
    const { method, params } = extract(
      '/session/s1/context-usage?detail=true',
      'GET',
    );
    expect(method).toBe('_qwen/session/context_usage');
    expect(params).toEqual({ sessionId: 's1', detail: true });
    expect(params['detail']).toBe(true); // not the string 'true'
  });

  it('GET workspace/memory forwards content as the boolean true', () => {
    expect(extract('/workspace/memory?content=true', 'GET')).toEqual({
      method: '_qwen/workspace/memory',
      params: { content: true },
    });
    expect(extract('/workspace/memory', 'GET').params).toEqual({});
  });

  it('GET context-usage without detail omits it (sessionId only)', () => {
    expect(extract('/session/s1/context-usage', 'GET').params).toEqual({
      sessionId: 's1',
    });
  });

  it('GET context-usage with present-but-empty detail (`?detail=`) omits it, not `false`', () => {
    // Mirror the numeric `?maxBytes=` rule: an empty value is "not set", so we
    // must not forward `{ detail: false }` for a param the caller never set.
    const { params } = extract('/session/s1/context-usage?detail=', 'GET');
    expect(params).toEqual({ sessionId: 's1' });
    expect('detail' in params).toBe(false);
  });
});
