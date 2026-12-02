/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { MessageBusType, type Message } from './types.js';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { HookRequestDeadline } from '../hooks/hook-request-deadline.js';

const debugLogger = createDebugLogger('TRUSTED_HOOKS');

export class MessageBus extends EventEmitter {
  constructor(private readonly debug = false) {
    super();
    this.debug = debug;
  }

  private isValidMessage(message: Message): boolean {
    if (!message || !message.type) {
      return false;
    }

    if (
      message.type === MessageBusType.TOOL_CONFIRMATION_REQUEST &&
      !('correlationId' in message)
    ) {
      return false;
    }

    return true;
  }

  private emitMessage(message: Message): void {
    this.emit(message.type, message);
  }

  async publish(message: Message): Promise<void> {
    if (this.debug) {
      debugLogger.debug(`[MESSAGE_BUS] publish: ${safeJsonStringify(message)}`);
    }
    try {
      if (!this.isValidMessage(message)) {
        throw new Error(
          `Invalid message structure: ${safeJsonStringify(message)}`,
        );
      }

      if (message.type === MessageBusType.TOOL_CONFIRMATION_REQUEST) {
        // Allow all tool confirmations by default (policy engine removed)
        this.emitMessage({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId: message.correlationId,
          confirmed: true,
        });
      } else if (message.type === MessageBusType.HOOK_EXECUTION_REQUEST) {
        // Allow all hook executions by default (policy engine removed)
        this.emitMessage(message);
      } else {
        // For all other message types, just emit them
        this.emitMessage(message);
      }
    } catch (error) {
      this.emit('error', error);
    }
  }

  subscribe<T extends Message>(
    type: T['type'],
    listener: (message: T) => void,
  ): void {
    this.on(type, listener);
  }

  unsubscribe<T extends Message>(
    type: T['type'],
    listener: (message: T) => void,
  ): void {
    this.off(type, listener);
  }

  /**
   * Request-response pattern: Publish a message and wait for a correlated response
   * This enables synchronous-style communication over the async MessageBus
   * The correlation ID is generated internally and added to the request
   */
  async request<TRequest extends Message, TResponse extends Message>(
    request: Omit<TRequest, 'correlationId'>,
    responseType: TResponse['type'],
    timeoutMs: number = 60000,
    signal?: AbortSignal,
  ): Promise<TResponse> {
    const correlationId = randomUUID();
    const message: Message = { ...request, correlationId } as TRequest;
    const hookRequest =
      message.type === MessageBusType.HOOK_EXECUTION_REQUEST &&
      responseType === MessageBusType.HOOK_EXECUTION_RESPONSE
        ? message
        : undefined;
    const deadline = hookRequest
      ? new HookRequestDeadline(hookRequest.eventName)
      : undefined;

    return new Promise<TResponse>((resolve, reject) => {
      // Check if already aborted
      if (signal?.aborted) {
        reject(new Error('Request aborted'));
        return;
      }

      const timeoutId = setTimeout(() => {
        try {
          if (hookRequest?.signal?.aborted) {
            reject(new Error('Request aborted'));
            return;
          }
          const output = deadline?.getTimeoutOutput?.();
          if (output) {
            resolve({
              type: MessageBusType.HOOK_EXECUTION_RESPONSE,
              correlationId,
              success: true,
              output: { ...output },
            } as TResponse);
          } else {
            reject(new Error(`Request timed out waiting for ${responseType}`));
          }
        } catch (error) {
          reject(error);
        } finally {
          cleanup();
        }
      }, timeoutMs);

      const cleanup = () => {
        deadline?.close();
        clearTimeout(timeoutId);
        this.unsubscribe(responseType, responseHandler);
        if (signal) {
          signal.removeEventListener('abort', abortHandler);
        }
      };

      const abortHandler = () => {
        cleanup();
        reject(new Error('Request aborted'));
      };

      if (signal) {
        signal.addEventListener('abort', abortHandler, { once: true });
      }

      const responseHandler = (response: TResponse) => {
        // Check if this response matches our request
        if (
          'correlationId' in response &&
          response.correlationId === correlationId
        ) {
          cleanup();
          resolve(response);
        }
      };

      // Subscribe to responses
      this.subscribe<TResponse>(responseType, responseHandler);

      // Publish the request with correlation ID
      if (deadline) {
        HookRequestDeadline.context.run(deadline, () => this.publish(message));
      } else {
        this.publish(message);
      }
    });
  }
}
