/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createBindingInventory } from './binding-names.js';
import { boundCodeModeOutput } from './output.js';

import variant from '@jitl/quickjs-singlefile-mjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';
import {
  CODE_MODE_MAX_FRAME_BYTES,
  CODE_MODE_MAX_MEDIA_BYTES,
  CODE_MODE_MAX_MEDIA_ITEMS,
  CODE_MODE_MAX_OUTPUT_CHARS,
  CODE_MODE_MAX_SOURCE_CHARS,
  CODE_MODE_TIMEOUT_MS,
  encodeFrame,
  FrameDecoder,
  type CodeModeContentItem,
  type CompleteMessage,
  type ErrorMessage,
  type ExecuteMessage,
  type HostMessage,
  type ParentMessage,
  type ToolCallMessage,
  type ToolResultMessage,
} from './protocol.js';

const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const STACK_LIMIT_BYTES = 1024 * 1024;
const MAX_LIVE_TIMERS = 1024;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

interface PendingWrite {
  message: HostMessage;
  frame: Buffer;
}

let pendingWrites: PendingWrite[] = [];
let flushScheduled = false;

function flushWrites(): void {
  flushScheduled = false;
  if (pendingWrites.length === 0) return;
  const entries = pendingWrites;
  pendingWrites = [];
  const frames: Buffer[] = [];
  let calls: Array<{ message: ToolCallMessage; frame: Buffer }> = [];
  let callBytes = 0;
  const flushCalls = () => {
    if (calls.length === 1) {
      frames.push(calls[0]!.frame);
    } else if (calls.length > 1) {
      frames.push(
        encodeFrame({
          type: 'tool_call_batch',
          calls: calls.map(({ message: { id, name, args } }) => ({
            id,
            name,
            args,
          })),
        }),
      );
    }
    calls = [];
    callBytes = 0;
  };
  for (const entry of entries) {
    if (entry.message.type === 'tool_call') {
      if (callBytes + entry.frame.byteLength > CODE_MODE_MAX_FRAME_BYTES) {
        flushCalls();
      }
      calls.push({ message: entry.message, frame: entry.frame });
      callBytes += entry.frame.byteLength;
    } else {
      flushCalls();
      frames.push(entry.frame);
    }
  }
  flushCalls();
  process.stdout.write(
    frames.length === 1 ? frames[0]! : Buffer.concat(frames),
  );
}

function write(message: HostMessage): void {
  // Frames emitted during one synchronous guest turn travel as one atomic
  // protocol frame so the scheduler sees them in the same batch.
  const frame = encodeFrame(message);
  pendingWrites.push({ message, frame });
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(flushWrites);
}

function errorMessage(value: unknown): string {
  let message: string;
  if (value && typeof value === 'object') {
    const error = value as {
      name?: unknown;
      message?: unknown;
      stack?: unknown;
    };
    try {
      message =
        typeof error.message === 'string'
          ? error.message
          : JSON.stringify(value) || String(value);
    } catch {
      message = String(value);
    }
    message =
      typeof error.stack === 'string' ? `${message}\n${error.stack}` : message;
  } else {
    message = String(value);
  }
  return boundCodeModeOutput(message, CODE_MODE_MAX_OUTPUT_CHARS);
}

function jsonHandle(
  vm: QuickJSContext,
  parse: QuickJSHandle,
  value: unknown,
): QuickJSHandle {
  const json = vm.newString(JSON.stringify(value));
  const parsed = vm.callFunction(parse, vm.undefined, json);
  json.dispose();
  if (parsed.error) {
    const dumped = vm.dump(parsed.error);
    parsed.error.dispose();
    throw new Error(`Cannot marshal host value: ${errorMessage(dumped)}`);
  }
  return parsed.value;
}

function appendBounded(
  output: string,
  value: unknown,
  maxOutputChars: number,
): string {
  const text =
    typeof value === 'string'
      ? value
      : value === undefined
        ? 'undefined'
        : JSON.stringify(value);
  const next = output.length === 0 ? text : `\n${text}`;
  return boundCodeModeOutput(output + next, maxOutputChars);
}

function boundedValue(value: unknown, maxChars: number): unknown {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return '[Code mode value could not be serialized]';
  }
  if (serialized === undefined) return String(value).slice(0, maxChars);
  if (serialized.length <= maxChars) return value;
  const prefix = '[Code mode value truncated] ';
  return (prefix + serialized).slice(0, maxChars);
}

interface NormalizedMedia {
  type: 'image' | 'audio';
  mimeType: string;
  data: string;
  bytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeBase64Media(
  kind: 'image' | 'audio',
  mimeTypeValue: unknown,
  dataValue: unknown,
): NormalizedMedia | undefined {
  if (typeof mimeTypeValue !== 'string' || typeof dataValue !== 'string') {
    return undefined;
  }
  const mimeType = mimeTypeValue.toLowerCase();
  const data = dataValue;
  const hasPadding = data.endsWith('=');
  if (
    !mimeType.startsWith(`${kind}/`) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(data) ||
    data.length % 4 === 1 ||
    (hasPadding && data.length % 4 !== 0)
  ) {
    return undefined;
  }
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return {
    type: kind,
    mimeType,
    data,
    bytes: Math.floor((data.length * 3) / 4) - padding,
  };
}

function normalizeMedia(
  kind: 'image' | 'audio',
  value: unknown,
): NormalizedMedia {
  if (kind === 'image' && isRecord(value) && value['type'] === 'image') {
    const media = normalizeBase64Media(kind, value['mimeType'], value['data']);
    if (media) return media;
    throw new Error(
      'image() expects Qwen MCP ImageContent with base64 data and an image MIME type.',
    );
  }
  if (typeof value !== 'string') {
    throw new Error(
      kind === 'image'
        ? 'image() expects a base64 data URL or Qwen MCP ImageContent.'
        : 'audio() expects a base64 data URL.',
    );
  }
  const match =
    /^data:([a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(
      value,
    );
  const media = normalizeBase64Media(kind, match?.[1], match?.[2]);
  if (!media) {
    throw new Error(
      `${kind}() expects a base64 data URL with a ${kind} MIME type.`,
    );
  }
  return media;
}

function normalizeGeneratedImage(value: unknown): {
  images: NormalizedMedia[];
  outputHint: string;
} {
  if (
    !isRecord(value) ||
    typeof value['callId'] !== 'string' ||
    value['name'] !== 'image_gen' ||
    value['status'] !== 'success' ||
    typeof value['output'] !== 'string' ||
    !Array.isArray(value['content']) ||
    value['content'].length === 0
  ) {
    throw new Error(
      'generatedImage() expects the successful result returned by tools.image_gen().',
    );
  }
  return {
    images: value['content'].map((item) => normalizeMedia('image', item)),
    outputHint: value['output'],
  };
}

// QuickJS JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_ASYNC. The pinned JS wrapper
// accepts native flags but does not name the async global-script flag.
const ASYNC_GLOBAL_SCRIPT = 1 << 7;
const RESET_NOTICE = '\nThe runtime was reset; session bindings were lost.';
const REDECLARATION_PREFIX = "redeclaration of '";
const REDECLARATION_HINT =
  'Top-level bindings persist across cells. Assign to an initialized let, wrap temporary declarations in { ... }, or submit .reset as the entire cell to clear bindings. Use var from the start for declarations you may retry.';

async function createGuest(persistent: boolean) {
  const quickjs = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
  runtime.setMaxStackSize(STACK_LIMIT_BYTES);
  const vm = runtime.newContext();
  const bridge = vm.newObject();
  // Public helpers close over this private table. Saved functions therefore use
  // the current cell's callbacks and tool allowlist, even after a registry refresh.
  const install = vm.unwrapResult(
    vm.evalCode(
      `(bridge => {
    const { create, defineProperties, freeze } = Object;
    const ProxyCtor = Proxy;
    const ErrorCtor = Error;
    const parse = JSON.parse;
    const invoke = (name, ...args) => {
      if (!bridge.active) throw new ErrorCtor('The exec cell has ended.');
      return bridge[name](...args);
    };
    const surface = {
      tools: { get: () => bridge.tools },
      ALL_TOOLS: { get: () => bridge.metadata },
      exit: { value: () => { throw freeze({ __codeModeExit: true }); } }
    };
    for (const name of ['text', 'image', 'audio', 'generatedImage', 'setTimeout', 'clearTimeout']) {
      surface[name] = { value: (...args) => invoke(name, ...args) };
    }
    defineProperties(globalThis, surface);
    for (const name of ['process','require','module','Buffer','console','fetch','XMLHttpRequest','WebSocket','setInterval','setImmediate','queueMicrotask','Atomics','SharedArrayBuffer','WebAssembly']) {
      delete globalThis[name];
    }
    return (json) => {
      const metadata = parse(json);
      const target = create(null);
      for (let i = 0; i < metadata.length; i++) {
        const { jsName } = freeze(metadata[i]);
        target[jsName] = args => invoke('callTool', jsName, args);
      }
      bridge.metadata = freeze(metadata);
      bridge.tools = new ProxyCtor(freeze(target), {
        get(target, name) {
          if (typeof name !== 'string' || name in target) return target[name];
          throw new ErrorCtor('Unknown or unavailable code mode tool: ' + name);
        }
      });
    };
  })`,
      'setup.js',
    ),
  );
  const refresh = vm.unwrapResult(
    vm.callFunction(install, vm.undefined, bridge),
  );
  install.dispose();
  const parse = vm.unwrapResult(vm.evalCode('JSON.parse'));
  let reservedGlobalNames: Set<string> | undefined;
  if (persistent) {
    const names = vm.unwrapResult(
      vm.evalCode(`Object.getOwnPropertyNames(globalThis).filter(
        (name) => !Object.getOwnPropertyDescriptor(globalThis, name).configurable
      )`),
    );
    reservedGlobalNames = new Set(vm.dump(names) as string[]);
    names.dispose();
  }
  return {
    vm,
    bridge,
    refresh,
    parse,
    reservedGlobalNames,
    nextTimerId: 1,
    inventory: persistent ? createBindingInventory(vm) : undefined,
  };
}

type Guest = Awaited<ReturnType<typeof createGuest>>;
let persistentGuest: Guest | undefined;

async function execute(message: ExecuteMessage): Promise<void> {
  if (message.source.length > CODE_MODE_MAX_SOURCE_CHARS) {
    throw new Error('JavaScript source exceeds the size limit.');
  }
  const timeoutMs = Math.min(
    Math.max(1, message.timeoutMs || CODE_MODE_TIMEOUT_MS),
    CODE_MODE_TIMEOUT_MS,
  );
  const maxOutputChars = Math.min(
    Math.max(1, message.maxOutputChars || CODE_MODE_MAX_OUTPUT_CHARS),
    CODE_MODE_MAX_OUTPUT_CHARS,
  );
  const guest = message.persistent
    ? (persistentGuest ??= await createGuest(true))
    : await createGuest(false);
  const { vm, bridge, refresh } = guest;
  const runtime = vm.runtime;
  let remainingCpuMs = timeoutMs;
  let cpuDeadline = Date.now() + remainingCpuMs;
  let cpuPaused = false;
  let interrupted = false;
  runtime.setInterruptHandler(() => {
    interrupted ||= !cpuPaused && Date.now() >= cpuDeadline;
    return interrupted;
  });
  const pending = new Map<string, QuickJSDeferredPromise>();
  const timers = new Map<
    number,
    { handle: ReturnType<typeof setTimeout>; callback: QuickJSHandle }
  >();
  let output = '';
  const content: CodeModeContentItem[] = [];
  let mediaBytes = 0;
  let mediaItems = 0;
  const toolNames = message.tools.map((tool) => tool.jsName);
  let nextId = 0;

  const pauseCpuBudget = (): void => {
    if (cpuPaused) return;
    remainingCpuMs = Math.max(0, cpuDeadline - Date.now());
    cpuPaused = true;
  };
  const resumeCpuBudget = (): void => {
    if (!cpuPaused) return;
    cpuDeadline = Date.now() + remainingCpuMs;
    cpuPaused = false;
  };
  const executePendingJobs = (limit?: number): void => {
    resumeCpuBudget();
    const jobs = runtime.executePendingJobs(limit);
    if (pending.size > 0 || timers.size > 0) pauseCpuBudget();
    if (jobs.error) {
      const dumped = jobs.error.context.dump(jobs.error);
      jobs.error.dispose();
      throw new Error(errorMessage(dumped));
    }
  };

  const appendMedia = (items: NormalizedMedia[]): void => {
    if (mediaItems + items.length > CODE_MODE_MAX_MEDIA_ITEMS) {
      throw new Error(
        `Code mode supports at most ${CODE_MODE_MAX_MEDIA_ITEMS} media outputs.`,
      );
    }
    const addedBytes = items.reduce((sum, item) => sum + item.bytes, 0);
    if (mediaBytes + addedBytes > CODE_MODE_MAX_MEDIA_BYTES) {
      throw new Error(
        `Code mode media output exceeds the ${CODE_MODE_MAX_MEDIA_BYTES / (1024 * 1024)}MB limit.`,
      );
    }
    mediaBytes += addedBytes;
    mediaItems += items.length;
    for (const { bytes: _bytes, ...item } of items) content.push(item);
  };

  let resolveTermination!: () => void;
  const termination = new Promise<undefined>((resolve) => {
    resolveTermination = () => resolve(undefined);
  });
  let rejectHostFailure!: (reason: Error) => void;
  const hostFailure = new Promise<never>((_resolve, reject) => {
    rejectHostFailure = reject;
  });
  let hostFailed = false;
  const failHost = (error: unknown): void => {
    if (hostFailed) return;
    hostFailed = true;
    rejectHostFailure(
      error instanceof Error ? error : new Error(errorMessage(error)),
    );
  };

  const clearTimer = (timerId: number): void => {
    const timer = timers.get(timerId);
    if (!timer) return;
    timers.delete(timerId);
    clearTimeout(timer.handle);
    timer.callback.dispose();
  };
  const fireTimer = (timerId: number): void => {
    const timer = timers.get(timerId);
    if (!timer) return;
    timers.delete(timerId);
    resumeCpuBudget();
    try {
      const called = vm.callFunction(timer.callback, vm.undefined);
      if (called.error) {
        const dumped = vm.dump(called.error);
        called.error.dispose();
        throw new Error(errorMessage(dumped));
      }
      called.value.dispose();
      executePendingJobs();
    } catch (error) {
      failHost(error);
    } finally {
      timer.callback.dispose();
    }
  };

  const settleTool = (toolResult: ToolResultMessage): void => {
    const deferred = pending.get(toolResult.id);
    if (!deferred) return;
    pending.delete(toolResult.id);
    try {
      if (toolResult.ok && toolResult.result) {
        const handle = jsonHandle(vm, guest.parse, toolResult.result);
        deferred.resolve(handle);
        handle.dispose();
      } else {
        const handle = vm.newError(
          toolResult.error ?? 'Nested tool call failed.',
        );
        deferred.reject(handle);
        handle.dispose();
      }
      executePendingJobs();
    } finally {
      deferred.dispose();
    }
  };

  const decoder = new FrameDecoder<ParentMessage>();
  const onData = (chunk: Buffer) => {
    try {
      for (const item of decoder.push(chunk)) {
        if (item.type === 'terminate') {
          resolveTermination();
          break;
        }
        if (item.type === 'tool_result') settleTool(item);
      }
    } catch (error) {
      failHost(error);
    }
  };
  process.stdin.on('data', onData);

  let response: CompleteMessage | ErrorMessage;
  let reachedEnd = false;
  try {
    vm.setProp(bridge, 'active', vm.true);
    const callTool = vm.newFunction('__callTool', (nameHandle, argsHandle) => {
      const name = vm.getString(nameHandle);
      if (!toolNames.includes(name)) {
        throw new Error(`Tool "${name}" is not available in code mode.`);
      }
      const args = vm.dump(argsHandle);
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error(`tools.${name} expects one object argument.`);
      }
      const id = String(++nextId);
      const deferred = vm.newPromise();
      pending.set(id, deferred);
      write({
        type: 'tool_call',
        id,
        name,
        args: args as Record<string, unknown>,
      });
      return deferred.handle;
    });
    vm.setProp(bridge, 'callTool', callTool);
    callTool.dispose();

    const appendText = vm.newFunction('__appendText', (valueHandle) => {
      output = appendBounded(output, vm.dump(valueHandle), maxOutputChars);
    });
    vm.setProp(bridge, 'text', appendText);
    appendText.dispose();

    for (const kind of ['image', 'audio'] as const) {
      const appendMediaHelper = vm.newFunction(
        `__append_${kind}`,
        (valueHandle) => {
          appendMedia([normalizeMedia(kind, vm.dump(valueHandle))]);
        },
      );
      vm.setProp(bridge, kind, appendMediaHelper);
      appendMediaHelper.dispose();
    }

    const appendGeneratedImage = vm.newFunction(
      '__appendGeneratedImage',
      (valueHandle) => {
        const generated = normalizeGeneratedImage(vm.dump(valueHandle));
        appendMedia(generated.images);
        if (generated.outputHint) {
          output = appendBounded(output, generated.outputHint, maxOutputChars);
        }
      },
    );
    vm.setProp(bridge, 'generatedImage', appendGeneratedImage);
    appendGeneratedImage.dispose();

    const setTimeoutHelper = vm.newFunction(
      '__setTimeout',
      (callbackHandle, delayHandle) => {
        if (!callbackHandle || vm.typeof(callbackHandle) !== 'function') {
          throw new TypeError('setTimeout expects a function callback.');
        }
        if (timers.size >= MAX_LIVE_TIMERS) {
          throw new Error(
            `Code mode supports at most ${MAX_LIVE_TIMERS} live timers.`,
          );
        }
        const delayValue = delayHandle ? vm.getNumber(delayHandle) : 0;
        const delayMs =
          Number.isFinite(delayValue) && delayValue > 0
            ? Math.min(Math.trunc(delayValue), MAX_TIMER_DELAY_MS)
            : 0;
        const timerId = guest.nextTimerId++;
        const callback = callbackHandle.dup();
        const handle = setTimeout(() => fireTimer(timerId), delayMs);
        timers.set(timerId, { handle, callback });
        return vm.newNumber(timerId);
      },
    );
    vm.setProp(bridge, 'setTimeout', setTimeoutHelper);
    setTimeoutHelper.dispose();

    const clearTimeoutHelper = vm.newFunction(
      '__clearTimeout',
      (timerIdHandle) => {
        if (!timerIdHandle) return;
        const timerId = vm.getNumber(timerIdHandle);
        if (!Number.isFinite(timerId) || timerId <= 0) return;
        clearTimer(Math.trunc(timerId));
      },
    );
    vm.setProp(bridge, 'clearTimeout', clearTimeoutHelper);
    clearTimeoutHelper.dispose();

    const metadata = vm.newString(JSON.stringify(message.tools));
    try {
      vm.unwrapResult(
        vm.callFunction(refresh, vm.undefined, metadata),
      ).dispose();
    } finally {
      metadata.dispose();
    }

    const evaluated = message.persistent
      ? vm.evalCode(message.source, 'cell.js', ASYNC_GLOBAL_SCRIPT)
      : vm.evalCode(`(async () => {${message.source}\n})()`, 'exec.js');
    if (evaluated.error) {
      const dumped = vm.dump(evaluated.error);
      evaluated.error.dispose();
      const reason = errorMessage(dumped);
      if (
        message.persistent === true &&
        isRecord(dumped) &&
        dumped['name'] === 'SyntaxError' &&
        typeof dumped['message'] === 'string' &&
        dumped['message'].startsWith(REDECLARATION_PREFIX)
      ) {
        const name = dumped['message'].slice(REDECLARATION_PREFIX.length, -1);
        const hint = guest.reservedGlobalNames?.has(name)
          ? `'${name}' is reserved by the REPL. Choose a different name.`
          : REDECLARATION_HINT;
        throw new Error(`${reason.trimEnd()}\n\n${hint}`);
      }
      throw new Error(reason);
    }
    const promiseHandle = evaluated.value;
    const nativePromise = vm.resolvePromise(promiseHandle);
    promiseHandle.dispose();
    executePendingJobs();
    const settled = await Promise.race([
      nativePromise,
      hostFailure,
      termination,
    ]);
    let value: unknown;
    if (settled?.error) {
      const dumped = vm.dump(settled.error);
      settled.error.dispose();
      if (!isRecord(dumped) || dumped['__codeModeExit'] !== true) {
        throw new Error(errorMessage(dumped));
      }
    } else if (settled) {
      reachedEnd = true;
      if (!message.persistent) value = vm.dump(settled.value);
      settled.value.dispose();
    }
    response = {
      type: 'complete',
      output,
      ...(value === undefined
        ? {}
        : { value: boundedValue(value, maxOutputChars) }),
      ...(content.length === 0 ? {} : { content }),
    };
  } catch (error) {
    // A host callback failure can leave the guest cell suspended. Its
    // continuation must never resume inside a later cell.
    const reset = message.persistent && (hostFailed || interrupted);
    const reason = error instanceof Error ? error.message : errorMessage(error);
    response = {
      type: 'error',
      ...(reset ? { reset: true } : {}),
      error: reset ? reason + RESET_NOTICE : reason,
      output,
      ...(content.length === 0 ? {} : { content }),
    };
  } finally {
    process.stdin.off('data', onData);
    for (const timerId of timers.keys()) clearTimer(timerId);
    vm.setProp(bridge, 'active', vm.false);
    if (message.persistent && pending.size && !interrupted && !hostFailed) {
      const reason = vm.newError(
        'The exec cell finished before this tool call completed.',
      );
      for (const deferred of pending.values()) deferred.reject(reason);
      reason.dispose();
    }
    for (const deferred of pending.values()) deferred.dispose();
    pending.clear();
    if (!message.persistent) {
      guest.parse.dispose();
      refresh.dispose();
      bridge.dispose();
      vm.dispose();
      runtime.dispose();
    }
  }

  // Finish cancellation handlers against the closed bridge before admitting
  // another cell. A chain of short jobs must also obey the guest CPU budget.
  if (
    message.persistent &&
    runtime.hasPendingJob() &&
    !hostFailed &&
    !interrupted
  ) {
    try {
      resumeCpuBudget();
      while (runtime.hasPendingJob()) {
        if (Date.now() >= cpuDeadline)
          throw new Error('Cell cleanup timed out.');
        executePendingJobs(128);
      }
    } catch (error) {
      response = {
        type: 'error',
        reset: true,
        output,
        content,
        error: errorMessage(error) + RESET_NOTICE,
      };
    }
  }
  if (guest.inventory && !(response.type === 'error' && response.reset)) {
    try {
      response.bindingNames = guest.inventory(message.source, reachedEnd);
    } catch {
      // Introspection is advisory. Preserve the actual cell result.
    }
  }
  write(response);
}

const decoder = new FrameDecoder<ParentMessage>();
let started = false;
process.stdin.once('end', () => process.exit(0));
process.stdin.on('data', (chunk: Buffer) => {
  try {
    for (const message of decoder.push(chunk)) {
      if (message.type !== 'execute' || started) continue;
      started = true;
      void execute(message)
        .catch((error) =>
          write({
            type: 'error',
            reset: message.persistent,
            error:
              errorMessage(error) + (message.persistent ? RESET_NOTICE : ''),
          }),
        )
        .finally(() => {
          started = false;
          if (!message.persistent) process.stdin.pause();
        });
    }
  } catch (error) {
    write({ type: 'error', error: errorMessage(error) });
    process.exitCode = 1;
    process.stdin.pause();
  }
});
