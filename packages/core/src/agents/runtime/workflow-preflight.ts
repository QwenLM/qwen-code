/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Node, Pattern, Program, Statement } from 'acorn';
import { compileWorkflowScript } from './workflow-sandbox.js';

function nonFunction(node: Node | null) {
  return (
    !node ||
    node.type === 'Literal' ||
    node.type === 'TemplateLiteral' ||
    node.type === 'ArrayExpression' ||
    node.type === 'ObjectExpression'
  );
}

function patternBinds(pattern: Pattern, name: string): boolean {
  switch (pattern.type) {
    case 'Identifier':
      return pattern.name === name;
    case 'RestElement':
      return patternBinds(pattern.argument, name);
    case 'AssignmentPattern':
      return patternBinds(pattern.left, name);
    case 'ArrayPattern':
      return pattern.elements.some(
        (element) => element !== null && patternBinds(element, name),
      );
    case 'ObjectPattern':
      return pattern.properties.some((property) =>
        property.type === 'RestElement'
          ? patternBinds(property.argument, name)
          : patternBinds(property.value, name),
      );
    default:
      return false;
  }
}

function statementShadowsTopLevel(
  statement: Statement,
  name: string,
  topLevel: boolean,
): boolean {
  switch (statement.type) {
    case 'FunctionDeclaration':
    case 'ClassDeclaration':
      return topLevel && statement.id?.name === name;
    case 'VariableDeclaration':
      return (
        (topLevel || statement.kind === 'var') &&
        statement.declarations.some((decl) => patternBinds(decl.id, name))
      );
    case 'BlockStatement':
      return statement.body.some((child) =>
        statementShadowsTopLevel(child, name, false),
      );
    case 'IfStatement':
      return (
        statementShadowsTopLevel(statement.consequent, name, false) ||
        (statement.alternate !== null &&
          statement.alternate !== undefined &&
          statementShadowsTopLevel(statement.alternate, name, false))
      );
    case 'LabeledStatement':
    case 'WithStatement':
    case 'WhileStatement':
    case 'DoWhileStatement':
      return statementShadowsTopLevel(statement.body, name, false);
    case 'SwitchStatement':
      return statement.cases.some((c) =>
        c.consequent.some((child) =>
          statementShadowsTopLevel(child, name, false),
        ),
      );
    case 'TryStatement':
      return (
        statementShadowsTopLevel(statement.block, name, false) ||
        (statement.handler !== null &&
          statement.handler !== undefined &&
          statementShadowsTopLevel(statement.handler.body, name, false)) ||
        (statement.finalizer !== null &&
          statement.finalizer !== undefined &&
          statementShadowsTopLevel(statement.finalizer, name, false))
      );
    case 'ForStatement':
      return (
        (statement.init?.type === 'VariableDeclaration' &&
          statement.init.kind === 'var' &&
          statement.init.declarations.some((decl) =>
            patternBinds(decl.id, name),
          )) ||
        statementShadowsTopLevel(statement.body, name, false)
      );
    case 'ForInStatement':
    case 'ForOfStatement':
      return (
        (statement.left.type === 'VariableDeclaration' &&
          statement.left.kind === 'var' &&
          statement.left.declarations.some((decl) =>
            patternBinds(decl.id, name),
          )) ||
        statementShadowsTopLevel(statement.body, name, false)
      );
    default:
      return false;
  }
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
  const anchored =
    expression?.type === 'AwaitExpression' ? expression.argument : expression;
  if (anchored?.type === 'TaggedTemplateExpression') {
    const tag = anchored.tag;
    if (tag.type !== 'Identifier') return;
    const name = tag.name;
    if (name !== 'agent' && name !== 'parallel' && name !== 'pipeline') return;
    if (
      fn.body.body.some((statement) =>
        statementShadowsTopLevel(statement, name, true),
      )
    )
      return;
    if (name === 'agent' || name === 'parallel') return name;
    return anchored.quasi.expressions.some(nonFunction)
      ? 'pipeline'
      : undefined;
  }
  if (
    anchored?.type !== 'CallExpression' ||
    anchored.callee.type !== 'Identifier'
  )
    return;
  const name = anchored.callee.name;
  if (name !== 'agent' && name !== 'parallel' && name !== 'pipeline') return;
  const shadowed = fn.body.body.some((statement) =>
    statementShadowsTopLevel(statement, name, true),
  );
  if (
    shadowed ||
    anchored.arguments.some((arg) => arg.type === 'SpreadElement')
  )
    return;
  const [first, ...rest] = anchored.arguments;
  if (!first) return name;
  if (name === 'agent') {
    if (
      first.type === 'ArrayExpression' ||
      first.type === 'ObjectExpression' ||
      (first.type === 'Literal' &&
        (typeof first.value !== 'string' || !first.value)) ||
      (first.type === 'TemplateLiteral' &&
        first.expressions.length === 0 &&
        first.quasis.every((quasi) => !quasi.value.cooked))
    )
      return name;
    return;
  }
  if (
    first.type === 'Literal' ||
    first.type === 'TemplateLiteral' ||
    first.type === 'ObjectExpression'
  )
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
