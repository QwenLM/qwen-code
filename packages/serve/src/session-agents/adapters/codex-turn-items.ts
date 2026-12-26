/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentAdapterEvent,
  SessionAgentStep,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';

type Progress = Extract<
  AgentAdapterEvent,
  { type: 'text_delta' | 'thought_delta' | 'step' }
>;
type Json = Record<string, unknown>;

function stepTitle(item: Json): string | undefined {
  switch (item['type']) {
    case 'commandExecution': {
      const command = item['command'];
      const text = Array.isArray(command) ? command.join(' ') : command;
      return typeof text === 'string' && text
        ? `exec_command: ${text}`
        : 'exec_command';
    }
    case 'fileChange': {
      const changes = item['changes'];
      const count = Array.isArray(changes) ? changes.length : 0;
      return `patch_apply: ${count} file${count === 1 ? '' : 's'}`;
    }
    case 'mcpToolCall':
      return typeof item['tool'] === 'string' && item['tool'].trim()
        ? item['tool']
        : 'mcp_tool';
    default:
      return undefined;
  }
}

export class CodexTurnItems {
  private readonly completed = new Set<string>();
  private readonly messages = new Map<string, string>();
  private readonly summaries = new Map<string, Map<number, string>>();
  private readonly running = new Map<string, string>();
  private final?: string;
  private unphased?: string;

  constructor(private readonly emit: (event: Progress) => void) {}

  get answer(): string {
    return this.final ?? this.unphased ?? '';
  }

  handle(method: string, params: Json): void {
    const itemId = params['itemId'];
    const delta = params['delta'];
    if (
      method === 'item/agentMessage/delta' ||
      method === 'item/reasoning/summaryTextDelta'
    ) {
      if (
        typeof itemId !== 'string' ||
        !itemId ||
        this.completed.has(itemId) ||
        typeof delta !== 'string' ||
        !delta
      )
        return;
      if (method === 'item/agentMessage/delta') {
        this.messages.set(itemId, (this.messages.get(itemId) ?? '') + delta);
        this.emit({ type: 'text_delta', text: delta });
      } else {
        const index = params['summaryIndex'] ?? 0;
        if (
          typeof index !== 'number' ||
          !Number.isSafeInteger(index) ||
          index < 0
        )
          return;
        const parts = this.summaries.get(itemId) ?? new Map<number, string>();
        const previous = parts.get(index) ?? '';
        parts.set(index, previous + delta);
        this.summaries.set(itemId, parts);
        this.emit({
          type: 'thought_delta',
          text: !previous && index > 0 ? `\n${delta}` : delta,
        });
      }
      return;
    }
    if (method !== 'item/started' && method !== 'item/completed') return;
    const item = params['item'] as Json | undefined;
    if (!item) return;
    const id = typeof item['id'] === 'string' ? item['id'] : '';
    if (this.completed.has(id)) return;
    const done = method === 'item/completed';
    if (done && id) this.completed.add(id);
    if (item['type'] === 'agentMessage' && done) {
      const text = item['text'];
      if (typeof text !== 'string') return;
      if (item['phase'] === 'final_answer') this.final = text;
      else if (item['phase'] == null) this.unphased = text;
      const previous = this.messages.get(id) ?? '';
      this.messages.delete(id);
      if (text.length > previous.length && text.startsWith(previous))
        this.emit({ type: 'text_delta', text: text.slice(previous.length) });
      return;
    }
    if (item['type'] === 'reasoning' && done) {
      const summary = item['summary'];
      const parts = this.summaries.get(id);
      this.summaries.delete(id);
      if (!Array.isArray(summary)) return;
      summary.forEach((text: unknown, index) => {
        const previous = parts?.get(index) ?? '';
        if (
          typeof text !== 'string' ||
          !text.startsWith(previous) ||
          text.length === previous.length
        )
          return;
        this.emit({
          type: 'thought_delta',
          text:
            (!previous && index > 0 ? '\n' : '') + text.slice(previous.length),
        });
      });
      return;
    }
    if (!id || (!done && this.running.has(id))) return;
    const raw = stepTitle(item);
    if (!raw) return;
    const title =
      this.running.get(id) ?? raw.trim().replace(/\s+/g, ' ').slice(0, 200);
    if (done) this.running.delete(id);
    else this.running.set(id, title);
    const status: SessionAgentStep['status'] = !done
      ? 'running'
      : item['status'] == null || item['status'] === 'completed'
        ? 'completed'
        : 'failed';
    this.emit({ type: 'step', step: { id, title, status } });
  }

  close(): void {
    for (const [id, title] of this.running) {
      this.emit({ type: 'step', step: { id, title, status: 'failed' } });
    }
    this.running.clear();
  }
}
