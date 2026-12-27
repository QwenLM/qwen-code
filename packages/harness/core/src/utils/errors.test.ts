/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  OAuthError,
  UnauthorizedError as McpSdkUnauthorizedError,
} from '@modelcontextprotocol/client';
import {
  collectErrorCodes,
  collectErrorMessages,
  collectErrorNamesAndCodes,
  isAuthenticationError,
  isAbortError,
  isCancellationError,
  UnauthorizedError,
  toFriendlyError,
  BadRequestError,
  ForbiddenError,
  AccountSuspendedError,
  getErrorMessage,
  getErrorType,
  FatalAuthenticationError,
  FatalCancellationError,
  FatalInputError,
  FatalConfigError,
  FatalTurnLimitedError,
  FatalToolExecutionError,
} from './errors.js';

describe('error graph collection', () => {
  it('collects metadata from causes and AggregateError branches', () => {
    const nested = Object.assign(new Error('nested'), {
      name: 'NestedError',
      code: 'ECONNREFUSED',
    });
    const error = new AggregateError(
      [new Error('first'), nested],
      'aggregate',
      { cause: Object.assign(new Error('cause'), { code: 'EAI_AGAIN' }) },
    );

    expect(collectErrorMessages(error)).toEqual([
      'aggregate',
      'cause',
      'first',
      'nested',
    ]);
    expect(collectErrorCodes(error)).toEqual(['EAI_AGAIN', 'ECONNREFUSED']);
    expect(collectErrorNamesAndCodes(error)).toContain('NestedError');
  });
});

describe('getErrorMessage', () => {
  it('should return plain error message', () => {
    expect(getErrorMessage(new Error('plain error'))).toBe('plain error');
  });

  it('should handle non-Error inputs', () => {
    expect(getErrorMessage('string error')).toBe('string error');
    expect(getErrorMessage(123)).toBe('123');
  });

  it('should handle structured HTTP errors via toFriendlyError', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 400,
            message: 'Bad Request Message',
          },
        },
      },
    };
    expect(getErrorMessage(error)).toBe('Bad Request Message');
  });
});

describe('isAbortError', () => {
  it('should return true for AbortError', () => {
    const error = new Error('Aborted');
    error.name = 'AbortError';
    expect(isAbortError(error)).toBe(true);
  });

  it('should return true for DOMException AbortError', () => {
    const error = new DOMException('Aborted', 'AbortError');
    expect(isAbortError(error)).toBe(true);
  });

  it('should return false for other errors', () => {
    expect(isAbortError(new Error('Other error'))).toBe(false);
  });

  it('should return false for non-error objects', () => {
    expect(isAbortError({ name: 'AbortError' })).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
  });
});

describe('isCancellationError', () => {
  it('detects direct and wrapped AbortErrors', () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';

    expect(isCancellationError(abortError)).toBe(true);
    expect(
      isCancellationError(new Error('wrapper', { cause: abortError })),
    ).toBe(true);
  });

  it.each([
    'Operation cancelled by user',
    'Operation canceled by user',
    'request cancelled by user',
    'request canceled by user',
  ])('detects host cancellation message %s', (message) => {
    expect(isCancellationError(new Error(message))).toBe(true);
  });

  it('detects cancellation through an already-aborted signal', () => {
    const controller = new AbortController();
    controller.abort();

    expect(
      isCancellationError(new Error('ordinary failure'), controller.signal),
    ).toBe(true);
  });

  it('does not classify an ordinary error as cancellation', () => {
    expect(isCancellationError(new Error('service unavailable'))).toBe(false);
  });
});

describe('isAuthenticationError', () => {
  it('should detect error with code: 401 property (MCP SDK style)', () => {
    const error = { code: 401, message: 'Unauthorized' };
    expect(isAuthenticationError(error)).toBe(true);
  });

  it('should detect UnauthorizedError instance', () => {
    const error = new UnauthorizedError('Authentication required');
    expect(isAuthenticationError(error)).toBe(true);
  });

  it('recognizes an MCP refresh rejection wrapped in login_required', () => {
    const error = new OAuthError('login_required', 'Sign in again');
    error.cause = new UnauthorizedError('Sign in again');
    expect(isAuthenticationError(error)).toBe(true);
  });

  it('ignores login_required without a local authentication error', () => {
    const error = new OAuthError('login_required', 'Sign in again');
    expect(isAuthenticationError(error)).toBe(false);
  });

  it('ignores a temporary OAuth failure even if its message mentions 401', () => {
    const error = new OAuthError('server_error', 'Refresh failed after 401');
    expect(isAuthenticationError(error)).toBe(false);
  });

  it('should detect an MCP SDK UnauthorizedError by constructor name', () => {
    const SdkUnauthorizedError = class UnauthorizedError extends Error {};
    const error = new SdkUnauthorizedError('Unauthorized');

    expect(error.name).toBe('Error');
    expect(error.constructor.name).toBe('UnauthorizedError');
    expect(isAuthenticationError(error)).toBe(true);
  });

  it('should detect an MCP SDK UnauthorizedError after class-name minification', () => {
    class sW extends McpSdkUnauthorizedError {}
    const error = new sW();

    expect(error.constructor.name).toBe('sW');
    expect(isAuthenticationError(error)).toBe(true);
  });

  it('should not treat a plain Unauthorized message as an authentication error', () => {
    expect(isAuthenticationError(new Error('Unauthorized'))).toBe(false);
  });

  it('should return false for 404 errors', () => {
    const error = { code: 404, message: 'Not Found' };
    expect(isAuthenticationError(error)).toBe(false);
  });

  it('should handle null and undefined gracefully', () => {
    expect(isAuthenticationError(null)).toBe(false);
    expect(isAuthenticationError(undefined)).toBe(false);
  });

  it('should handle non-error objects', () => {
    expect(isAuthenticationError('string error')).toBe(false);
    expect(isAuthenticationError(123)).toBe(false);
    expect(isAuthenticationError({})).toBe(false);
  });

  it('should detect 401 in various message formats', () => {
    expect(isAuthenticationError(new Error('401 Unauthorized'))).toBe(true);
    expect(isAuthenticationError(new Error('HTTP 401'))).toBe(true);
    expect(isAuthenticationError(new Error('Status code: 401'))).toBe(true);
  });
});

describe('toFriendlyError', () => {
  it('should return BadRequestError for 400', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 400,
            message: 'Bad Request',
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(BadRequestError);
    expect((result as BadRequestError).message).toBe('Bad Request');
  });

  it('should return UnauthorizedError for 401', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 401,
            message: 'Unauthorized',
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(UnauthorizedError);
    expect((result as UnauthorizedError).message).toBe('Unauthorized');
  });

  it('should return ForbiddenError for 403', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 403,
            message: 'Forbidden',
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(ForbiddenError);
    expect(result).not.toBeInstanceOf(AccountSuspendedError);
    expect((result as ForbiddenError).message).toBe('Forbidden');
  });

  it('should return AccountSuspendedError for 403 with TOS_VIOLATION reason in details', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 403,
            message:
              'This service has been disabled in this account for violation of Terms of Service.',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'TOS_VIOLATION',
                domain: 'example.googleapis.com',
                metadata: {
                  uiMessage: 'true',
                  appeal_url_link_text: 'Appeal Here',
                  appeal_url: 'https://example.com/appeal',
                },
              },
            ],
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(AccountSuspendedError);
    expect(result).toBeInstanceOf(ForbiddenError);
    const suspended = result as AccountSuspendedError;
    expect(suspended.message).toBe(
      'This service has been disabled in this account for violation of Terms of Service.',
    );
    expect(suspended.appealUrl).toBe('https://example.com/appeal');
    expect(suspended.appealLinkText).toBe('Appeal Here');
  });

  it('should return ForbiddenError for 403 with violation message but no TOS_VIOLATION detail', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 403,
            message:
              'This service has been disabled in this account for violation of Terms of Service.',
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(ForbiddenError);
    expect(result).not.toBeInstanceOf(AccountSuspendedError);
  });

  it('should return ForbiddenError for 403 with non-TOS_VIOLATION detail', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 403,
            message: 'Forbidden',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'ACCESS_DENIED',
                domain: 'googleapis.com',
                metadata: {},
              },
            ],
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(ForbiddenError);
    expect(result).not.toBeInstanceOf(AccountSuspendedError);
  });

  it('should parse stringified JSON data', () => {
    const error = {
      response: {
        data: JSON.stringify({
          error: {
            code: 400,
            message: 'Parsed Message',
          },
        }),
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(BadRequestError);
    expect((result as BadRequestError).message).toBe('Parsed Message');
  });

  it('should return original error if response data is undefined', () => {
    const error = {
      response: {
        data: undefined,
      },
    };
    expect(toFriendlyError(error)).toBe(error);
  });

  it('should return original error if error object is missing in data', () => {
    const error = {
      response: {
        data: {
          somethingElse: 'value',
        },
      },
    };
    expect(toFriendlyError(error)).toBe(error);
  });

  it('should return original error if error code or message is missing', () => {
    const errorNoCode = {
      response: {
        data: {
          error: {
            message: 'No Code',
          },
        },
      },
    };
    expect(toFriendlyError(errorNoCode)).toBe(errorNoCode);

    const errorNoMessage = {
      response: {
        data: {
          error: {
            code: 400,
          },
        },
      },
    };
    expect(toFriendlyError(errorNoMessage)).toBe(errorNoMessage);
  });

  it('should return original error for unknown codes', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 500,
            message: 'Internal Server Error',
          },
        },
      },
    };
    expect(toFriendlyError(error)).toBe(error);
  });

  it('should return original error if not a Gaxios error object', () => {
    const error = new Error('Regular Error');
    expect(toFriendlyError(error)).toBe(error);
  });
});

describe('getErrorType', () => {
  it('should return error name for standard errors', () => {
    expect(getErrorType(new Error('test'))).toBe('Error');
    expect(getErrorType(new TypeError('test'))).toBe('TypeError');
    expect(getErrorType(new SyntaxError('test'))).toBe('SyntaxError');
  });

  it('should return constructor name for custom errors', () => {
    expect(getErrorType(new FatalAuthenticationError('test'))).toBe(
      'FatalAuthenticationError',
    );
    expect(getErrorType(new FatalInputError('test'))).toBe('FatalInputError');
    expect(getErrorType(new FatalConfigError('test'))).toBe('FatalConfigError');
    expect(getErrorType(new FatalTurnLimitedError('test'))).toBe(
      'FatalTurnLimitedError',
    );
    expect(getErrorType(new FatalToolExecutionError('test'))).toBe(
      'FatalToolExecutionError',
    );
    expect(getErrorType(new FatalCancellationError('test'))).toBe(
      'FatalCancellationError',
    );
    expect(getErrorType(new ForbiddenError('test'))).toBe('ForbiddenError');
    expect(getErrorType(new AccountSuspendedError('test'))).toBe(
      'AccountSuspendedError',
    );
    expect(getErrorType(new UnauthorizedError('test'))).toBe(
      'UnauthorizedError',
    );
    expect(getErrorType(new BadRequestError('test'))).toBe('BadRequestError');
  });

  it('should return "unknown" for non-Error objects', () => {
    expect(getErrorType('string error')).toBe('unknown');
    expect(getErrorType(123)).toBe('unknown');
    expect(getErrorType({})).toBe('unknown');
    expect(getErrorType(null)).toBe('unknown');
    expect(getErrorType(undefined)).toBe('unknown');
  });

  it('should use explicitly set error names', () => {
    class _GaxiosError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'GaxiosError';
      }
    }
    expect(getErrorType(new _GaxiosError('test'))).toBe('GaxiosError');

    class BadRequestError3 extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'BadRequestError';
      }
    }
    expect(getErrorType(new BadRequestError3('test'))).toBe('BadRequestError');

    class _AbortError2 extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'AbortError';
      }
    }
    expect(getErrorType(new _AbortError2('test'))).toBe('AbortError');
  });
});
