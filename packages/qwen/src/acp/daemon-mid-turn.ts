/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type {
  AgentSideConnection,
  ContentBlock,
} from '@agentclientprotocol/sdk';
import type {
  MidTurnInputWaitResult,
  MidTurnQueueDrainResult,
} from '@qwen-code/acp-protocol/child/families/turn-control.js';
import { MID_TURN_QUEUE_DRAIN_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import type { AppPlugin } from '@qwen-code/cli';
import type { ModelInputContentBlock } from '@qwen-code/core';
import { requestDaemon } from './child-protocol.js';

type MidTurnHook = Extract<
  ReturnType<NonNullable<AppPlugin['getHooks']>>[number],
  { type: 'runtime' }
>;

export type MidTurnContent = readonly ModelInputContentBlock[];

/** The kernel's queue of one session. */
export interface MidTurnQueue {
  isLive(sessionId: string): boolean;
  /** Queues the message for the turn that is running. */
  submit(
    sessionId: string,
    uuid: string,
    content: MidTurnContent,
  ): Promise<void>;
  /** Takes back a message the turn has not read; reports it as cancelled. */
  recall(sessionId: string, uuid: string): void;
}

export interface MidTurnEvent {
  kind: string;
  commandUuid?: string;
  state?: string;
  message?: unknown;
}

interface Queued {
  messages: MidTurnContent[];
  /** They travel in the user's own prompt, which must not be recalled. */
  inPrompt: boolean;
}

const REPLY_TIMEOUT_MS = 2_000;
const MAX_TIMEOUTS_IN_A_ROW = 3;

/**
 * Pulls the messages a user queued during a turn from the daemon, after each
 * tool of the main agent, and queues them in the kernel, which reads its queue
 * before the next model request.
 *
 * The daemon forgets a message once it answers, so an answered message is held
 * here until the model gets it: at the next tool, or with the next prompt.
 */
export class DaemonMidTurnPlugin implements AppPlugin {
  readonly apiVersion = 1 as const;
  readonly id = 'qwen-daemon-mid-turn';
  private connection?: Pick<AgentSideConnection, 'extMethod'>;
  private queue?: MidTurnQueue;
  private timeouts = 0;
  private unavailable = false;
  private readonly held = new Map<string, MidTurnContent[]>();
  /** Queued in the kernel and not read yet, by session and message uuid. */
  private readonly queued = new Map<string, Map<string, Queued>>();

  connect(
    connection: Pick<AgentSideConnection, 'extMethod'>,
    queue: MidTurnQueue,
  ): void {
    this.connection = connection;
    this.queue = queue;
  }

  async initialize(): Promise<void> {}

  async dispose(): Promise<void> {}

  getHooks(): readonly MidTurnHook[] {
    return (['PostToolUse', 'PostToolUseFailure'] as const).map((event) => ({
      event,
      type: 'runtime',
      name: this.id,
      // Stays on when the user disables hooks.
      internal: true,
      timeout: (REPLY_TIMEOUT_MS * 2) / 1000,
      action: async (input, options) => {
        // The user writes to the main agent, not to its sub-agents.
        if (input.agent_id !== undefined) return;
        // The kernel reports an interrupted forked skill with a fresh signal.
        // Its turn is over, so the daemon must keep what it holds.
        if ('is_interrupt' in input && input.is_interrupt) return;
        await this.pull(input.session_id, options?.signal);
      },
    }));
  }

  /**
   * Takes what no turn has read, for the prompt that starts the next one. It is
   * held again if that prompt is cancelled before it starts.
   */
  takeHeld(sessionId: string, promptUuid: string): ModelInputContentBlock[] {
    const messages = this.held.get(sessionId) ?? [];
    this.held.delete(sessionId);
    if (messages.length > 0) {
      this.track(sessionId, promptUuid, { messages, inPrompt: true });
    }
    return messages.flat();
  }

  onThreadEvent(sessionId: string, event: MidTurnEvent): void {
    const queued = this.queued.get(sessionId);
    if (!queued) return;
    const message = event.message as
      | { type?: string; command_uuid?: string; state?: string }
      | undefined;
    if (message?.type === 'result' || event.kind === 'turnFailed') {
      // Left in the queue, a message would start a turn that answers no
      // prompt, and the kernel's ACP host drops the output of such a turn.
      for (const [uuid, { inPrompt }] of [...queued]) {
        if (!inPrompt) this.queue!.recall(sessionId, uuid);
      }
      return;
    }
    const lifecycle =
      event.kind === 'commandLifecycle'
        ? { uuid: event.commandUuid, state: event.state }
        : message?.type === 'command_lifecycle'
          ? { uuid: message.command_uuid, state: message.state }
          : undefined;
    if (!lifecycle?.uuid || lifecycle.state === 'queued') return;
    const entry = queued.get(lifecycle.uuid);
    if (!entry) return;
    queued.delete(lifecycle.uuid);
    if (queued.size === 0) this.queued.delete(sessionId);
    if (lifecycle.state === 'cancelled' || lifecycle.state === 'discarded') {
      this.hold(sessionId, entry.messages);
    }
  }

  private async pull(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (!this.connection || !this.queue?.isLive(sessionId) || signal?.aborted) {
      return;
    }
    if (!this.unavailable) await this.request(sessionId, signal);
    // A message that arrives after a cancel waits for the next prompt.
    if (signal?.aborted) return;
    for (const content of this.held.get(sessionId)?.splice(0) ?? []) {
      await this.submit(sessionId, content);
    }
  }

  /** Waits for the answer for a while; a late one is held all the same. */
  private async request(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const answered = requestDaemon(
      this.connection!,
      MID_TURN_QUEUE_DRAIN_METHOD,
      { sessionId },
    ).then(
      (reply) => {
        // Parallel tools can all time out on one slow answer.
        this.timeouts = 0;
        this.unavailable = false;
        this.hold(sessionId, parseReply(reply));
      },
      (error: unknown) => {
        if ((error as { code?: unknown } | undefined)?.code === -32601) {
          this.unavailable = true;
        }
      },
    );
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      answered,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          // A client that never answers must not slow down every tool.
          this.timeouts += 1;
          if (this.timeouts >= MAX_TIMEOUTS_IN_A_ROW) this.unavailable = true;
          resolve();
        }, REPLY_TIMEOUT_MS);
        onAbort = resolve;
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }

  private async submit(
    sessionId: string,
    content: MidTurnContent,
  ): Promise<void> {
    // Always a new uuid: the kernel ignores one it has seen, and a message
    // that was taken back is submitted again.
    const uuid = randomUUID();
    const queued = this.track(sessionId, uuid, {
      messages: [content],
      inPrompt: false,
    });
    try {
      await this.queue!.submit(sessionId, uuid, content);
    } catch {
      if (queued.delete(uuid)) this.hold(sessionId, [content]);
    }
  }

  private track(
    sessionId: string,
    uuid: string,
    entry: Queued,
  ): Map<string, Queued> {
    let queued = this.queued.get(sessionId);
    if (!queued) this.queued.set(sessionId, (queued = new Map()));
    return queued.set(uuid, entry);
  }

  private hold(sessionId: string, messages: MidTurnContent[]): void {
    if (messages.length === 0) return;
    const held = this.held.get(sessionId);
    if (held) held.push(...messages);
    else this.held.set(sessionId, [...messages]);
  }
}

/** Reads `items`, or from an older host the plain `messages`. */
function parseReply(
  reply: MidTurnQueueDrainResult | MidTurnInputWaitResult,
): MidTurnContent[] {
  if (!reply || typeof reply !== 'object') return [];
  const { items, messages } = reply as Partial<MidTurnQueueDrainResult>;
  const contents = Array.isArray(items)
    ? items.map((item: { content?: ContentBlock[] } | null) =>
        (item?.content ?? []).map(toModelBlock),
      )
    : Array.isArray(messages)
      ? messages.map((text) => [textBlock(String(text))])
      : [];
  return contents.filter((content) =>
    content.some((block) => block.type !== 'text' || block.text.trim() !== ''),
  );
}

function toModelBlock(block: ContentBlock): ModelInputContentBlock {
  switch (block.type) {
    case 'text':
      return textBlock(block.text);
    case 'image':
      return {
        type: 'image',
        source: {
          type: 'base64',
          mediaType: block.mimeType,
          data: block.data,
        },
      } as ModelInputContentBlock;
    case 'resource':
      if ('text' in block.resource) {
        return textBlock(`@${block.resource.uri}\n${block.resource.text}`);
      }
      break;
    default:
  }
  return textBlock('[Attachment could not be processed]');
}

function textBlock(text: string): ModelInputContentBlock & { type: 'text' } {
  return { type: 'text', text };
}
