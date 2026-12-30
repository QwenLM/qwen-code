/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import { interpolateHeaders, interpolateUrl } from './envInterpolator.js';
import { UrlValidator } from './urlValidator.js';
import { combineAbortSignals } from '../utils/abortController.js';
import { isBlockedAddress, isMetadataAddress } from './ssrfGuard.js';
import { lookup as dnsLookup } from 'dns';
import { HookAbortError, HookTimeoutError } from './hook-errors.js';
import { DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS } from './hook-timeout.js';
import { isBlockingHookOutput, withIf, withOnFailure } from './types.js';
import type {
  HttpHookConfig,
  HookInput,
  HookOutput,
  HookExecutionResult,
  HookEventName,
} from './types.js';

const debugLogger = createDebugLogger('HTTP_HOOK_RUNNER');

/**
 * Maximum output length (10,000 characters as per Qwen Code spec)
 */
const MAX_OUTPUT_LENGTH = 10000;

/**
 * Resolve a hostname and validate that all resolved IPs are not in blocked
 * ranges. This is the core of DNS-level SSRF protection, aligned with
 *
 * NOTE: Node.js native `fetch` does not support a custom `lookup` option
 * (unlike axios). We validate resolved IPs immediately before the fetch
 * call to minimize the rebinding window.
 */
async function validateResolvedHost(
  hostname: string,
  allowPrivateNetworkHosts: boolean = false,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    // The metadata IPs that isMetadataAddress knows stay blocked in every
    // configuration, even when private-network hooks are explicitly allowed.
    if (isMetadataAddress(hostname)) {
      resolve({
        ok: false,
        error: `HTTP hook blocked: ${hostname} is a cloud metadata endpoint`,
      });
      return;
    }

    // If hostname is already an IP literal, validate directly.
    if (!allowPrivateNetworkHosts && isBlockedAddress(hostname)) {
      resolve({
        ok: false,
        error: `HTTP hook blocked: ${hostname} is in a private/link-local range`,
      });
      return;
    }

    // For hostnames, resolve DNS and validate all returned IPs. This runs
    // even when private ranges are allowed, so that a hostname resolving
    // to a metadata endpoint is still caught.
    dnsLookup(hostname, { all: true }, (err, addresses) => {
      if (err) {
        // DNS resolution failure — let the fetch call handle it.
        resolve({ ok: true });
        return;
      }

      for (const addr of addresses) {
        if (isMetadataAddress(addr.address)) {
          resolve({
            ok: false,
            error: `HTTP hook blocked: ${hostname} resolves to ${addr.address} (cloud metadata endpoint)`,
          });
          return;
        }
        if (!allowPrivateNetworkHosts && isBlockedAddress(addr.address)) {
          resolve({
            ok: false,
            error: `HTTP hook blocked: ${hostname} resolves to ${addr.address} (private/link-local). Loopback (127.0.0.1, ::1) is allowed.`,
          });
          return;
        }
      }

      resolve({ ok: true });
    });
  });
}

/**
 * HTTP Hook Runner - executes HTTP hooks by sending POST requests
 */
export class HttpHookRunner {
  private urlValidator: UrlValidator;
  private readonly allowPrivateNetworkHosts: boolean;
  private readonly executedOnceHooks: Set<string> = new Set();

  constructor(
    allowedUrls?: string[],
    allowPrivateNetworkHosts: boolean = false,
  ) {
    this.allowPrivateNetworkHosts = allowPrivateNetworkHosts;
    this.urlValidator = new UrlValidator(allowedUrls, allowPrivateNetworkHosts);
  }

  /**
   * Execute an HTTP hook
   * @param hookConfig HTTP hook configuration
   * @param eventName Event name
   * @param input Hook input
   * @param signal Optional AbortSignal to cancel hook execution
   */
  async execute(
    hookConfig: HttpHookConfig,
    eventName: HookEventName,
    input: HookInput,
    signal?: AbortSignal,
    trackRequest = false,
    requestSignal?: AbortSignal,
  ): Promise<HookExecutionResult> {
    let requestState: NonNullable<HookExecutionResult['httpRequestState']> =
      'not_started';
    const result = await this.executeRequest(
      hookConfig,
      eventName,
      input,
      signal,
      trackRequest
        ? (state) => {
            requestState = state;
          }
        : undefined,
      requestSignal,
    );
    return trackRequest
      ? { ...result, httpRequestState: requestState }
      : result;
  }

  private async executeRequest(
    hookConfig: HttpHookConfig,
    eventName: HookEventName,
    input: HookInput,
    signal?: AbortSignal,
    onRequestState?: (
      state: NonNullable<HookExecutionResult['httpRequestState']>,
    ) => void,
    requestSignal?: AbortSignal,
  ): Promise<HookExecutionResult> {
    const startTime = Date.now();
    const hookId = hookConfig.name || hookConfig.url;

    // Check if already aborted
    if (signal?.aborted) {
      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'cancelled',
        errorType: 'cancelled',
        error: new Error(`HTTP hook execution cancelled (aborted): ${hookId}`),
        duration: 0,
      };
    }

    // Check once flag
    if (hookConfig.once) {
      if (this.hasExecutedOnce(hookConfig, eventName)) {
        debugLogger.debug(
          `Skipping once hook ${hookId} - already executed for ${eventName}`,
        );
        return {
          hookConfig,
          eventName,
          success: true,
          outcome: 'success',
          duration: 0,
          output: { continue: true },
        };
      }
      this.executedOnceHooks.add(this.onceKey(hookConfig, eventName));
    }

    try {
      // Interpolate URL with allowed env vars
      const url = interpolateUrl(
        hookConfig.url,
        hookConfig.allowedEnvVars || [],
      );

      // Validate URL format and whitelist (URL-level check)
      const validation = this.urlValidator.validate(url);
      if (!validation.allowed) {
        return {
          hookConfig,
          eventName,
          success: false,
          outcome: 'non_blocking_error',
          errorType: 'url_validation',
          error: new Error(`URL validation failed: ${validation.reason}`),
          duration: Date.now() - startTime,
        };
      }

      // DNS-level SSRF protection: validate resolved IPs
      // It checks that the hostname resolves to non-private IPs.
      const parsed = new URL(url);
      const hostValidation = await validateResolvedHost(
        parsed.hostname,
        this.allowPrivateNetworkHosts,
      );
      if (signal?.aborted) {
        return {
          hookConfig,
          eventName,
          success: true,
          outcome: 'cancelled',
          errorType: 'cancelled',
          error: new HookAbortError('HTTP hook execution aborted'),
          output: { continue: true },
          duration: Date.now() - startTime,
        };
      }
      if (!hostValidation.ok) {
        return {
          hookConfig,
          eventName,
          success: false,
          outcome: 'non_blocking_error',
          errorType: 'resolved_host_blocked',
          error: new Error(hostValidation.error),
          duration: Date.now() - startTime,
        };
      }

      // Interpolate headers with allowed env vars
      const headers = hookConfig.headers
        ? interpolateHeaders(
            hookConfig.headers,
            hookConfig.allowedEnvVars || [],
          )
        : {};

      // Prepare request body
      const body = JSON.stringify({
        ...input,
        hook_event_name: eventName,
      });

      // Managed requests keep their response channel until timeout or shutdown.
      const timeout = hookConfig.timeout
        ? hookConfig.timeout * 1000
        : DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS * 1000;
      const { signal: combinedSignal, cleanup } = combineAbortSignals(
        [requestSignal ?? signal],
        { timeoutMs: timeout },
      );

      try {
        debugLogger.debug(`Executing HTTP hook: ${hookId} -> ${url}`);

        signal?.throwIfAborted();
        combinedSignal.throwIfAborted();
        onRequestState?.('outcome_unknown');
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...headers,
          },
          body,
          signal: combinedSignal,
          // Never follow redirects: the whitelist and DNS-level SSRF checks
          // above validated only this URL, and a 30x would re-send the hook
          // payload to an unvalidated target. A 3xx response falls into the
          // non-2xx branch below (non-blocking error).
          redirect: 'manual',
        });
        // Per Qwen Code spec: Non-2xx status is a non-blocking error
        // Execution continues, but we log a warning
        if (!response.ok) {
          onRequestState?.('response_received');
          debugLogger.warn(
            `HTTP hook ${hookId} returned non-2xx status ${response.status} (non-blocking)`,
          );
          // `success` stays true so the aggregate treats this as non-blocking;
          // `outcome` and `error` report what actually happened.
          return {
            hookConfig,
            eventName,
            success: true,
            outcome: 'non_blocking_error',
            errorType: 'http_status',
            error: new Error(`HTTP hook returned ${response.status}`),
            output: { continue: true },
            duration: Date.now() - startTime,
          };
        }

        // Parse response
        const output = await this.parseResponse(
          response,
          eventName,
          onRequestState && (() => onRequestState('response_received')),
        );
        const duration = Date.now() - startTime;
        if (output === undefined) {
          return {
            hookConfig,
            eventName,
            success: true,
            outcome: 'non_blocking_error',
            errorType: 'invalid_response',
            error: new Error('HTTP hook response is not valid JSON'),
            output: { continue: true },
            duration,
          };
        }

        debugLogger.debug(
          `HTTP hook ${hookId} completed successfully in ${duration}ms`,
        );

        // `success` stays true even for a deny: callers only read the output
        // of a successful hook, so false here would let the call through.
        return {
          hookConfig,
          eventName,
          success: true,
          outcome: isBlockingHookOutput(eventName, output)
            ? 'blocking'
            : 'success',
          output,
          duration,
        };
      } catch (fetchError) {
        const duration = Date.now() - startTime;

        if (
          combinedSignal.aborted ||
          (signal?.aborted && Object.is(fetchError, signal.reason)) ||
          (fetchError instanceof Error && fetchError.name === 'AbortError')
        ) {
          // Timeout or abort is a non-blocking error per Qwen Code spec.
          const cancelled =
            (requestSignal ?? signal)?.aborted === true ||
            (signal?.aborted === true && !combinedSignal.aborted);
          debugLogger.warn(
            `HTTP hook ${hookId} ${cancelled ? 'was aborted' : `timed out after ${timeout}ms`} (non-blocking)`,
          );
          return {
            hookConfig,
            eventName,
            success: true,
            outcome: cancelled ? 'cancelled' : 'timeout',
            errorType: cancelled ? 'cancelled' : 'timeout',
            error: cancelled
              ? new HookAbortError('HTTP hook execution aborted')
              : new HookTimeoutError(`HTTP hook timed out after ${timeout}ms`),
            output: { continue: true },
            duration,
          };
        }

        // Connection failure is a non-blocking error per Qwen Code spec
        debugLogger.warn(
          `HTTP hook ${hookId} connection failed (non-blocking): ${fetchError instanceof Error ? fetchError.message : String(fetchError)}`,
        );
        return {
          hookConfig,
          eventName,
          success: true,
          outcome: 'non_blocking_error',
          errorType: 'transport_error',
          error:
            fetchError instanceof Error
              ? fetchError
              : new Error(String(fetchError)),
          output: { continue: true },
          duration,
        };
      } finally {
        cleanup();
      }
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      debugLogger.warn(`HTTP hook ${hookId} failed: ${errorMessage}`);

      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'non_blocking_error',
        errorType: 'execution_error',
        error: error instanceof Error ? error : new Error(errorMessage),
        duration,
      };
    }
  }

  /**
   * Parse HTTP response into HookOutput; undefined when a JSON body does not
   * parse.
   */
  private async parseResponse(
    response: Response,
    eventName: HookEventName,
    onBodyReceived?: () => void,
  ): Promise<HookOutput | undefined> {
    const contentType = response.headers.get('content-type') || '';
    // Managed receipts require the body, not just headers. Keep transport
    // failures outside the native malformed-JSON fallback.
    const body = await response.text();
    onBodyReceived?.();

    if (response.status === 204 || response.status === 205) {
      return { continue: true };
    }

    // Try to parse as JSON
    const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType === 'application/json') {
      let json: unknown;
      try {
        json = JSON.parse(body);
      } catch {
        debugLogger.warn('HTTP hook response is not valid JSON');
        return undefined;
      }
      if (json === null || typeof json !== 'object') {
        return { continue: true };
      }
      return this.normalizeOutput(json as Record<string, unknown>, eventName);
    }

    // For plain text responses, add as context (truncated if needed)
    if (body.trim()) {
      return {
        continue: true,
        systemMessage: this.truncateOutput(body.trim()),
      };
    }

    // For empty responses, return success with continue
    return { continue: true };
  }

  /**
   * Truncate output to MAX_OUTPUT_LENGTH characters
   * Per Qwen Code spec: output is capped at 10,000 characters
   */
  private truncateOutput(output: string): string {
    if (output.length <= MAX_OUTPUT_LENGTH) {
      return output;
    }
    const truncated = output.substring(0, MAX_OUTPUT_LENGTH);
    debugLogger.debug(
      `Output truncated from ${output.length} to ${MAX_OUTPUT_LENGTH} characters`,
    );
    return `${truncated}\n... [truncated, ${output.length - MAX_OUTPUT_LENGTH} more characters]`;
  }

  /**
   * Normalize response JSON into HookOutput format
   */
  private normalizeOutput(
    json: Record<string, unknown>,
    eventName: HookEventName,
  ): HookOutput {
    const output: HookOutput = {};

    // Map standard fields
    if ('continue' in json && typeof json['continue'] === 'boolean') {
      output.continue = json['continue'];
    }
    if ('stopReason' in json && typeof json['stopReason'] === 'string') {
      output.stopReason = this.truncateOutput(json['stopReason']);
    }
    if (
      'suppressOutput' in json &&
      typeof json['suppressOutput'] === 'boolean'
    ) {
      output.suppressOutput = json['suppressOutput'];
    }
    if ('systemMessage' in json && typeof json['systemMessage'] === 'string') {
      // Apply output length limit per Qwen Code spec
      output.systemMessage = this.truncateOutput(json['systemMessage']);
    }
    if (typeof json['terminalSequence'] === 'string') {
      output.terminalSequence = json['terminalSequence'];
    }
    if ('decision' in json && typeof json['decision'] === 'string') {
      output.decision = json['decision'] as HookOutput['decision'];
    }
    if ('reason' in json && typeof json['reason'] === 'string') {
      output.reason = this.truncateOutput(json['reason']);
    }

    // Handle hookSpecificOutput
    if (
      'hookSpecificOutput' in json &&
      typeof json['hookSpecificOutput'] === 'object' &&
      json['hookSpecificOutput'] !== null
    ) {
      const hookOutput = json['hookSpecificOutput'] as Record<string, unknown>;
      // Truncate additionalContext if present
      if (
        'additionalContext' in hookOutput &&
        typeof hookOutput['additionalContext'] === 'string'
      ) {
        hookOutput['additionalContext'] = this.truncateOutput(
          hookOutput['additionalContext'],
        );
      }
      output.hookSpecificOutput = hookOutput;
      // Ensure hookEventName is set
      if (!('hookEventName' in output.hookSpecificOutput)) {
        output.hookSpecificOutput['hookEventName'] = eventName;
      }
    }

    return output;
  }

  hasExecutedOnce(config: HttpHookConfig, eventName: HookEventName): boolean {
    return (
      Boolean(config.once) &&
      this.executedOnceHooks.has(this.onceKey(config, eventName))
    );
  }

  private onceKey(config: HttpHookConfig, eventName: HookEventName): string {
    return withIf(
      config,
      withOnFailure(config, `${config.url}:${eventName}`, eventName),
    );
  }

  /**
   * Reset once hooks tracking (useful for testing)
   */
  resetOnceHooks(): void {
    this.executedOnceHooks.clear();
  }

  /**
   * Update allowed URLs
   */
  updateAllowedUrls(allowedUrls: string[]): void {
    // Create new validator with updated patterns
    this.urlValidator = new UrlValidator(
      allowedUrls,
      this.allowPrivateNetworkHosts,
    );
  }
}
