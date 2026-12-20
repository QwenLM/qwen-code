/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  FunctionCall,
  GenerateContentResponse,
  Part,
} from '@google/genai';

// A class field defines the same own data property as Object.defineProperty
// with writable, enumerable and configurable all true, but V8 defines it
// through an inline cache instead of a runtime call, which is much cheaper on
// every streamed chunk. Returning the target from the base constructor puts
// the field on that existing object. This needs define (not assignment)
// class-field semantics: assignment lowering would throw on the SDK's
// getter-only prototype accessor instead of shadowing it.
class ReturnTarget {
  constructor(target: object) {
    return target;
  }
}

class FunctionCallsField extends ReturnTarget {
  functionCalls: FunctionCall[] | undefined;

  constructor(target: object, value: FunctionCall[] | undefined) {
    super(target);
    this.functionCalls = value;
  }
}

export function syncFunctionCallsField(
  response: GenerateContentResponse,
  parts: readonly Part[],
): void {
  const functionCalls = parts
    .map((part) => part.functionCall)
    .filter((call): call is FunctionCall => Boolean(call));
  const value = functionCalls.length > 0 ? functionCalls : undefined;

  let owner: object | null = response;
  let descriptor: PropertyDescriptor | undefined;
  while (owner && !descriptor) {
    descriptor = Object.getOwnPropertyDescriptor(owner, 'functionCalls');
    owner = Object.getPrototypeOf(owner);
  }

  if (descriptor?.set) {
    (
      response as GenerateContentResponse & { functionCalls?: FunctionCall[] }
    ).functionCalls = value;
    return;
  }

  if (!descriptor || descriptor.writable || descriptor.get) {
    new FunctionCallsField(response, value);
  }
}
