/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Node, Program } from 'acorn';
import { simple } from 'acorn-walk';
import { compileWorkflowScript } from './workflow-sandbox.js';

function nonFunction(node: Node | null) {
  return (
    !node ||
    node.type === 'Literal' ||
    node.type === 'ArrayExpression' ||
    node.type === 'ObjectExpression'
  );
}

export function workflowPreflightError(
  source: string,
): 'syntax' | 'agent' | 'parallel' | 'pipeline' | undefined {
  let ast: Program;
  try {
    ast = compileWorkflowScript(source).ast;
  } catch {
    return 'syntax';
  }
  const wrapper = ast.body[0];
  if (
    wrapper?.type !== 'ExpressionStatement' ||
    wrapper.expression.type !== 'CallExpression'
  )
    return;
  const fn = wrapper.expression.callee;
  if (
    fn.type !== 'ArrowFunctionExpression' ||
    fn.body.type !== 'BlockStatement'
  )
    return;

  // Only the first executable statement: earlier code could rebind globals,
  // return early or handle a rejection. Later declarations can still hoist.
  const entry = fn.body.body.find(
    (statement) =>
      statement.type !== 'EmptyStatement' &&
      !(statement.type === 'ExpressionStatement' && statement.directive),
  );
  const expression =
    entry?.type === 'ReturnStatement'
      ? entry.argument
      : entry?.type === 'ExpressionStatement'
        ? entry.expression
        : undefined;
  const call =
    expression?.type === 'AwaitExpression' ? expression.argument : expression;
  if (call?.type !== 'CallExpression' || call.callee.type !== 'Identifier')
    return;
  const name = call.callee.name;
  if (name !== 'agent' && name !== 'parallel' && name !== 'pipeline') return;
  let shadowed = false;
  simple(ast, {
    Pattern(node) {
      if (node.type === 'Identifier' && node.name === name) shadowed = true;
    },
  });
  if (shadowed || call.arguments.some((arg) => arg.type === 'SpreadElement'))
    return;
  const [first, ...rest] = call.arguments;
  if (!first) return name;
  if (name === 'agent') {
    if (
      first.type === 'ArrayExpression' ||
      first.type === 'ObjectExpression' ||
      (first.type === 'Literal' &&
        (typeof first.value !== 'string' || !first.value))
    )
      return name;
    return;
  }
  if (first.type === 'Literal' || first.type === 'ObjectExpression')
    return name;
  if (
    name === 'parallel' &&
    first.type === 'ArrayExpression' &&
    first.elements.some(nonFunction)
  )
    return name;
  if (name === 'pipeline' && rest.some(nonFunction)) return name;
  return undefined;
}
