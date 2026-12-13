/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import { parseAllDocuments } from 'yaml';

export const execute = promisify(execFile);
export const helm = process.env.HELM_BIN || 'helm';
export const chart = fileURLToPath(new URL('./chart', import.meta.url));
export const inputs = [
  '--namespace',
  'test-space',
  '--set',
  'server.image=server:test',
  '--set',
  'harness.image=harness:test',
  '--set',
  'model.id=test-model',
  '--set',
  'model.baseUrl=https://model.example/v1',
  '--set',
  'model.apiKey=fixture-key',
];

export const render = async (args = [], baseInputs = inputs) => {
  const { stdout } = await execute(helm, [
    'template',
    'fixture',
    chart,
    ...baseInputs,
    ...args,
  ]);
  return parseAllDocuments(stdout).map((document) => {
    assert.deepEqual(document.errors, []);
    return document.toJSON();
  });
};

export const find = (objects, kind, name) =>
  objects.find(
    (object) =>
      object.kind === kind &&
      (name === undefined || object.metadata?.name === name),
  );

export const env = (container) =>
  Object.fromEntries(container.env.map((item) => [item.name, item]));
