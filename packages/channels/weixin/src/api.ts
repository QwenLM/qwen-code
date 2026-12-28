/**
 * HTTP API wrapper for WeChat iLink Bot API.
 */

import type {
  GetUpdatesReq,
  GetUpdatesResp,
  SendMessageReq,
  GetConfigResp,
  SendTypingReq,
  SendTypingResp,
  BaseInfo,
} from './types.js';
import {
  WEIXIN_API_TIMEOUT_MS,
  WEIXIN_GET_UPDATES_PATH,
  WEIXIN_ILINK_PROTOCOL_VERSION,
  WEIXIN_POLL_TIMED_OUT,
  WEIXIN_SEND_MESSAGE_PATH,
  buildWeixinBaseInfo,
  parseWeixinJsonObject,
} from './weixin-protocol.js';

// ── Error handling ────────────────────────────────────────────────

/** Structured error from WeChat iLink Bot API. */
export class WeixinApiError extends Error {
  /** HTTP status code (0 if network/timeout error). */
  status: number;
  /** API-level return code (ret field in response body). */
  ret?: number;
  /** API-level error code (errcode field in response body). */
  errcode?: number;

  constructor(message: string, status: number, ret?: number, errcode?: number) {
    super(message);
    this.name = 'WeixinApiError';
    this.status = status;
    this.ret = ret;
    this.errcode = errcode;
  }
}

/** Errors that are safe to retry (transient / network). */
function isRetryableError(err: unknown): boolean {
  if (err instanceof WeixinApiError) {
    // Session expired — not retryable (needs re-login)
    if (err.errcode === -14) return false;
    // API-level transient errors (system busy, rate limit)
    if (err.errcode === -1 || err.errcode === 45011) return true;
    // ret field is used by getUploadUrl and other endpoints
    if (err.ret !== undefined && err.ret !== 0) return false;
    // Client errors (4xx except 429) — not retryable
    if (err.status >= 400 && err.status < 500) return err.status === 429;
    // Server errors (5xx) or network errors (status 0) — retryable
    return err.status === 0 || err.status >= 500;
  }
  if (err instanceof TypeError || (err as NodeJS.ErrnoException).code) {
    // Network errors (fetch TypeError, ECONNRESET, ETIMEDOUT, etc.)
    return true;
  }
  return false;
}

/** Exponential backoff retry wrapper. */
async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  maxRetries = 3,
  baseDelayMs = 1000,
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      return await fn(attempt);
    } catch (err: unknown) {
      lastError = err;
      if (attempt > maxRetries || !isRetryableError(err)) {
        throw err;
      }
      const delay = baseDelayMs * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  throw lastError;
}

function buildClientVersion(version: string): number {
  const parts = version.split('.').map((p) => parseInt(p, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

function baseInfo(): BaseInfo {
  return buildWeixinBaseInfo();
}

function randomUin(): string {
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  return btoa(String.fromCharCode(...buf));
}

export function buildHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-WECHAT-UIN': randomUin(),
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': String(
      buildClientVersion(WEIXIN_ILINK_PROTOCOL_VERSION),
    ),
  };
  if (token) {
    headers['AuthorizationType'] = 'ilink_bot_token';
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

export interface WeixinRequestOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

async function post<T>(
  baseUrl: string,
  path: string,
  body: unknown,
  token?: string,
  timeoutMs?: number,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const controller = new AbortController();
  const timeout =
    timeoutMs !== undefined
      ? setTimeout(() => controller.abort(), timeoutMs)
      : undefined;
  const onAbort = () => controller.abort();

  if (signal) {
    if (signal.aborted) {
      if (timeout !== undefined) clearTimeout(timeout);
      controller.abort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  try {
    const resp = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      headers: buildHeaders(token),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!resp.ok) {
      // Try to parse the API error body for ret/errcode/errmsg
      let ret: number | undefined;
      let errcode: number | undefined;
      let errmsg: string | undefined;
      try {
        const errBody: unknown = await resp.json();
        if (errBody && typeof errBody === 'object' && !Array.isArray(errBody)) {
          const rec = errBody as Record<string, unknown>;
          if (typeof rec['ret'] === 'number') ret = rec['ret'];
          if (typeof rec['errcode'] === 'number') errcode = rec['errcode'];
          if (typeof rec['errmsg'] === 'string') errmsg = rec['errmsg'];
        }
      } catch {
        // ignore parse errors — use status-based message
      }
      const message = errmsg
        ? `WeChat API error (HTTP ${resp.status}, ret=${ret}, errcode=${errcode}): ${errmsg}`
        : `WeChat API error (HTTP ${resp.status})`;
      throw new WeixinApiError(message, resp.status, ret, errcode);
    }
    // Read raw response text first so transport/stream interruptions (e.g.
    // TypeError('terminated'), ECONNRESET, AbortError) propagate unwrapped,
    // preserving Legacy retryWithBackoff behavior while managed single-shot
    // callers still classify them as unknown (`definitive: false`).
    const rawBody = await resp.text();
    let parsed: unknown;
    try {
      parsed = parseWeixinJsonObject(rawBody);
    } catch {
      throw new WeixinApiError(
        `WeChat API returned an unreadable response body (HTTP ${resp.status})`,
        resp.status,
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new WeixinApiError(
        `WeChat API returned a non-object JSON response (HTTP ${resp.status})`,
        resp.status,
      );
    }
    return parsed as T;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Single non-retrying POST to `/ilink/bot/getupdates`. Distinguishes a poll
 * timeout (returns an empty response preserving the cursor) from an external
 * caller abort (propagates the AbortError immediately so shutdown never hangs).
 */
export async function getUpdatesOnce(
  baseUrl: string,
  token: string,
  getUpdatesBuf: string,
  options: WeixinRequestOptions = {},
): Promise<GetUpdatesResp> {
  const body: GetUpdatesReq = {
    get_updates_buf: getUpdatesBuf,
    base_info: baseInfo(),
  };
  const timeoutMs = options.timeoutMs ?? WEIXIN_API_TIMEOUT_MS;
  let timedOut = false;
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timeout);
      controller.abort();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  try {
    return await post<GetUpdatesResp>(
      baseUrl,
      WEIXIN_GET_UPDATES_PATH,
      body,
      token,
      undefined,
      controller.signal,
      options.fetchImpl,
    );
  } catch (err: unknown) {
    if (
      timedOut &&
      !options.signal?.aborted &&
      err instanceof Error &&
      err.name === 'AbortError'
    ) {
      const empty: GetUpdatesResp = {
        ret: 0,
        msgs: [],
        get_updates_buf: getUpdatesBuf,
      };
      Object.defineProperty(empty, WEIXIN_POLL_TIMED_OUT, {
        value: true,
        enumerable: false,
      });
      return empty;
    }
    throw err;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

export async function getUpdates(
  baseUrl: string,
  token: string,
  getUpdatesBuf: string,
  timeoutMs = 40000,
  signal?: AbortSignal,
): Promise<GetUpdatesResp> {
  const body: GetUpdatesReq = {
    get_updates_buf: getUpdatesBuf,
    base_info: baseInfo(),
  };
  try {
    return await post<GetUpdatesResp>(
      baseUrl,
      WEIXIN_GET_UPDATES_PATH,
      body,
      token,
      timeoutMs,
      signal,
    );
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf };
    }
    throw err;
  }
}

/**
 * Single non-retrying POST to `/ilink/bot/sendmessage`. Used directly by the
 * managed path (at-most-once semantics forbid blind retries) and wrapped in
 * `retryWithBackoff` by Legacy `sendMessage`.
 */
export async function sendMessageOnce(
  baseUrl: string,
  token: string,
  msg: SendMessageReq['msg'],
  options: WeixinRequestOptions = {},
): Promise<void> {
  const body: SendMessageReq = { msg, base_info: baseInfo() };
  const resp = await post<Record<string, unknown>>(
    baseUrl,
    WEIXIN_SEND_MESSAGE_PATH,
    body,
    token,
    options.timeoutMs ?? 40000,
    options.signal,
    options.fetchImpl,
  );
  const ret = resp['ret'];
  const errcode = resp['errcode'];
  const errmsg = typeof resp['errmsg'] === 'string' ? resp['errmsg'] : '';
  const retOk = ret === undefined || ret === 0;
  const errcodeOk = errcode === undefined || errcode === 0;
  if (!retOk || !errcodeOk) {
    throw new WeixinApiError(
      `sendMessage failed: ret=${String(ret)} errcode=${String(errcode)} ${errmsg}`,
      200,
      typeof ret === 'number' ? ret : undefined,
      typeof errcode === 'number' ? errcode : undefined,
    );
  }
}

export async function sendMessage(
  baseUrl: string,
  token: string,
  msg: SendMessageReq['msg'],
): Promise<void> {
  await retryWithBackoff(async (_attempt) => {
    await sendMessageOnce(baseUrl, token, msg);
  });
}

export async function getConfig(
  baseUrl: string,
  token: string,
  userId: string,
  contextToken?: string,
): Promise<GetConfigResp> {
  const body = {
    ilink_user_id: userId,
    context_token: contextToken,
    base_info: baseInfo(),
  };
  return post<GetConfigResp>(
    baseUrl,
    '/ilink/bot/getconfig',
    body,
    token,
    40000,
  );
}

export async function sendTyping(
  baseUrl: string,
  token: string,
  req: Omit<SendTypingReq, 'base_info'>,
): Promise<SendTypingResp> {
  const body: SendTypingReq = { ...req, base_info: baseInfo() };
  return post<SendTypingResp>(
    baseUrl,
    '/ilink/bot/sendtyping',
    body,
    token,
    40000,
  );
}

interface GetUploadUrlReq {
  filekey: string;
  media_type: number;
  to_user_id: string;
  rawsize: number;
  rawfilemd5: string;
  filesize: number;
  no_need_thumb: boolean;
  aeskey: string;
  base_info: BaseInfo;
}

interface GetUploadUrlResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  upload_full_url?: string;
  upload_param?: string;
  thumb_upload_param?: string;
}

/**
 * Request an upload URL and CDN credentials for media.
 * @param aeskeyHex 16-byte AES key as 32-char hex string (e.g. "00112233445566778899aabbccddeeff")
 * @returns Either the full CDN upload URL or the upload_param string
 */
export async function getUploadUrl(
  baseUrl: string,
  token: string,
  toUserId: string,
  filekey: string,
  rawsize: number,
  rawfilemd5: string,
  encryptedSize: number,
  aeskeyHex: string,
): Promise<string> {
  const body: GetUploadUrlReq = {
    filekey,
    media_type: 1,
    to_user_id: toUserId,
    rawsize,
    rawfilemd5,
    filesize: encryptedSize,
    no_need_thumb: true,
    aeskey: aeskeyHex,
    base_info: baseInfo(),
  };

  return retryWithBackoff(async (_attempt) => {
    const resp = await post<GetUploadUrlResp>(
      baseUrl,
      '/ilink/bot/getuploadurl',
      body,
      token,
      40000,
    );

    // Check API-level error first
    if (
      (resp.ret !== undefined && resp.ret !== 0) ||
      (resp.errcode !== undefined && resp.errcode !== 0)
    ) {
      throw new WeixinApiError(
        `getuploadurl failed: ret=${resp.ret} errcode=${resp.errcode ?? '(none)'} errmsg=${resp.errmsg || '(none)'}`,
        200,
        resp.ret,
        resp.errcode,
      );
    }

    // upload_full_url: CDN upload URL with all params embedded
    if (resp.upload_full_url) {
      return resp.upload_full_url;
    }

    // upload_param: CDN upload params only (must construct URL with filekey)
    if (resp.upload_param) {
      return resp.upload_param;
    }

    throw new WeixinApiError(
      `getuploadurl returned no URL: ret=${resp.ret} errcode=${resp.errcode ?? '(none)'} errmsg=${resp.errmsg || '(none)'}`,
      200,
      resp.ret,
      resp.errcode,
    );
  });
}

/** Upload encrypted media to CDN.
 *  If urlOrParam is a full URL, use it directly (host must match).
 *  If it's just a param, construct the URL. */
export async function uploadToCdn(
  urlOrParam: string,
  filekey: string,
  encryptedData: Buffer<ArrayBuffer>,
): Promise<string> {
  const CDN_HOST = 'novac2c.cdn.weixin.qq.com';

  let url: string;
  const lowerUrlOrParam = urlOrParam.toLowerCase();
  if (lowerUrlOrParam.startsWith('https://')) {
    const parsed = new URL(urlOrParam);
    if (parsed.hostname !== CDN_HOST) {
      throw new Error(`CDN upload URL has unexpected host: ${parsed.hostname}`);
    }
    url = urlOrParam;
  } else if (lowerUrlOrParam.startsWith('http://')) {
    throw new Error('CDN upload URL must use HTTPS');
  } else {
    url = `https://${CDN_HOST}/c2c/upload?encrypted_query_param=${encodeURIComponent(urlOrParam)}&filekey=${encodeURIComponent(filekey)}`;
  }

  return retryWithBackoff(async (_attempt) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 40000);

    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: encryptedData,
        signal: controller.signal,
      });
      if (!resp.ok) {
        // Try to extract error details from CDN response
        let cdnErrMsg: string | undefined;
        let cdnRet: number | undefined;
        let cdnErrCode: number | undefined;
        try {
          const errBody = (await resp.json()) as {
            errmsg?: string;
            ret?: number;
            errcode?: number;
          };
          cdnErrMsg = errBody.errmsg;
          cdnRet = errBody.ret;
          cdnErrCode = errBody.errcode;
        } catch {
          // ignore
        }
        throw new WeixinApiError(
          cdnErrMsg
            ? `CDN upload failed: HTTP ${resp.status} — ${cdnErrMsg}`
            : `CDN upload failed: HTTP ${resp.status}`,
          resp.status,
          cdnRet,
          cdnErrCode,
        );
      }
      // Extract x-encrypted-param from response header
      const encryptParam = resp.headers.get('x-encrypted-param');
      if (!encryptParam) {
        throw new WeixinApiError(
          'CDN upload succeeded but missing x-encrypted-param header',
          resp.status,
        );
      }
      return encryptParam;
    } finally {
      clearTimeout(timeout);
    }
  });
}
