/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  IncomingMessage,
  RequestListener,
  ServerResponse,
} from 'node:http';
import type {
  Application,
  ErrorRequestHandler,
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from 'express';

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

type AnyHandler = RequestHandler | ErrorRequestHandler;
type HandlerInput = AnyHandler | readonly HandlerInput[];

interface CompiledParamSegment {
  readonly kind: 'literal' | 'param';
  readonly value: string;
}

interface CompiledParamRoute {
  readonly method: string;
  readonly segments: readonly CompiledParamSegment[];
  readonly handlers: readonly AnyHandler[];
}

interface HttpBodyError extends Error {
  status: number;
  statusCode: number;
  type: string;
}

export interface ManagedRuntimeJsonBodyOptions {
  readonly verify?: (
    req: Request,
    res: Response,
    buf: Buffer,
    encoding: string,
  ) => void;
}

function createBodyError(
  status: number,
  type: string,
  message: string,
  syntax = false,
): HttpBodyError {
  const error = (
    syntax ? new SyntaxError(message) : new Error(message)
  ) as HttpBodyError;
  error.status = status;
  error.statusCode = status;
  error.type = type;
  return error;
}

function flattenHandlers(inputs: readonly HandlerInput[]): AnyHandler[] {
  const result: AnyHandler[] = [];
  for (const item of inputs) {
    if (Array.isArray(item)) {
      result.push(...flattenHandlers(item));
    } else if (typeof item === 'function') {
      result.push(item as AnyHandler);
    } else {
      throw new TypeError('Route handler must be a function');
    }
  }
  return result;
}

function unescapeRoutePattern(pattern: string): {
  literal: string;
  hasParams: boolean;
} {
  let literal = '';
  let hasParams = false;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\' && pattern[i + 1] === ':') {
      literal += ':';
      i++;
      continue;
    }
    if (pattern[i] === ':' && (i === 0 || pattern[i - 1] === '/')) {
      hasParams = true;
    }
    literal += pattern[i];
  }
  return { literal, hasParams };
}

function compileParamSegments(pattern: string): CompiledParamSegment[] {
  return pattern.split('/').map((rawSegment) => {
    if (rawSegment.startsWith(':') && rawSegment.length > 1) {
      return { kind: 'param', value: rawSegment.slice(1) };
    }
    return { kind: 'literal', value: rawSegment.replaceAll('\\:', ':') };
  });
}

function matchParamSegments(
  segments: readonly CompiledParamSegment[],
  pathname: string,
): Record<string, string> | 'invalid' | undefined {
  const actual = pathname.split('/');
  if (actual.length !== segments.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const expected = segments[i]!;
    const part = actual[i]!;
    if (expected.kind === 'literal') {
      if (part !== expected.value) return undefined;
    } else {
      if (part.length === 0) return undefined;
      try {
        params[expected.value] = decodeURIComponent(part);
      } catch {
        return 'invalid';
      }
    }
  }
  return params;
}

function parseContentType(header: string | undefined): {
  mediaType: string;
  charset?: string;
} | null {
  if (!header) return null;
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  for (const ch of header) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inQuotes) {
      if (ch === '\\') {
        escaped = true;
        current += ch;
        continue;
      }
      if (ch === '"') inQuotes = false;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === ';') {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (inQuotes || escaped) return null;
  parts.push(current);
  const mediaType = parts[0]?.trim().toLowerCase() ?? '';
  if (!mediaType) return null;
  let charset: string | undefined;
  for (let i = 1; i < parts.length; i++) {
    const param = parts[i]!.trim();
    const eq = param.indexOf('=');
    if (eq <= 0) continue;
    const key = param.slice(0, eq).trim().toLowerCase();
    if (key !== 'charset') continue;
    let value = param.slice(eq + 1).trim();
    if (value.startsWith('"')) {
      if (value.length < 2 || !value.endsWith('"')) return null;
      value = value.slice(1, -1).replace(/\\(.)/g, '$1');
    } else if (
      value.length >= 2 &&
      value.startsWith("'") &&
      value.endsWith("'")
    ) {
      value = value.slice(1, -1);
    }
    charset = value.trim().toLowerCase();
  }
  return { mediaType, charset };
}

function getRequestHeader(
  req: IncomingMessage,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  const value =
    lower === 'referer' || lower === 'referrer'
      ? (req.headers['referer'] ?? req.headers['referrer'])
      : req.headers[lower];
  if (Array.isArray(value)) return value.join(', ');
  return value;
}

function augmentRequest(
  raw: IncomingMessage,
  pathname: string,
  search: string,
  params: Record<string, string>,
): Request {
  const req = raw as unknown as Request & {
    get: (name: string) => string | undefined;
    header: (name: string) => string | undefined;
    is: (...types: string[]) => string | false | null;
    originalUrl: string;
    path: string;
    params: Record<string, string>;
    query: Record<string, string | string[]>;
  };
  req.originalUrl ??= raw.url ?? '';
  req.path = pathname;
  req.params = params;
  if (search.length > 1) {
    const query: Record<string, string | string[]> = {};
    for (const [key, value] of new URLSearchParams(search.slice(1))) {
      const existing = query[key];
      if (existing === undefined) {
        query[key] = value;
      } else if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        query[key] = [existing, value];
      }
    }
    req.query = query;
  } else {
    req.query = {};
  }
  const getHeader = (name: string) => getRequestHeader(raw, name);
  req.get = getHeader as Request['get'];
  req.header = getHeader as Request['header'];
  req.is = ((...types: string[]) => {
    const parsed = parseContentType(getRequestHeader(raw, 'content-type'));
    if (!parsed) return null;
    const flat = types.flat();
    for (const candidate of flat) {
      const normalized = candidate.trim().toLowerCase();
      if (
        normalized === parsed.mediaType ||
        (normalized === 'json' && parsed.mediaType === 'application/json')
      ) {
        return candidate;
      }
    }
    return false;
  }) as Request['is'];
  return req;
}

function augmentResponse(raw: ServerResponse): Response {
  const res = raw as unknown as Response;
  res.status = (code: number) => {
    raw.statusCode = code;
    return res;
  };
  const setHeader = (
    field: string | Record<string, string | number | readonly string[]>,
    value?: string | number | readonly string[],
  ) => {
    if (typeof field === 'string') {
      if (value !== undefined) {
        raw.setHeader(field, value);
      }
    } else {
      for (const [k, v] of Object.entries(field)) {
        raw.setHeader(k, v);
      }
    }
    return res;
  };
  res.set = setHeader as Response['set'];
  res.header = setHeader as Response['header'];
  res.type = (contentType: string) => {
    raw.setHeader(
      'Content-Type',
      contentType === 'json' ? 'application/json' : contentType,
    );
    return res;
  };
  const applyUtf8Charset = () => {
    const currentType = raw.getHeader('Content-Type');
    if (
      typeof currentType === 'string' &&
      !/;\s*charset=/i.test(currentType) &&
      /^(?:application\/json|text\/)/i.test(currentType)
    ) {
      raw.setHeader('Content-Type', `${currentType}; charset=utf-8`);
    }
  };
  res.json = (body: unknown) => {
    const serialized = JSON.stringify(body);
    const payload =
      serialized === undefined
        ? Buffer.alloc(0)
        : Buffer.from(serialized, 'utf8');
    if (!raw.hasHeader('Content-Type')) {
      raw.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    applyUtf8Charset();
    raw.setHeader('Content-Length', payload.byteLength);
    raw.end(payload);
    return res;
  };
  res.send = (body?: unknown) => {
    if (body === undefined || body === null) {
      raw.end();
      return res;
    }
    if (Buffer.isBuffer(body)) {
      if (!raw.hasHeader('Content-Type')) {
        raw.setHeader('Content-Type', 'application/octet-stream');
      }
      applyUtf8Charset();
      raw.setHeader('Content-Length', body.byteLength);
      raw.end(body);
      return res;
    }
    if (typeof body === 'string') {
      if (raw.getHeader('Content-Type') === undefined) {
        raw.setHeader('Content-Type', 'text/html; charset=utf-8');
      }
      applyUtf8Charset();
      const payload = Buffer.from(body, 'utf8');
      raw.setHeader('Content-Length', payload.byteLength);
      raw.end(payload);
      return res;
    }
    return res.json(body);
  };
  return res;
}

/**
 * Native UTF-8 JSON body parser for Managed Runtime worker routes.
 * Matches `express.json({ inflate: false, limit, strict: true, type: 'application/json' })`
 * without pulling Express, `body-parser`, or `iconv-lite` into the worker bundle.
 */
export function createManagedRuntimeJsonBodyMiddleware(
  limit: number,
  options?: ManagedRuntimeJsonBodyOptions,
): RequestHandler {
  return (req, res, next): void => {
    const tagged = req as Request & { _body?: boolean };
    if (tagged._body) {
      next();
      return;
    }
    const contentTypeHeader = getRequestHeader(req, 'content-type');
    const parsedType = parseContentType(contentTypeHeader);
    if (!parsedType || parsedType.mediaType !== 'application/json') {
      next();
      return;
    }
    if (
      parsedType.charset !== undefined &&
      parsedType.charset !== 'utf-8' &&
      parsedType.charset !== 'utf8'
    ) {
      next(
        createBodyError(
          415,
          'charset.unsupported',
          `unsupported charset "${parsedType.charset.toUpperCase()}"`,
        ),
      );
      return;
    }
    const contentEncoding = getRequestHeader(req, 'content-encoding');
    const normalizedEncoding = contentEncoding?.trim().toLowerCase();
    if (normalizedEncoding && normalizedEncoding !== 'identity') {
      next(
        createBodyError(
          415,
          'encoding.unsupported',
          'content encoding unsupported',
        ),
      );
      return;
    }

    const rawLength = getRequestHeader(req, 'content-length');
    const hasTransferEncoding =
      getRequestHeader(req, 'transfer-encoding') !== undefined;
    if (rawLength === undefined && !hasTransferEncoding) {
      next();
      return;
    }

    let expectedLength: number | undefined;
    if (rawLength !== undefined && !hasTransferEncoding) {
      if (!/^\d+$/.test(rawLength.trim())) {
        next(
          createBodyError(
            400,
            'request.size.invalid',
            'invalid content-length header',
          ),
        );
        return;
      }
      expectedLength = Number(rawLength.trim());
      if (expectedLength > limit) {
        res.setHeader('Connection', 'close');
        next(
          createBodyError(413, 'entity.too.large', 'request entity too large'),
        );
        return;
      }
    }

    const chunks: Buffer[] = [];
    const textParts: string[] = [];
    const textDecoder = options?.verify
      ? undefined
      : new TextDecoder('utf-8', { fatal: true });
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      next(error);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += bytes.byteLength;
      if (totalBytes > limit) {
        req.pause();
        res.setHeader('Connection', 'close');
        fail(
          createBodyError(413, 'entity.too.large', 'request entity too large'),
        );
        return;
      }
      if (!textDecoder) {
        chunks.push(bytes);
        return;
      }
      try {
        textParts.push(textDecoder.decode(bytes, { stream: true }));
      } catch {
        req.pause();
        res.setHeader('Connection', 'close');
        fail(
          createBodyError(
            400,
            'entity.parse.failed',
            'Invalid UTF-8 in JSON body',
            true,
          ),
        );
      }
    };

    const onAborted = () => {
      fail(createBodyError(400, 'request.aborted', 'request aborted'));
    };

    const onError = (error: Error) => {
      fail(error);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (expectedLength !== undefined && totalBytes !== expectedLength) {
        next(
          createBodyError(
            400,
            'request.size.invalid',
            'request size did not match content length',
          ),
        );
        return;
      }
      let text: string;
      if (textDecoder) {
        try {
          const tail = textDecoder.decode();
          if (tail) textParts.push(tail);
        } catch {
          next(
            createBodyError(
              400,
              'entity.parse.failed',
              'Invalid UTF-8 in JSON body',
              true,
            ),
          );
          return;
        }
        text = textParts.join('');
        if (text.length === 0) {
          req.body = {};
          tagged._body = true;
          next();
          return;
        }
      } else {
        const bytes =
          chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
        if (options?.verify) {
          try {
            options.verify(req, res, bytes, 'utf8');
          } catch (error) {
            next(error);
            return;
          }
        }
        if (bytes.byteLength === 0) {
          req.body = {};
          tagged._body = true;
          next();
          return;
        }
        try {
          text = UTF8_DECODER.decode(bytes);
        } catch {
          next(
            createBodyError(
              400,
              'entity.parse.failed',
              'Invalid UTF-8 in JSON body',
              true,
            ),
          );
          return;
        }
      }
      const trimmed = text.trimStart();
      if (trimmed.length === 0 || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
        next(
          createBodyError(
            400,
            'entity.parse.failed',
            'Unexpected JSON input',
            true,
          ),
        );
        return;
      }
      try {
        req.body = JSON.parse(text);
        tagged._body = true;
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Invalid JSON body';
        next(createBodyError(400, 'entity.parse.failed', message, true));
        return;
      }
      next();
    };

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
  };
}

/**
 * Lightweight native `node:http` router implementing the narrow Express
 * `Application` subset used by Managed Runtime worker routes, avoiding the
 * Express / `body-parser` / `iconv-lite` / `mime-db` / `qs` startup closure.
 */
export function createManagedRuntimeHttpApp(): Application {
  const exactRoutes = new Map<string, AnyHandler[][]>();
  const paramRoutes: CompiledParamRoute[] = [];
  const globalMiddleware: AnyHandler[] = [];

  const registerRoute = (
    method: string,
    pattern: string,
    rawHandlers: readonly HandlerInput[],
  ): Application => {
    const handlers = flattenHandlers(rawHandlers);
    const { literal, hasParams } = unescapeRoutePattern(pattern);
    if (!hasParams) {
      const key = `${method} ${literal}`;
      const list = exactRoutes.get(key);
      if (list) {
        list.push(handlers);
      } else {
        exactRoutes.set(key, [handlers]);
      }
    } else {
      paramRoutes.push({
        method,
        segments: compileParamSegments(pattern),
        handlers,
      });
    }
    return app;
  };

  const listener: RequestListener = (rawReq, rawRes) => {
    const method = (rawReq.method ?? 'GET').toUpperCase();
    const rawUrl = rawReq.url ?? '/';
    const queryIndex = rawUrl.indexOf('?');
    const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    const search = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);

    const matchedChains: Array<{
      readonly params: Record<string, string>;
      readonly handlers: readonly AnyHandler[];
    }> = [];

    const exact = exactRoutes.get(`${method} ${pathname}`);
    if (exact) {
      for (const handlers of exact) {
        matchedChains.push({ params: {}, handlers });
      }
    }
    for (const route of paramRoutes) {
      if (route.method !== method) continue;
      const params = matchParamSegments(route.segments, pathname);
      if (params === 'invalid') {
        rawRes.statusCode = 400;
        rawRes.end();
        return;
      }
      if (params !== undefined) {
        matchedChains.push({ params, handlers: route.handlers });
      }
    }

    const globalErrorHandlers = globalMiddleware.filter(
      (fn): fn is ErrorRequestHandler => fn.length === 4,
    );
    const chains =
      globalMiddleware.length > 0
        ? [{ params: {}, handlers: globalMiddleware }, ...matchedChains]
        : matchedChains;
    if (chains.length === 0) {
      rawRes.statusCode = 404;
      rawRes.end();
      return;
    }

    const req = augmentRequest(rawReq, pathname, search, {});
    const res = augmentResponse(rawRes);

    const finishError = (currentError: unknown): void => {
      if (rawRes.writableEnded) return;
      if (!rawRes.headersSent) {
        const status =
          typeof currentError === 'object' &&
          currentError !== null &&
          'status' in currentError &&
          typeof (currentError as { status?: unknown }).status === 'number'
            ? (currentError as { status: number }).status
            : 500;
        rawRes.statusCode = status;
        rawRes.end();
      } else {
        rawRes.destroy();
      }
    };

    const runGlobalErrorHandlers = (
      handlerIndex: number,
      currentError: unknown,
    ): void => {
      for (let i = handlerIndex; i < globalErrorHandlers.length; i++) {
        const fn = globalErrorHandlers[i]!;
        let nextCalled = false;
        const next: NextFunction = (nextErr?: unknown) => {
          if (nextCalled) return;
          nextCalled = true;
          if (nextErr !== undefined && nextErr !== 'route') {
            runGlobalErrorHandlers(i + 1, nextErr);
            return;
          }
          if (!rawRes.writableEnded && !rawRes.headersSent) {
            rawRes.statusCode = 404;
            rawRes.end();
          }
        };
        try {
          const ret: unknown = fn(currentError, req, res, next);
          if (ret && typeof (ret as PromiseLike<unknown>).then === 'function') {
            (ret as PromiseLike<unknown>).then(undefined, (err: unknown) => {
              next(err ?? new Error('Route handler rejected.'));
            });
          }
        } catch (err) {
          next(err ?? new Error('Route handler threw.'));
        }
        return;
      }
      finishError(currentError);
    };

    const runPipeline = (
      chainIndex: number,
      handlerIndex: number,
      currentError?: unknown,
      errorFromGlobalChain = false,
    ): void => {
      if (chainIndex < chains.length) {
        const chain = chains[chainIndex]!;
        req.params = chain.params;
        const handlers = chain.handlers;
        for (let i = handlerIndex; i < handlers.length; i++) {
          const fn = handlers[i]!;
          const isErrorHandler = fn.length === 4;
          if (currentError !== undefined && !isErrorHandler) continue;
          if (currentError === undefined && isErrorHandler) continue;

          let nextCalled = false;
          const next: NextFunction = (nextErr?: unknown) => {
            if (nextCalled) return;
            nextCalled = true;
            if (nextErr === 'route') {
              runPipeline(chainIndex + 1, 0, undefined, false);
              return;
            }
            const nextErrorOrigin =
              nextErr === undefined
                ? false
                : errorFromGlobalChain || chainIndex === 0;
            runPipeline(chainIndex, i + 1, nextErr, nextErrorOrigin);
          };

          try {
            const ret: unknown = isErrorHandler
              ? (fn as ErrorRequestHandler)(currentError, req, res, next)
              : (fn as RequestHandler)(req, res, next);
            if (
              ret &&
              typeof (ret as PromiseLike<unknown>).then === 'function'
            ) {
              (ret as PromiseLike<unknown>).then(undefined, (err: unknown) => {
                next(err ?? new Error('Route handler rejected.'));
              });
            }
          } catch (err) {
            next(err ?? new Error('Route handler threw.'));
          }
          return;
        }
        runPipeline(chainIndex + 1, 0, currentError, errorFromGlobalChain);
        return;
      }

      if (rawRes.writableEnded) return;
      if (currentError !== undefined) {
        if (!errorFromGlobalChain && globalErrorHandlers.length > 0) {
          runGlobalErrorHandlers(0, currentError);
          return;
        }
        finishError(currentError);
        return;
      }
      if (!rawRes.headersSent) {
        rawRes.statusCode = 404;
        rawRes.end();
      }
    };

    runPipeline(0, 0, undefined);
  };

  const app = Object.assign(listener, {
    disable: (_setting: string) => app,
    get: (pattern: string, ...handlers: HandlerInput[]) =>
      registerRoute('GET', pattern, handlers),
    post: (pattern: string, ...handlers: HandlerInput[]) =>
      registerRoute('POST', pattern, handlers),
    put: (pattern: string, ...handlers: HandlerInput[]) =>
      registerRoute('PUT', pattern, handlers),
    use: (...args: unknown[]) => {
      if (typeof args[0] === 'string') {
        throw new Error(
          'Managed Runtime HTTP router does not support path-scoped app.use().',
        );
      }
      globalMiddleware.push(
        ...flattenHandlers(args as readonly HandlerInput[]),
      );
      return app;
    },
  }) as unknown as Application;

  return app;
}
