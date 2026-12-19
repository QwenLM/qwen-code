/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { types } from 'node:util';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import { stripDisplayControlChars } from '../utils/terminalSafe.js';

const MAX_ERROR_NESTING_DEPTH = 2;
const MAX_NESTED_ERRORS = 5;

interface ErrorShape {
  name: string;
  message: string;
}

function readErrorShape(value: unknown): ErrorShape | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  try {
    if (!('message' in value)) return undefined;
    const rawMessage = (value as { message?: unknown }).message;
    const rawName = (value as { name?: unknown }).name;
    return {
      name: typeof rawName === 'string' ? rawName : 'Error',
      message: rawMessage == null ? '' : String(rawMessage),
    };
  } catch {
    return undefined;
  }
}

function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

function nestedErrorDetails(
  error: object,
  depth: number,
  path: Set<object>,
): string {
  const parts: string[] = [];
  try {
    const errors = (error as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const shown: string[] = [];
      const count = Math.min(errors.length, MAX_NESTED_ERRORS);
      for (let index = 0; index < count; index++) {
        shown.push(renderNestedValue(errors[index], depth + 1, path));
      }
      if (errors.length > MAX_NESTED_ERRORS) {
        shown.push(`+${errors.length - MAX_NESTED_ERRORS} more`);
      }
      parts.push(`errors: ${shown.join('; ')}`);
    }
  } catch {
    // An exotic workflow value may have throwing property access.
  }
  try {
    if ('cause' in error) {
      const cause = (error as { cause?: unknown }).cause;
      if (cause !== undefined) {
        parts.push(`cause: ${renderNestedValue(cause, depth + 1, path)}`);
      }
    }
  } catch {
    // Ignore unreadable cause chains.
  }
  return parts.join('; ');
}

function renderNestedValue(
  value: unknown,
  depth: number,
  path: Set<object>,
): string {
  if (value !== null && typeof value === 'object') {
    const shape = readErrorShape(value);
    if (shape) return renderErrorNode(shape, value, depth, path);
  }
  return safeString(value);
}

function renderErrorNode(
  shape: ErrorShape,
  error: object,
  depth: number,
  path: Set<object>,
): string {
  if (path.has(error)) return '[circular error]';
  path.add(error);
  try {
    const details =
      depth < MAX_ERROR_NESTING_DEPTH
        ? nestedErrorDetails(error, depth, path)
        : '';
    return `${shape.name}: ${shape.message}${details ? ` (${details})` : ''}`;
  } finally {
    path.delete(error);
  }
}

function renderError(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const shape = readErrorShape(error);
    if (shape) return renderErrorNode(shape, error, 0, new Set());
  }
  return safeString(error);
}

export function formatWorkflowErrorMessage(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const shape = readErrorShape(error);
    if (shape) {
      const path = new Set<object>([error]);
      const details = nestedErrorDetails(error, 0, path);
      if (!details) return shape.message;
      return shape.message ? `${shape.message} (${details})` : details;
    }
  }
  return safeString(error);
}

export function workflowResultReplacer(_key: string, value: unknown): unknown {
  // Workflow values cross a VM boundary, where instanceof checks fail.
  if (types.isNativeError(value)) return renderError(value);
  if (types.isMap(value)) return [...value.entries()];
  if (types.isSet(value)) return [...value.values()];
  return value;
}

export function stringifyWorkflowResult(
  result: unknown,
  pretty = false,
): string {
  if (result === undefined) return '(workflow returned no value)';
  if (typeof result === 'string') return result;
  try {
    // Workflow values cross a VM boundary, where instanceof Error is false.
    if (types.isNativeError(result)) return renderError(result);
    return (
      JSON.stringify(result, workflowResultReplacer, pretty ? 2 : undefined) ??
      String(result)
    );
  } catch {
    return `(workflow returned a non-JSON-serializable value of type ${typeof result})`;
  }
}

/**
 * Preserve line structure and indentation while removing terminal and bidi controls.
 * stripAnsiAndControl removes newlines and tabs, so sanitize per line after
 * expanding tabs to spaces.
 */
export function sanitizeWorkflowText(text: string): string {
  return text
    .replace(/\t/g, '  ')
    .split('\n')
    .map((line) => stripDisplayControlChars(stripAnsiAndControl(line)))
    .join('\n');
}

export function truncateWorkflowText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '… (truncated)';
  let end = Math.max(0, maxChars - marker.length);
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  if (
    before >= 0xd800 &&
    before <= 0xdbff &&
    after >= 0xdc00 &&
    after <= 0xdfff
  ) {
    end -= 1;
  }
  return `${text.slice(0, end)}${marker.slice(0, maxChars)}`;
}
