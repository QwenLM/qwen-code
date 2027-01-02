/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import { trace, type Span } from '@opentelemetry/api';
import { RequestError } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  AcpChildCapacityExceededError,
  ManagedSessionBranchUnsupportedError,
  McpAuthenticationInProgressError,
  RequestedSessionIdRejectedError,
  SessionNotFoundError,
  SystemOverloadedError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import { SessionExecutionEngineError } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { SessionSourceError } from '@qwen-code/qwen-code-core/services/session-sources.js';
import {
  InvalidSessionTranscriptCursorError,
  InvalidSessionTranscriptTurnAnchorError,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  SessionTranscriptChangedError,
  SessionWriterConflictError,
  SessionWriterLostError,
  SessionWriterUnavailableError,
} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { SessionAttachmentUploadError } from '@qwen-code/acp-bridge/sessionAttachments';
import {
  WorkspaceRuntimeInitializationError,
  WorkspaceRuntimeStillStartingError,
} from '../workspace-runtime-coordinator.js';
import { sendBridgeError } from './error-response.js';
import {
  SessionArtifactLibraryError,
  SessionStorageEntryError,
  SessionIdCaseConflictError,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import { DaemonDrainingError } from './session-archive.js';
import {
  BridgeTimeoutError,
  WorkspaceDrainingError,
} from '../acp-session-bridge.js';
import { StandaloneSessionServiceError } from '../conversations/standalone-session-service.js';
import { ConversationRuntimeOwnershipError } from '../conversations/conversation-runtime-errors.js';

function responseMock(): {
  response: Response;
  set: ReturnType<typeof vi.fn>;
  status: ReturnType<typeof vi.fn>;
  json: ReturnType<typeof vi.fn>;
} {
  const set = vi.fn();
  const status = vi.fn();
  const json = vi.fn();
  const response = { set, status, json };
  set.mockReturnValue(response);
  status.mockReturnValue(response);
  json.mockReturnValue(response);
  return { response: response as unknown as Response, set, status, json };
}

describe('session cd errors', () => {
  it.each(['directory_not_found', 'containment_violation'])(
    'maps %s to a path validation response',
    (errorKind) => {
      const { response, status, json } = responseMock();
      const targetPath = '/outside/workspace';
      sendBridgeError(
        response,
        new RequestError(-32004, 'Invalid working directory', {
          errorKind,
          path: targetPath,
        }),
        { route: 'POST /session/:id/cd', sessionId: 'session-1' },
      );
      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: 'Invalid working directory',
        code: errorKind,
        path: targetPath,
      });
    },
  );

  it.each([
    undefined,
    'POST /session',
    'POST /session/:id/load',
    'POST /session/:id/worktree-reset',
  ])('preserves non-cd containment errors and logging for %s', (route) => {
    const { response, status, json } = responseMock();
    const daemonLog = { error: vi.fn() } as unknown as DaemonLogger;
    const data = {
      errorKind: 'containment_violation',
      path: '/outside/workspace',
    };
    const error = new RequestError(-32004, 'Invalid working directory', data);
    const context = route ? { route, sessionId: 'session-1' } : undefined;

    sendBridgeError(response, error, context, daemonLog);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid working directory',
      code: -32004,
      data,
    });
    expect(daemonLog.error).toHaveBeenCalledWith(
      error.message,
      error,
      context ?? {},
    );
  });
});

describe('artifact library errors', () => {
  it.each([
    'foreign_project',
    'ambiguous_project',
    'unknown_project',
    'non_regular',
  ] as const)('maps %s storage failures explicitly', (reason) => {
    const { response, status, json } = responseMock();
    sendBridgeError(
      response,
      new SessionStorageEntryError('session-1', reason),
    );
    expect(status).toHaveBeenCalledWith(
      reason === 'foreign_project' ? 404 : 409,
    );
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code:
          reason === 'foreign_project'
            ? 'session_not_found'
            : 'session_storage_conflict',
      }),
    );
  });
  it('keeps artifact mutation refusal distinct from resume failures', () => {
    const { response, status, json } = responseMock();
    sendBridgeError(
      response,
      new SessionArtifactLibraryError(
        'session-1',
        'artifact_mutation_requires_managed_authority',
        'Artifact mutation must use its managed session authority.',
      ),
    );
    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      code: 'artifact_mutation_requires_managed_authority',
      error: 'Artifact mutation must use its managed session authority.',
    });
  });
});

describe('message deletion errors', () => {
  it('does not certify a later request as persisted while context recovery is required', () => {
    const { response, status, json } = responseMock();
    sendBridgeError(
      response,
      new RequestError(-32000, 'Reload the session', {
        errorKind: 'session_history_context_unavailable',
      }),
    );
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Reload the session',
      code: 'session_history_context_unavailable',
    });
  });

  it('preserves committed deletion identities in the 503 response', () => {
    const { response, status, json } = responseMock();
    sendBridgeError(
      response,
      new RequestError(-32000, 'Reopen the session', {
        errorKind: 'message_deletion_context_unavailable',
        deletedGroupIds: ['group'],
        deletedPromptIds: ['prompt'],
      }),
    );
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Reopen the session',
      code: 'message_deletion_context_unavailable',
      persisted: true,
      deletedGroupIds: ['group'],
      deletedPromptIds: ['prompt'],
    });
  });

  it('reports invalid stored history separately from invalid selections', () => {
    const { response, status, json } = responseMock();
    sendBridgeError(
      response,
      new RequestError(-32602, 'Invalid history', {
        errorKind: 'message_history_invalid',
      }),
    );
    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid history',
      code: 'message_history_invalid',
    });
  });
});

describe('session attachment upload errors', () => {
  it('records storage failures with their cause without exposing it to clients', () => {
    const { response, status, json } = responseMock();
    const cause = Object.assign(new Error('EACCES: data.csv'), {
      code: 'EACCES',
    });
    const daemonLog = {
      error: vi.fn(),
      warn: vi.fn(),
    } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new SessionAttachmentUploadError(
        500,
        'attachment_upload_storage_failed',
        'Could not store attachment',
        cause,
      ),
      { route: 'POST /session/:id/attachment-uploads/:uploadId/complete' },
      daemonLog,
    );

    expect(daemonLog.error).toHaveBeenCalledWith(
      cause.message,
      cause,
      expect.objectContaining({
        route: 'POST /session/:id/attachment-uploads/:uploadId/complete',
      }),
    );
    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      error: 'Could not store attachment',
      code: 'attachment_upload_storage_failed',
    });
  });

  it('records capacity failures as expected errors', () => {
    const { response, status } = responseMock();
    const daemonLog = {
      error: vi.fn(),
      warn: vi.fn(),
    } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new SessionAttachmentUploadError(
        429,
        'attachment_upload_capacity_exceeded',
        'Attachment upload capacity is exhausted',
      ),
      undefined,
      daemonLog,
    );

    expect(daemonLog.warn).toHaveBeenCalledWith(
      'Attachment upload capacity is exhausted',
      expect.objectContaining({ errorType: 'SessionAttachmentUploadError' }),
    );
    expect(daemonLog.error).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(429);
  });

  it('marks a busy store as retryable', () => {
    const { response, status, json } = responseMock();
    const daemonLog = { error: vi.fn() } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new SessionAttachmentUploadError(
        503,
        'attachment_upload_store_busy',
        'Session attachments are being copied',
      ),
      undefined,
      daemonLog,
    );

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Session attachments are being copied',
      code: 'attachment_upload_store_busy',
      retryable: true,
    });
    expect(daemonLog.error).toHaveBeenCalled();
  });
});

describe('startup errors across bundle boundaries', () => {
  it.each([
    ['invalid_startup_config', 400],
    ['startup_config_rejected', 422],
  ] as const)('maps %s by its stable contract', (code, httpStatus) => {
    const error = Object.assign(new Error('startup rejected'), {
      name: 'SessionStartupConfigError',
      code,
    });
    const { response, status, json } = responseMock();
    sendBridgeError(response, error);
    expect(status).toHaveBeenCalledWith(httpStatus);
    expect(json).toHaveBeenCalledWith({ code, error: 'startup rejected' });
  });
});

describe('workflow parameter errors', () => {
  it('maps request-shaped client_id_required to 403 with only a warning', () => {
    const source = RequestError.invalidParams(
      { errorKind: 'client_id_required' },
      'A session-bound client id is required',
    );
    const { response, status, json } = responseMock();
    const daemonLog = {
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      source,
      {
        route: 'POST /session/:id/tasks/:taskId/workflow-action',
        sessionId: 'session-1',
      },
      daemonLog,
    );

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      error: source.message,
      code: 'client_id_required',
      errorKind: 'client_id_required',
    });
    expect(daemonLog.warn).toHaveBeenCalled();
    expect(daemonLog.error).not.toHaveBeenCalled();
  });

  it.each(['request', 'wire'] as const)(
    'preserves parameter details from a %s error',
    (transport) => {
      const source = RequestError.invalidParams(
        { errorKind: 'workflow_invalid_params' },
        '`sourceRef` must contain non-empty id and revision strings',
      );
      const error: unknown =
        transport === 'request'
          ? source
          : JSON.parse(JSON.stringify(source.toErrorResponse()));
      const { response, status, json } = responseMock();

      sendBridgeError(response, error);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: source.message,
        code: 'workflow_invalid_params',
      });
    },
  );

  it.each([
    'workflow_journal_unavailable',
    'workflow_args_unavailable',
    'workflow_run_live_elsewhere',
  ])('answers %s with 409 and its message', (errorKind) => {
    const source = RequestError.invalidParams(
      { errorKind },
      'Workflow run wf_1234abcd has no journal on disk',
    );
    const { response, status, json } = responseMock();

    sendBridgeError(response, source);

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: source.message,
      code: errorKind,
    });
  });

  it('answers workflow_not_recorded with 503 and its message', () => {
    const source = RequestError.invalidParams(
      { errorKind: 'workflow_not_recorded' },
      'Could not record that workflow run wf_1234abcd is running again',
    );
    const { response, status, json } = responseMock();

    sendBridgeError(response, source);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: source.message,
      code: 'workflow_not_recorded',
    });
  });

  it.each([
    new Error('Unexpected workflow failure'),
    RequestError.invalidParams(undefined, 'Unclassified parameter error'),
    RequestError.internalError(
      { errorKind: 'unknown_workflow_error' },
      'Unexpected workflow failure',
    ),
  ])('keeps unclassified errors as internal failures: %s', (error) => {
    const { response, status, json } = responseMock();
    const daemonLog = { error: vi.fn() } as unknown as DaemonLogger;

    sendBridgeError(response, error, undefined, daemonLog);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ error: error.message }),
    );
  });
});

describe('child capacity errors', () => {
  it.each([false, true])(
    'preserves capacity through runtime wrapper=%s',
    (wrapped) => {
      const capacity = new AcpChildCapacityExceededError(6, 6);
      const { response, status, json, set } = responseMock();
      sendBridgeError(
        response,
        wrapped ? new WorkspaceRuntimeInitializationError(capacity) : capacity,
      );
      expect(status).toHaveBeenCalledWith(503);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: capacity.code,
          maxConcurrentChildren: 6,
          committedAcpChildren: 6,
        }),
      );
      expect(set).not.toHaveBeenCalled();
    },
  );
  it('retains a verified standalone rollback and its capacity cause without Retry-After', () => {
    const capacity = {
      code: 'acp_child_capacity_exhausted' as const,
      maxConcurrentChildren: 1,
      committedAcpChildren: 1,
    };
    const { response, status, json, set } = responseMock();
    sendBridgeError(
      response,
      new StandaloneSessionServiceError(
        'standalone_creation_rolled_back',
        'session-1',
        'rolled back',
        true,
        capacity,
      ),
    );
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'standalone_creation_rolled_back',
        capacity,
        sessionId: 'session-1',
        retryable: true,
      }),
    );
    expect(set).not.toHaveBeenCalled();
  });
});

describe('sendBridgeError session writer errors', () => {
  it.each(['local', 'rpc'] as const)(
    'records %s source failures with request context',
    (transport) => {
      for (const [code, statusCode, level] of [
        ['invalid_source', 400, 'warn'],
        ['source_persistence_unavailable', 503, 'error'],
      ] as const) {
        const { response, status, json } = responseMock();
        const daemonLog = {
          warn: vi.fn(),
          error: vi.fn(),
        } as unknown as DaemonLogger;
        const error =
          transport === 'local'
            ? new SessionSourceError(code, 'Source operation failed')
            : Object.assign(new Error('Source operation failed'), {
                data: { errorKind: code },
              });
        const context = {
          route: 'POST /session/:id/sources',
          sessionId: 'session-1',
        };

        sendBridgeError(response, error, context, daemonLog);

        expect(status).toHaveBeenCalledWith(statusCode);
        expect(json).toHaveBeenCalledWith({
          error: 'Source operation failed',
          code,
        });
        if (level === 'error') {
          expect(daemonLog.error).toHaveBeenCalledWith(
            error.message,
            error,
            context,
          );
        } else {
          expect(daemonLog.warn).toHaveBeenCalledWith(error.message, {
            ...context,
            errorType: error.name,
          });
        }
      }
    },
  );

  it('logs unavailable source persistence to stderr without a daemon logger', () => {
    const { response } = responseMock();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      sendBridgeError(
        response,
        new SessionSourceError(
          'source_persistence_unavailable',
          'Source persistence is unavailable',
        ),
        { route: 'POST /session/:id/sources', sessionId: 'session-1' },
      );
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('POST /session/:id/sources session=session-1'),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('maps concurrent MCP authentication to conflict', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(response, new McpAuthenticationInProgressError());

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: 'Another MCP authentication is already in progress',
      code: 'mcp_authentication_in_progress',
    });
  });

  it('serializes the structured session-closing code', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(
      response,
      new SessionNotFoundError(
        'session-1',
        'The session is closing',
        'session_closing',
      ),
    );

    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith({
      error: 'No session with id "session-1". The session is closing',
      code: 'session_closing',
      sessionId: 'session-1',
    });
  });

  it('maps sealed session maintenance to daemon_draining', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(response, new DaemonDrainingError());

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error:
        'The daemon is draining and no longer accepts session maintenance.',
      code: 'daemon_draining',
      errorKind: 'daemon_draining',
    });
  });

  it('maps session initialization timeouts with the public retry contract', () => {
    const { response, status, json, set } = responseMock();
    const error = new BridgeTimeoutError('newSession', 10_000);

    sendBridgeError(response, error);

    expect(set).toHaveBeenCalledWith('Retry-After', '10');
    expect(status).toHaveBeenCalledWith(504);
    expect(json).toHaveBeenCalledWith({
      error: error.message,
      code: 'init_timeout',
      errorKind: 'init_timeout',
      retryable: true,
      timeoutMs: 10_000,
    });
  });

  it('maps model switch timeouts to pending-safe 504 without retry advice', () => {
    const { response, status, json, set } = responseMock();
    const error = new BridgeTimeoutError('guardedSetSessionModel', 10_000);

    sendBridgeError(response, error);

    expect(set).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(504);
    expect(json).toHaveBeenCalledWith({
      error: error.message,
      code: 'model_switch_timeout',
      errorKind: 'model_switch_timeout',
      timeoutMs: 10_000,
    });
  });

  it('maps a model route change to 409 changed', () => {
    const { response, status, json } = responseMock();
    const error = new RequestError(-32602, 'route changed', {
      errorKind: 'model_route_changed',
    });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: 'route changed',
      code: 'model_route_changed',
      errorKind: 'model_route_changed',
    });
  });

  it('maps channel initialization timeouts without caller context to the reduced contract', () => {
    const { response, status, json, set } = responseMock();
    const error = new BridgeTimeoutError('initialize', 10_000);

    sendBridgeError(response, error);

    expect(set).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(504);
    expect(json).toHaveBeenCalledWith({
      error: error.message,
      code: 'init_timeout',
      errorKind: 'init_timeout',
      phase: 'channel.initialize',
      timeoutMs: 10_000,
    });
  });

  it.each([
    ['conversation_runtime_in_use', true],
    ['conversation_runtime_unavailable', true],
    ['conversation_root_compromised', false],
    ['conversation_runtime_ownership_compromised', false],
  ] as const)(
    'maps Conversations runtime ownership %s to 503',
    (code, retryable) => {
      const { response, status, json } = responseMock();
      const error = new ConversationRuntimeOwnershipError(code, retryable);

      sendBridgeError(response, error);

      expect(status).toHaveBeenCalledWith(503);
      expect(json).toHaveBeenCalledWith({
        error: error.message,
        code,
        retryable,
      });
    },
  );

  it.each([
    ['invalid_request', 400, false],
    ['standalone_session_not_found', 404, false],
    ['session_busy', 409, true],
    ['working_directory_compromised', 409, false],
    ['deletion_recovery_compromised', 409, false],
    ['standalone_session_operation_failed', 500, false],
    ['standalone_creation_rolled_back', 500, true],
    ['standalone_creation_outcome_unknown', 500, false],
    ['transcript_deletion_failed', 500, true],
    ['transcript_deletion_outcome_unknown', 500, false],
    ['working_directory_recovery_failed', 500, true],
  ] as const)(
    'maps standalone service %s to %i',
    (code, expectedStatus, retryable) => {
      const { response, status, json, set } = responseMock();
      const error = new StandaloneSessionServiceError(
        code,
        'session-1',
        'public standalone error',
        retryable,
      );

      sendBridgeError(response, error);

      expect(status).toHaveBeenCalledWith(expectedStatus);
      expect(json).toHaveBeenCalledWith({
        error: 'public standalone error',
        code,
        errorKind: code,
        retryable,
        sessionId: 'session-1',
      });
      expect(set).toHaveBeenCalledTimes(retryable ? 1 : 0);
    },
  );

  it('records 500-class standalone failures with request context', () => {
    const { response } = responseMock();
    const daemonLog = {
      warn: vi.fn(),
    } as unknown as DaemonLogger;
    const error = new StandaloneSessionServiceError(
      'standalone_creation_outcome_unknown',
      'session-1',
      'standalone outcome unknown',
    );

    sendBridgeError(
      response,
      error,
      { route: 'POST /standalone/session', sessionId: 'session-1' },
      daemonLog,
    );

    expect(daemonLog.warn).toHaveBeenCalledWith('standalone outcome unknown', {
      route: 'POST /standalone/session',
      sessionId: 'session-1',
      errorType: 'StandaloneSessionServiceError',
    });
  });

  it('maps case-only persisted conflicts without active/archive guidance', () => {
    const { response, status, json } = responseMock();
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';

    sendBridgeError(response, new SessionIdCaseConflictError(sessionId));

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: `Multiple persisted sessions match "${sessionId}" by case.`,
      code: 'session_conflict',
      sessionId,
    });
  });

  it.each([
    {
      error: new SessionWriterConflictError(),
      status: 409,
      kind: 'session_writer_conflict',
      message: 'This session is already open in another Qwen process.',
    },
    {
      error: new SessionWriterLostError(),
      status: 409,
      kind: 'session_writer_lost',
      message: 'Write ownership for this session was lost.',
    },
    {
      error: new SessionTranscriptChangedError(),
      status: 409,
      kind: 'session_transcript_changed',
      message: 'The session transcript changed outside its active writer.',
    },
    {
      error: new SessionWriterUnavailableError({
        cause: new Error('private lock details'),
      }),
      status: 503,
      kind: 'session_writer_unavailable',
      message: 'Session write ownership could not be verified.',
    },
  ])(
    'maps $kind without exposing diagnostics',
    ({ error, status: expectedStatus, kind, message }) => {
      const { response, status, json } = responseMock();

      sendBridgeError(response, error);

      expect(status).toHaveBeenCalledWith(expectedStatus);
      expect(json).toHaveBeenCalledWith({
        error: message,
        code: kind,
        errorKind: kind,
      });
    },
  );

  it('maps a serialized writer error with the fixed public message', () => {
    const { response, status, json } = responseMock();
    const error = Object.assign(new Error('private lock details'), {
      data: { errorKind: 'session_writer_unavailable' },
    });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Session write ownership could not be verified.',
      code: 'session_writer_unavailable',
      errorKind: 'session_writer_unavailable',
    });
  });

  it('maps a Managed engine rejection to HTTP 409', () => {
    const { response, status, json } = responseMock();
    const error = new RequestError(-32024, 'belongs to managed', {
      errorKind: 'session_execution_engine_unavailable',
    });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error:
        'This session cannot be resumed with the current execution engine.',
      code: 'session_execution_engine_unavailable',
      errorKind: 'session_execution_engine_unavailable',
    });
  });

  it('maps a paired host owner rejection to the same HTTP 409', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(
      response,
      new SessionExecutionEngineError('session-1', 'conflicting owners'),
    );

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error:
        'This session cannot be resumed with the current execution engine.',
      code: 'session_execution_engine_unavailable',
      errorKind: 'session_execution_engine_unavailable',
    });
  });

  it('maps a Managed engine quarantine to HTTP 503 with the reason kept', () => {
    const { response, status, json } = responseMock();
    const error = new RequestError(
      -32024,
      "The Managed engine is quarantined: a Runtime worker's stop could not be proven (3 groups remain).",
      { errorKind: 'managed_engine_quarantined' },
    );

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error:
        "The Managed engine is quarantined: a Runtime worker's stop could not be proven (3 groups remain).",
      code: 'managed_engine_quarantined',
      errorKind: 'managed_engine_quarantined',
    });
  });

  it('answers the service-level quarantine code 503, not the conflict ladder', () => {
    // StandaloneSessionServiceError('managed_engine_quarantined') is how a
    // liftable refusal reaches a daemon route after the bindAndRelease
    // translation; it must satisfy 503=retry-later the same way the raw
    // child refusal does, never fall to the default 409.
    const { response, status, json } = responseMock();
    const error = new StandaloneSessionServiceError(
      'managed_engine_quarantined',
      'session-1',
      'The Managed engine is quarantined while a Runtime worker stop stays unproven; retry once it proves.',
      true,
    );

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error:
        'The Managed engine is quarantined while a Runtime worker stop stays unproven; retry once it proves.',
      code: 'managed_engine_quarantined',
      errorKind: 'managed_engine_quarantined',
      retryable: true,
      sessionId: 'session-1',
    });
  });

  it('logs why an execution engine rejection happened', () => {
    const daemonLog = { warn: vi.fn() } as unknown as DaemonLogger;
    const ctx = { route: 'POST /session/:id/load', sessionId: 'session-1' };

    sendBridgeError(
      responseMock().response,
      new SessionExecutionEngineError('session-1', 'incomplete transcript'),
      ctx,
      daemonLog,
    );
    sendBridgeError(
      responseMock().response,
      new RequestError(-32024, 'belongs to managed', {
        errorKind: 'session_execution_engine_unavailable',
      }),
      ctx,
      daemonLog,
    );

    expect(daemonLog.warn).toHaveBeenNthCalledWith(
      1,
      'Session execution engine for session-1: incomplete transcript.',
      {
        route: 'POST /session/:id/load',
        sessionId: 'session-1',
        errorType: 'SessionExecutionEngineError',
      },
    );
    expect(daemonLog.warn).toHaveBeenNthCalledWith(
      2,
      'belongs to managed',
      expect.objectContaining({ sessionId: 'session-1' }),
    );
  });

  it('maps a Bridge rejection of an invalid requested ID to HTTP 400', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(
      response,
      new RequestedSessionIdRejectedError('invalid_session_id'),
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid params: Requested session ID is invalid',
      code: 'invalid_session_id',
    });
  });

  it('maps a Bridge rejection of a live requested ID to HTTP 409', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(
      response,
      new RequestedSessionIdRejectedError('session_id_conflict', 'session-1'),
    );

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid params: Session session-1 is already live',
      code: 'session_id_conflict',
      sessionId: 'session-1',
      conflict: 'live',
    });
  });

  it('maps an unsupported Managed branch to HTTP 409', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(
      response,
      new ManagedSessionBranchUnsupportedError('session-1'),
    );

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error:
        'Session session-1 runs on the Managed execution engine, which does not support branching',
      code: 'managed_session_branch_unsupported',
      sessionId: 'session-1',
    });
  });

  it('maps invalid transcript cursor and turn anchor errors to 400 and logs structured warn context', () => {
    for (const entry of [
      {
        error: new InvalidSessionTranscriptTurnAnchorError(),
        code: 'invalid_turn_anchor',
        ctx: { anchorMode: 'at_record_id', hasSnapshot: true },
      },
      {
        error: new InvalidSessionTranscriptCursorError(),
        code: 'invalid_transcript_cursor',
        ctx: {
          anchorMode: 'before_record_id',
          direction: 'backward',
          hasSnapshot: false,
        },
      },
    ]) {
      const { response, status, json } = responseMock();
      const daemonLog = {
        warn: vi.fn(),
        error: vi.fn(),
      } as unknown as DaemonLogger;

      const ctx = {
        route: 'GET /session/:id/transcript',
        sessionId: 'session-1',
        ...entry.ctx,
      };
      sendBridgeError(response, entry.error, ctx, daemonLog);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: entry.error.message,
        code: entry.code,
        sessionId: 'session-1',
      });
      expect(daemonLog.warn).toHaveBeenCalledWith(entry.error.message, {
        ...ctx,
        errorType: entry.error.name,
        errorCode: entry.code,
      });
      expect(daemonLog.error).not.toHaveBeenCalled();
    }
  });

  it.each([
    [
      'invalid_turn_anchor',
      'Invalid transcript turn anchor',
      'InvalidSessionTranscriptTurnAnchorError',
    ],
    [
      'invalid_transcript_cursor',
      'Invalid transcript cursor',
      'InvalidSessionTranscriptCursorError',
    ],
    ['invalid_transcript_limit', 'Invalid transcript limit', 'Error'],
  ])(
    'keeps raw %s details out of warnings and traces',
    (errorKind, safeMessage, errorType) => {
      const { response, status, json } = responseMock();
      const daemonLog = {
        warn: vi.fn(),
        error: vi.fn(),
      } as unknown as DaemonLogger;
      const recordException = vi.fn();
      const getSpan = vi.spyOn(trace, 'getSpan').mockReturnValue({
        recordException,
        setAttributes: vi.fn(),
        setStatus: vi.fn(),
      } as unknown as Span);
      const message = 'Transcript boundary not found: private-record-id';
      const ctx = {
        route: 'GET /session/:id/transcript',
        anchorMode:
          errorKind === 'invalid_turn_anchor' ? 'before_record_id' : 'cursor',
      };
      try {
        for (const error of [
          new RequestError(-32602, message, { errorKind }),
          { message, data: { errorKind } },
        ]) {
          sendBridgeError(response, error, ctx, daemonLog);
          expect(status).toHaveBeenCalledWith(400);
          expect(json).toHaveBeenCalledWith({
            error: message,
            code: errorKind,
          });
          expect(daemonLog.warn).toHaveBeenLastCalledWith(safeMessage, {
            ...ctx,
            errorType,
            errorCode: errorKind,
          });
          expect(recordException).toHaveBeenLastCalledWith(
            expect.objectContaining({ name: errorType, message: safeMessage }),
          );
        }
        expect(json).toHaveBeenCalledTimes(2);
        expect(daemonLog.warn).toHaveBeenCalledTimes(2);
        expect(recordException).toHaveBeenCalledTimes(2);
        expect(daemonLog.error).not.toHaveBeenCalled();
      } finally {
        getSpan.mockRestore();
      }
    },
  );

  it('maps an operation the session does not offer to 400', () => {
    const { response, status, json } = responseMock();
    const daemonLog = { error: vi.fn() } as unknown as DaemonLogger;
    const error = Object.assign(
      new Error(
        'Invalid params: A Managed session cannot change its directory.',
      ),
      { data: { errorKind: 'unsupported_operation' } },
    );

    sendBridgeError(
      response,
      error,
      { route: 'POST /session/:id/cd' },
      daemonLog,
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid params: A Managed session cannot change its directory.',
      code: 'unsupported_operation',
    });
    // Not reported as an unexpected bridge failure.
    expect(daemonLog.error).not.toHaveBeenCalled();
  });

  it('maps runtime still starting to 503 with Retry-After', () => {
    const { response, set, status, json } = responseMock();
    const daemonLog = {
      error: vi.fn(),
    } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new WorkspaceRuntimeStillStartingError(),
      { route: 'POST /workspace/runtime/ensure' },
      daemonLog,
    );

    expect(set).toHaveBeenCalledWith('Retry-After', '5');
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Workspace runtime is still starting',
      code: 'runtime_still_starting',
    });
    expect(daemonLog.error).toHaveBeenCalledWith(
      'Workspace runtime is still starting',
      expect.any(WorkspaceRuntimeStillStartingError),
      { route: 'POST /workspace/runtime/ensure' },
    );
  });

  it('logs the cause of runtime initialization failures', () => {
    const { response, set, status, json } = responseMock();
    const cause = new Error('child initialize failed');
    const daemonLog = {
      error: vi.fn(),
    } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new WorkspaceRuntimeInitializationError(cause),
      { route: 'POST /workspace/runtime/ensure' },
      daemonLog,
    );

    expect(daemonLog.error).toHaveBeenCalledWith(
      'child initialize failed',
      cause,
      { route: 'POST /workspace/runtime/ensure' },
    );
    expect(set).toHaveBeenCalledWith('Retry-After', '5');
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Workspace runtime failed to initialize',
      code: 'runtime_initialization_failed',
    });
  });

  it('logs the cause of a runtime failure hidden by workspace draining', () => {
    const { response, set, status, json } = responseMock();
    const cause = new Error('preheat failed');
    const daemonLog = {
      error: vi.fn(),
    } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new WorkspaceDrainingError('/workspace', cause),
      { route: 'POST /workspace/runtime/ensure' },
      daemonLog,
    );

    expect(daemonLog.error).toHaveBeenCalledWith('preheat failed', cause, {
      route: 'POST /workspace/runtime/ensure',
    });
    expect(set).toHaveBeenCalledWith('Retry-After', '5');
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Workspace "/workspace" is being removed',
      code: 'workspace_draining',
      workspaceCwd: '/workspace',
    });
  });

  it('maps an untrusted workspace bridge error to 403', () => {
    const { response, status, json } = responseMock();
    const error = Object.assign(new Error('Workspace is not trusted'), {
      data: { errorKind: 'untrusted_workspace', httpStatus: 403 },
    });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      error: 'Workspace is not trusted',
      code: 'untrusted_workspace',
    });
  });

  it.each([
    {
      kind: 'session_busy',
      message: 'The session is busy.',
      retryable: true,
    },
    {
      kind: 'working_directory_missing',
      message: 'The standalone working directory is missing.',
      retryable: true,
    },
    {
      kind: 'working_directory_compromised',
      message: 'The standalone working directory identity is compromised.',
      retryable: false,
    },
  ] as const)(
    'maps $kind without exposing child error details',
    ({ kind, message, retryable }) => {
      const { response, status, json, set } = responseMock();
      const error = Object.assign(new Error('/private/path leaked'), {
        data: { errorKind: kind, path: '/private/path' },
      });

      sendBridgeError(response, error, { sessionId: 'session-1' });

      expect(status).toHaveBeenCalledWith(409);
      expect(json).toHaveBeenCalledWith({
        error: message,
        code: kind,
        errorKind: kind,
        retryable,
        sessionId: 'session-1',
      });
      expect(set).toHaveBeenCalledTimes(retryable ? 1 : 0);
    },
  );

  it.each([
    ['goal_conflict', 409],
    ['goal_invalid_transition', 409],
    ['goal_persist_failed', 500],
  ] as const)('maps %s to %i', (kind, expectedStatus) => {
    // A persistence failure is not retryable; surfacing it as a 409 sends the
    // client back to re-sync `current` and retry a write that cannot succeed,
    // and the inverse turns an ordinary conflict into a 500.
    const { response, status, json } = responseMock();
    const error = Object.assign(new Error('goal control failed'), {
      data: { errorKind: kind },
    });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(expectedStatus);
    expect(json).toHaveBeenCalledWith({
      error: 'goal control failed',
      code: kind,
    });
  });

  it('forwards the current Goal snapshot on a conflict', () => {
    // The client re-syncs from `current` before retrying; dropping it leaves it
    // retrying against the revision the daemon just rejected.
    const { response, json } = responseMock();
    const current = { v: 2, activity: 'idle', goal: null };
    const error = Object.assign(new Error('goal revision changed'), {
      data: { errorKind: 'goal_conflict', current },
    });

    sendBridgeError(response, error);

    expect(json).toHaveBeenCalledWith({
      error: 'goal revision changed',
      code: 'goal_conflict',
      current,
    });
  });

  it.each([
    ['invalid_session_attachment_reference', 400],
    ['session_attachment_gone', 410],
  ] as const)('maps %s to %i', (code, expectedStatus) => {
    const { response, status, json } = responseMock();
    const error = Object.assign(new Error('media reference failed'), { code });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(expectedStatus);
    expect(json).toHaveBeenCalledWith({
      error: 'media reference failed',
      code,
    });
  });
});

describe('standalone telemetry fidelity', () => {
  it.each([false, true])(
    'preserves stack and exception code for creation=%s',
    (creation) => {
      const original = new StandaloneSessionServiceError(
        creation
          ? 'standalone_creation_rolled_back'
          : 'transcript_deletion_failed',
        '11111111-1111-4111-8111-111111111111',
        'Safe public failure',
        true,
        undefined,
        { cause: new Error('SECRET_CAUSE') },
      );
      original.stack = `${original.name}: ${original.message}\n    at originalThrowSite (service.ts:42:1)`;
      if (creation)
        original.creationDiagnostic = {
          sessionId: original.sessionId!,
          phase: 'spawn_pre_dispatch',
          reason: 'unknown',
          dispatchState: 'not_dispatched',
          cleanupOutcome: 'rolled_back',
        };
      Object.assign(original, { privatePayload: 'SECRET_PAYLOAD' });
      const recordException = vi.fn();
      const span = {
        recordException,
        setAttributes: vi.fn(),
        setStatus: vi.fn(),
      } as unknown as Span;
      const getSpan = vi.spyOn(trace, 'getSpan').mockReturnValue(span);
      try {
        const { response, status } = responseMock();
        sendBridgeError(response, original);
        expect(status).toHaveBeenCalledWith(500);
        expect(recordException).toHaveBeenCalledOnce();
        const recorded = recordException.mock.calls[0][0] as Error & {
          code: string;
        };
        expect(recorded.stack).toBe(original.stack);
        expect(recorded.name).toBe(original.name);
        expect(recorded.code).toBe(original.code);
        if (creation) {
          expect(recorded).not.toBe(original);
          expect(recorded.cause).toBeUndefined();
          expect(JSON.stringify(recorded)).not.toContain('SECRET_');
          expect(original.cause).toBeInstanceOf(Error);
        } else expect(recorded).toBe(original);
      } finally {
        getSpan.mockRestore();
      }
    },
  );

  it('logs the stamped sessionId fallback for SystemOverloadedError without leaking workspaceCwd', () => {
    const { response, set, status, json } = responseMock();
    const warn = vi.fn();
    const daemonLog = { warn } as unknown as DaemonLogger;
    const err = Object.assign(new SystemOverloadedError('cpu_load', 3, 5), {
      operation: 'spawn',
      workspaceCwd: '/work/a',
      sessionId: 'sess-caller-supplied',
    });

    sendBridgeError(response, err, { route: 'POST /session' }, daemonLog);

    expect(set).toHaveBeenCalledWith('Retry-After', '15');
    expect(status).toHaveBeenCalledWith(503);
    const body = json.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body).toMatchObject({
      code: 'system_overloaded',
      reason: 'cpu_load',
      loadRatio: 3,
      eventLoopLagP99Ms: 5,
    });
    expect(body).not.toHaveProperty('workspaceCwd');
    expect(warn).toHaveBeenCalledWith(
      'load admission rejected',
      expect.objectContaining({
        route: 'POST /session',
        sessionId: 'sess-caller-supplied',
        operation: 'spawn',
        workspaceCwd: '/work/a',
        reason: 'cpu_load',
      }),
    );
  });
});
