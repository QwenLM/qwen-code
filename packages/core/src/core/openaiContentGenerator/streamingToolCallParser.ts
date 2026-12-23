/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { safeJsonParse } from '../../utils/safeJsonParse.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { parseToolCallArguments } from '../tool-call-arguments.js';

const debugLogger = createDebugLogger('STREAMING_TOOL_CALL_PARSER');
// Matches Unicode whitespace (`\p{White_Space}`, including NEL U+0085) and
// format controls (`\p{Cf}`, including ZWSP U+200B, ZWNJ U+200C, ZWJ U+200D,
// WJ U+2060, BOM U+FEFF) that gateways may emit as keep-alive/padding deltas
// before slot creation or outside JSON structures (depth === 0 && !inString).
const WHITESPACE_LIKE_ONLY = /^[\p{White_Space}\p{Cf}]*$/u;

function isCompleteJsonBuffer(buffer: string, depth: number): boolean {
  if (depth !== 0 || !buffer.trim()) return false;
  try {
    JSON.parse(buffer);
    return true;
  } catch {
    return false;
  }
}

function canRefreshToolName(
  previousId: string | undefined,
  incomingId: string | undefined,
  currentBuffer: string,
  currentDepth: number,
): boolean {
  if (!incomingId) return false;
  return previousId
    ? previousId !== incomingId
    : !isCompleteJsonBuffer(currentBuffer, currentDepth);
}

/**
 * Type definition for the result of parsing a JSON chunk in tool calls
 */
export interface ToolCallParseResult {
  /** Parser index that received this chunk after collision remapping. */
  actualIndex?: number;
  /** Whether the JSON parsing is complete */
  complete: boolean;
  /** The parsed JSON value (only present when complete is true) */
  value?: Record<string, unknown>;
  /** Error information if parsing failed */
  error?: Error;
  /** Whether the JSON was repaired (e.g., auto-closed unclosed strings) */
  repaired?: boolean;
}

/**
 * StreamingToolCallParser - Handles streaming tool call objects with inconsistent chunk formats
 *
 * Problems this parser addresses:
 * - Tool calls arrive with varying chunk shapes (empty strings, partial JSON, complete objects)
 * - Tool calls may lack IDs, names, or have inconsistent indices
 * - Multiple tool calls can be processed simultaneously with interleaved chunks
 * - Index collisions occur when the same index is reused for different tool calls
 * - JSON arguments are fragmented across multiple chunks and need reconstruction
 */
export class StreamingToolCallParser {
  /** Accumulated buffer containing all received chunks for each tool call index */
  private buffers: Map<number, string> = new Map();
  /** Current nesting depth in JSON structure for each tool call index */
  private depths: Map<number, number> = new Map();
  /** Whether we're currently inside a string literal for each tool call index */
  private inStrings: Map<number, boolean> = new Map();
  /** Whether the next character should be treated as escaped for each tool call index */
  private escapes: Map<number, boolean> = new Map();
  /** Metadata for each tool call index */
  private toolCallMeta: Map<
    number,
    { id?: string; name?: string; thoughtSignature?: string }
  > = new Map();
  private namelessToolCallIndices = new Set<number>();
  /** Map from tool call ID to actual index used for storage */
  private idToIndexMap: Map<string, number> = new Map();
  /**
   * Maps a provider index to the actual slot it was remapped to on collision.
   * Two readers consume it: an id that arrives after its name/args adopts the
   * slot, and later id-less continuation chunks at the same provider index are
   * routed to it.
   */
  private pendingIndexRemaps: Map<number, number> = new Map();
  /** Counter for generating new indices when collisions occur */
  private nextAvailableIndex: number = 0;
  private conflictingToolCallIdentity = false;
  private invalidToolCallIndex = false;

  /**
   * Processes a new chunk of tool call data and attempts to parse complete JSON objects
   *
   * Handles the core problems of streaming tool call parsing:
   * - Resolves index collisions when the same index is reused for different tool calls
   * - Routes chunks without IDs to the correct incomplete tool call
   * - Tracks JSON parsing state (depth, string boundaries, escapes) per tool call
   * - Attempts parsing only when JSON structure is complete (depth = 0)
   * - Repairs common issues like unclosed strings
   *
   * @param index - Tool call index from streaming response (may collide with existing calls)
   * @param chunk - String chunk that may be empty, partial JSON, or complete data
   * @param id - Optional tool call ID for collision detection and chunk routing
   * @param name - Optional function name stored as metadata
   * @param thoughtSignature - Optional opaque Gemini thought signature
   * @returns ToolCallParseResult with completion status, parsed value, and repair info
   */
  addChunk(
    index: number,
    chunk: string,
    id?: string,
    name?: string,
    thoughtSignature?: string,
  ): ToolCallParseResult {
    const validName = name?.trim() || undefined;
    const isSignatureOnlyDelta =
      thoughtSignature !== undefined && !id && !validName && chunk.length === 0;
    // Some OpenAI-compatible proxies stamp tool-call chunks with an invalid
    // index (e.g. -1 or a float). An id still identifies the call
    // unambiguously, and an id-less continuation can follow the remap a
    // salvaged opener registered, so route those to a real slot instead of
    // dropping the chunk and failing the whole turn with a malformed tool
    // call (#10689). Without either signal there is no safe routing; keep
    // dropping the chunk and flagging the stream as invalid.
    if (!Number.isSafeInteger(index) || index < 0) {
      const rawIndex = index;
      const knownSlot =
        id !== undefined ? this.idToIndexMap.get(id) : undefined;
      const remappedSlot = this.pendingIndexRemaps.get(rawIndex);
      // A remapped slot is only adoptable by a NEW id while it has not been
      // claimed by one yet — mirrors the pendingIndexRemaps adoption rule
      // below, so a second call reusing the bogus index cannot hijack the
      // first call's slot.
      const remapAdoptable =
        remappedSlot !== undefined &&
        this.toolCallMeta.get(remappedSlot)?.id === undefined;
      const salvageSlot =
        knownSlot !== undefined
          ? knownSlot
          : id !== undefined
            ? remapAdoptable
              ? remappedSlot
              : // This is a NEW call placement, not a continuation: the slot
                // must be strictly unoccupied. findNextAvailableIndex() is
                // written for continuation chunks and can hand back a slot
                // another call is still assembling (no name, no id, or
                // incomplete JSON), which would concatenate two calls'
                // argument fragments into one buffer.
                this.findFirstUnoccupiedIndex()
            : remappedSlot;
      if (salvageSlot === undefined) {
        this.conflictingToolCallIdentity = true;
        this.invalidToolCallIndex = true;
        return {
          complete: false,
          error: new Error(`Invalid tool call index: ${rawIndex}`),
        };
      }
      index = salvageSlot;
      // The id→index registration is deliberately left to the routing logic
      // below, which registers a new id only after deciding it is a new call.
      // Pre-registering here would make a first-seen id look "known", so the
      // replay guard in the body would silently discard its opener (including
      // function.name) if the salvaged slot already held complete JSON.
      this.pendingIndexRemaps.set(rawIndex, salvageSlot);
    }
    if (
      !id &&
      !validName &&
      WHITESPACE_LIKE_ONLY.test(chunk) &&
      thoughtSignature === undefined
    ) {
      const targetIndex = this.pendingIndexRemaps.get(index) ?? index;
      const depth = this.depths.get(targetIndex) ?? 0;
      const inString = this.inStrings.get(targetIndex) ?? false;
      if (chunk.length === 0 || (depth === 0 && !inString)) {
        return { complete: false };
      }
    }

    let actualIndex = index;
    const isKnownId = Boolean(id && this.idToIndexMap.has(id));
    const existingName = this.toolCallMeta.get(index)?.name;
    const isNameOnlyDelta = Boolean(
      validName &&
        chunk.length === 0 &&
        (!existingName || existingName === validName),
    );

    // Handle tool call ID mapping for collision detection
    if (id) {
      // This is the start of a new tool call with an ID
      if (this.idToIndexMap.has(id)) {
        // We've seen this ID before, use the existing mapped index
        actualIndex = this.idToIndexMap.get(id)!;
      } else if (
        this.pendingIndexRemaps.has(index) &&
        !this.toolCallMeta.get(this.pendingIndexRemaps.get(index)!)?.id
      ) {
        // Some providers stream name or arguments before the stable ID. Only
        // adopt the remapped slot while it has not yet been claimed by an id:
        // once it has one, the remap only exists to route later id-less
        // continuation chunks, so a brand-new id must not hijack that slot.
        // The remap is deliberately left in place — the re-registration on the
        // common path below keeps `index -> actualIndex` alive so subsequent
        // id-less continuation chunks at this provider index still resolve here.
        actualIndex = this.pendingIndexRemaps.get(index)!;
        this.idToIndexMap.set(id, actualIndex);
      } else {
        // New tool call ID
        // Check if the requested index is already occupied by a different complete tool call
        if (this.buffers.has(index)) {
          const existingBuffer = this.buffers.get(index)!;
          const existingDepth = this.depths.get(index)!;
          const existingMeta = this.toolCallMeta.get(index);

          if (existingMeta?.id && existingMeta.id !== id) {
            let existingComplete = existingDepth === 0;
            if (existingComplete && existingBuffer.trim()) {
              try {
                JSON.parse(existingBuffer);
              } catch {
                existingComplete = false;
              }
            }
            if (existingComplete) {
              // Relocate to the first strictly unoccupied slot so the new
              // call never lands on another call's buffer.
              actualIndex = this.findFirstUnoccupiedIndex();
              if (!existingMeta.name) {
                this.conflictingToolCallIdentity = true;
              }
            } else {
              this.conflictingToolCallIdentity = true;
            }
          }
        }

        // Map this ID to the actual index we're using
        this.idToIndexMap.set(id, actualIndex);
      }
    } else if (!isNameOnlyDelta) {
      // No ID provided - this is a continuation chunk
      // Try to find which tool call this belongs to based on the index
      // Look for an existing tool call at this index that's not complete
      if (this.pendingIndexRemaps.has(index)) {
        // Keep later argument chunks on the remapped slot until the ID arrives.
        actualIndex = this.pendingIndexRemaps.get(index)!;
        const existingBuffer = this.buffers.get(actualIndex)!;
        const existingDepth = this.depths.get(actualIndex)!;
        if (
          !isSignatureOnlyDelta &&
          existingDepth === 0 &&
          existingBuffer.trim()
        ) {
          try {
            JSON.parse(existingBuffer);
            actualIndex = this.findMostRecentIncompleteIndex();
          } catch {
            // The remapped buffer is still incomplete; append below.
          }
        }
      } else if (this.buffers.has(index)) {
        const existingBuffer = this.buffers.get(index)!;
        const existingDepth = this.depths.get(index)!;

        // If there's an incomplete tool call at this index, continue with it
        if (
          existingDepth > 0 ||
          !existingBuffer.trim() ||
          isSignatureOnlyDelta
        ) {
          actualIndex = index;
        } else {
          // Check if the buffer at this index is complete
          try {
            JSON.parse(existingBuffer);
            // Buffer is complete, this chunk might belong to a different tool call
            // Find the most recent incomplete tool call
            actualIndex = this.findMostRecentIncompleteIndex();
          } catch {
            // Buffer is incomplete, continue with this index
            actualIndex = index;
          }
        }
      }
    }

    // Initialize state for the actual index if not exists
    if (!this.buffers.has(actualIndex)) {
      this.buffers.set(actualIndex, '');
      this.depths.set(actualIndex, 0);
      this.inStrings.set(actualIndex, false);
      this.escapes.set(actualIndex, false);
      this.toolCallMeta.set(actualIndex, {});
    }

    const currentBuffer = this.buffers.get(actualIndex)!;
    const currentDepth = this.depths.get(actualIndex)!;
    const meta = this.toolCallMeta.get(actualIndex)!;
    if (thoughtSignature !== undefined) {
      meta.thoughtSignature = thoughtSignature;
    }
    if (chunk.length === 0 && (id || validName)) {
      const previousId = meta.id;
      if (id) meta.id = id;
      if (
        validName &&
        (!meta.name ||
          (meta.name !== validName &&
            canRefreshToolName(previousId, id, currentBuffer, currentDepth)))
      ) {
        meta.name = validName;
      }
      if (!meta.name && meta.id) {
        this.namelessToolCallIndices.add(actualIndex);
      } else {
        this.namelessToolCallIndices.delete(actualIndex);
      }
      if (actualIndex !== index) {
        this.pendingIndexRemaps.set(index, actualIndex);
      }
      return { actualIndex, complete: false };
    }

    if (isKnownId && currentDepth === 0) {
      if (currentBuffer.trim()) {
        try {
          JSON.parse(currentBuffer);
          debugLogger.debug(
            `Ignoring replay chunk for completed toolCall id=${id}`,
          );
          return { actualIndex, complete: false };
        } catch {
          // Not complete yet; append the incoming chunk below.
        }
      }
    }

    // Update metadata
    const previousId = meta.id;
    if (id) meta.id = id;
    if (validName) {
      if (
        meta.name &&
        meta.name !== validName &&
        !canRefreshToolName(previousId, id, currentBuffer, currentDepth)
      ) {
        this.conflictingToolCallIdentity = true;
      } else {
        meta.name = validName;
      }
    }
    if (actualIndex !== index) {
      this.pendingIndexRemaps.set(index, actualIndex);
    }

    // Get current state for the actual index
    const currentInString = this.inStrings.get(actualIndex)!;
    const currentEscape = this.escapes.get(actualIndex)!;

    // Add chunk to buffer
    const newBuffer = currentBuffer + chunk;
    this.buffers.set(actualIndex, newBuffer);
    if (!meta.name && (meta.id || /\S/.test(newBuffer))) {
      this.namelessToolCallIndices.add(actualIndex);
    } else {
      this.namelessToolCallIndices.delete(actualIndex);
    }

    // Track JSON structure depth - only count brackets/braces outside of strings
    let depth = currentDepth;
    let inString = currentInString;
    let escape = currentEscape;

    for (const char of chunk) {
      if (!inString) {
        if (char === '{' || char === '[') depth++;
        else if (char === '}' || char === ']') depth--;
      }

      // Track string boundaries - toggle inString state on unescaped quotes
      if (char === '"' && !escape) {
        inString = !inString;
      }
      // Track escape sequences - backslash followed by any character is escaped
      escape = char === '\\' && !escape;
    }

    // Update state
    this.depths.set(actualIndex, depth);
    this.inStrings.set(actualIndex, inString);
    this.escapes.set(actualIndex, escape);

    // Attempt parse when we're back at root level (depth 0) and have data
    if (depth === 0 && newBuffer.trim().length > 0) {
      try {
        // Standard JSON parsing attempt
        const parsed = JSON.parse(newBuffer);
        return { actualIndex, complete: true, value: parsed };
      } catch (e) {
        // Intelligent repair: try auto-closing unclosed strings
        if (inString) {
          try {
            const repaired = JSON.parse(newBuffer + '"');
            return {
              actualIndex,
              complete: true,
              value: repaired,
              repaired: true,
            };
          } catch {
            // If repair fails, fall through to error case
          }
        }
        return {
          actualIndex,
          complete: false,
          error: e instanceof Error ? e : new Error(String(e)),
        };
      }
    }

    // JSON structure is incomplete, continue accumulating chunks
    return { actualIndex, complete: false };
  }

  /**
   * Gets the current tool call metadata for a specific index
   *
   * @param index - The tool call index
   * @returns Object containing id and name if available
   */
  getToolCallMeta(index: number): {
    id?: string;
    name?: string;
    thoughtSignature?: string;
  } {
    return this.toolCallMeta.get(index) || {};
  }

  hasNamelessToolCall(): boolean {
    return this.namelessToolCallIndices.size > 0;
  }

  hasConflictingToolCallIdentity(): boolean {
    return this.conflictingToolCallIdentity;
  }

  hasInvalidToolCallIndex(): boolean {
    return this.invalidToolCallIndex;
  }

  hasInvalidToolCallArguments(): boolean {
    for (const [index, buffer] of this.buffers.entries()) {
      if (!this.toolCallMeta.get(index)?.name || buffer.length === 0) continue;
      if (!parseToolCallArguments(buffer).ok) return true;
    }
    return false;
  }

  /**
   * Gets all completed tool calls that are ready to be emitted
   *
   * Attempts to parse accumulated buffers using multiple strategies:
   * 1. Standard JSON.parse()
   * 2. Auto-close unclosed strings and retry
   * 3. Fallback to safeJsonParse for malformed data
   *
   * Only returns tool calls with name metadata. An empty buffer yields
   * empty arguments ({}), matching the non-streaming path for no-argument
   * tools. Should be called when streaming is complete (finish_reason is
   * present).
   *
   * @returns Array of completed tool calls with their metadata and parsed arguments
   */
  getCompletedToolCalls(): Array<{
    id?: string;
    name?: string;
    args: Record<string, unknown>;
    index: number;
    thoughtSignature?: string;
  }> {
    const completed: Array<{
      id?: string;
      name?: string;
      args: Record<string, unknown>;
      index: number;
      thoughtSignature?: string;
    }> = [];
    const emittedIds = new Set<string>();

    for (const [index, buffer] of this.buffers.entries()) {
      const meta = this.toolCallMeta.get(index);
      if (meta?.name) {
        if (meta.id) {
          if (emittedIds.has(meta.id)) {
            continue;
          }
          emittedIds.add(meta.id);
        }

        let args: Record<string, unknown> = {};

        // An empty buffer is a legal end state: for no-argument tools some
        // providers stream `arguments: ""` (or omit the field entirely) and
        // never send an argument fragment. Keep args as {} to match the
        // non-streaming path in converter.ts.
        if (buffer.trim()) {
          // Try to parse the final buffer
          try {
            args = JSON.parse(buffer);
          } catch {
            // Try with repair (auto-close strings)
            const inString = this.inStrings.get(index);
            if (inString) {
              try {
                args = JSON.parse(buffer + '"');
              } catch {
                // If all parsing fails, use safeJsonParse as fallback
                args = safeJsonParse(buffer, {});
              }
            } else {
              args = safeJsonParse(buffer, {});
            }
          }
          // Some proxies double-encode the arguments: the buffer parses to a
          // JSON *string* whose contents are the real arguments object. Parse
          // that string exactly once and keep it only when it yields a JSON
          // object; anything else falls through to the collapse below (#10689).
          const parsedArgs: unknown = args;
          if (typeof parsedArgs === 'string') {
            try {
              const unwrapped: unknown = JSON.parse(parsedArgs);
              if (
                typeof unwrapped === 'object' &&
                unwrapped !== null &&
                !Array.isArray(unwrapped)
              ) {
                args = unwrapped as Record<string, unknown>;
                debugLogger.debug(
                  `Unwrapped JSON-encoded string arguments for tool call ${meta.name} (id=${meta.id}) at index ${index}`,
                );
              }
            } catch {
              // Not JSON inside the string either; collapse below.
            }
          }
          // Tool arguments are always JSON objects; a corrupted buffer can
          // parse or repair to a non-object value (e.g. a bare string), so
          // collapse anything else to {}.
          if (
            typeof args !== 'object' ||
            args === null ||
            Array.isArray(args)
          ) {
            debugLogger.debug(
              `Collapsing non-object arguments for tool call ${meta.name} (id=${meta.id}) at index ${index}; buffer likely polluted by a misrouted fragment`,
            );
            args = {};
          }
        } else {
          debugLogger.debug(
            `Emitting no-argument tool call ${meta.name} (id=${meta.id}) at index ${index} with empty buffer`,
          );
        }

        completed.push({
          id: meta.id,
          name: meta.name,
          args,
          index,
          ...(meta.thoughtSignature !== undefined
            ? { thoughtSignature: meta.thoughtSignature }
            : {}),
        });
      }
    }

    return completed;
  }

  /**
   * Finds the first strictly unoccupied index: a slot with no buffer at all.
   *
   * Unlike {@link findNextAvailableIndex}, which is written for continuation
   * chunks and may hand back a slot another call is still assembling (no
   * name, no id, or incomplete JSON), this never returns an occupied slot.
   * Placing a NEW tool call into an occupied slot would append its argument
   * fragments onto the other call's buffer, which then parses to garbage or
   * collapses to `{}` and executes with wrong arguments.
   *
   * @returns The first index with no buffer registered for it
   */
  private findFirstUnoccupiedIndex(): number {
    let candidate = 0;
    while (this.buffers.has(candidate)) {
      candidate += 1;
    }
    return candidate;
  }

  /**
   * Finds the next available index for a new tool call
   *
   * Scans indices starting from nextAvailableIndex to find one that's safe to use.
   * Reuses indices never claimed by a named tool call or with incomplete
   * parsing states. Skips indices with complete tool call data — including
   * no-argument calls with empty buffers — to prevent overwriting.
   *
   * @returns The next available index safe for storing a new tool call
   */
  private findNextAvailableIndex(): number {
    while (this.buffers.has(this.nextAvailableIndex)) {
      // Check if this index has a complete tool call
      const buffer = this.buffers.get(this.nextAvailableIndex)!;
      const depth = this.depths.get(this.nextAvailableIndex)!;
      const meta = this.toolCallMeta.get(this.nextAvailableIndex);

      // If the slot was never claimed by a named call or is incomplete
      // (depth > 0), this index is available. An empty buffer alone does
      // not mean available: with name metadata it is a complete
      // no-argument call.
      if (!meta?.name || depth > 0 || !meta?.id) {
        return this.nextAvailableIndex;
      }

      // A non-empty buffer must parse as complete JSON for the slot to be
      // occupied; an empty buffer is already complete (no-argument call)
      if (buffer.trim()) {
        try {
          JSON.parse(buffer);
        } catch {
          // If parsing fails, this index is available for reuse
          return this.nextAvailableIndex;
        }
      }

      this.nextAvailableIndex++;
    }
    return this.nextAvailableIndex++;
  }

  /**
   * Finds the most recent incomplete tool call index
   *
   * Used when continuation chunks arrive without IDs. Scans existing tool calls
   * to find the highest index with incomplete parsing state (depth > 0, empty
   * buffer with no name metadata yet, or unparseable JSON). Falls back to
   * creating a new index if none found.
   *
   * @returns The index of the most recent incomplete tool call, or a new available index
   */
  private findMostRecentIncompleteIndex(): number {
    // Look for the highest index that has an incomplete tool call
    let maxIndex = -1;
    for (const [index, buffer] of this.buffers.entries()) {
      const depth = this.depths.get(index)!;
      const meta = this.toolCallMeta.get(index);

      // Check if this tool call is incomplete. An empty buffer counts only
      // while no name has arrived: with name metadata it is a complete
      // no-argument call, and stray chunks must not be appended to it
      if (meta?.id && (depth > 0 || (!buffer.trim() && !meta?.name))) {
        maxIndex = Math.max(maxIndex, index);
      } else if (buffer.trim()) {
        // Check if buffer is parseable (complete)
        try {
          JSON.parse(buffer);
          // Buffer is complete, skip this index
        } catch {
          // Buffer is incomplete, this could be our target
          maxIndex = Math.max(maxIndex, index);
        }
      }
    }

    return maxIndex >= 0 ? maxIndex : this.findNextAvailableIndex();
  }

  /**
   * Resets the parser state for a specific tool call index
   *
   * @param index - The tool call index to reset
   */
  resetIndex(index: number): void {
    this.buffers.set(index, '');
    this.depths.set(index, 0);
    this.inStrings.set(index, false);
    this.escapes.set(index, false);
    this.toolCallMeta.set(index, {});
    this.namelessToolCallIndices.delete(index);
    for (const [providerIndex, actualIndex] of this.pendingIndexRemaps) {
      if (providerIndex === index || actualIndex === index) {
        this.pendingIndexRemaps.delete(providerIndex);
      }
    }
  }

  /**
   * Resets the entire parser state for processing a new stream
   *
   * Clears all accumulated buffers, parsing states, metadata, and counters.
   * Allows the parser to be reused for multiple independent streams without
   * data leakage between sessions.
   */
  reset(): void {
    this.buffers.clear();
    this.depths.clear();
    this.inStrings.clear();
    this.escapes.clear();
    this.toolCallMeta.clear();
    this.namelessToolCallIndices.clear();
    this.idToIndexMap.clear();
    this.pendingIndexRemaps.clear();
    this.nextAvailableIndex = 0;
    this.conflictingToolCallIdentity = false;
    this.invalidToolCallIndex = false;
  }

  /**
   * Gets the current accumulated buffer content for a specific index
   *
   * @param index - The tool call index to retrieve buffer for
   * @returns The current buffer content for the specified index (empty string if not found)
   */
  getBuffer(index: number): string {
    return this.buffers.get(index) || '';
  }

  /**
   * Gets the current parsing state information for a specific index
   *
   * @param index - The tool call index to get state information for
   * @returns Object containing current parsing state (depth, inString, escape)
   */
  getState(index: number): {
    depth: number;
    inString: boolean;
    escape: boolean;
  } {
    return {
      depth: this.depths.get(index) || 0,
      inString: this.inStrings.get(index) || false,
      escape: this.escapes.get(index) || false,
    };
  }

  /**
   * Checks whether any buffered tool call has incomplete JSON at stream end.
   *
   * A tool call is considered incomplete when its JSON parsing state indicates
   * the buffer was truncated mid-stream:
   * - depth > 0: unclosed braces/brackets remain
   * - inString === true: still inside a string literal
   *
   * This is critical for detecting output truncation that the LLM provider
   * may not report correctly via finish_reason (e.g. reporting "stop" or
   * "tool_calls" instead of "length" when output was actually cut off).
   *
   * @returns true if at least one tool call buffer has incomplete JSON
   */
  hasIncompleteToolCalls(): boolean {
    return this.getIncompleteToolCallName() !== undefined;
  }

  /** The name of the first named tool call whose JSON is still incomplete. */
  getIncompleteToolCallName(): string | undefined {
    for (const [index] of this.buffers.entries()) {
      const meta = this.toolCallMeta.get(index);
      if (!meta?.name) continue;

      const depth = this.depths.get(index) || 0;
      const inString = this.inStrings.get(index) || false;
      if (depth > 0 || inString) {
        return meta.name;
      }
    }
    return undefined;
  }
}
