/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  canonicalToolName,
  ToolNames,
} from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  capturedToolCallPathMatches,
  runForcedToolCallScenario,
  TestRig,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';
import { fakeToolCall } from '../fake-openai-server.js';

describe('file-system', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should be able to read a file', async () => {
    const rig = new TestRig();
    await rig.setup('should be able to read a file');
    rig.createFile('test.txt', 'hello world');

    const result = await rig.run(
      `read the file test.txt and show me its contents`,
    );

    const foundToolCall = await rig.waitForToolCall('read_file');

    // Add debugging information
    if (!foundToolCall || !result.includes('hello world')) {
      printDebugInfo(rig, result, {
        'Found tool call': foundToolCall,
        'Contains hello world': result.includes('hello world'),
      });
    }

    expect(
      foundToolCall,
      'Expected to find a read_file tool call',
    ).toBeTruthy();

    // Validate model output - will throw if no output, warn if missing expected content
    validateModelOutput(result, 'hello world', 'File read test');
  });

  it('should be able to write a file', async () => {
    const rig = new TestRig();
    await rig.setup('should be able to write a file');
    rig.createFile('test.txt', '');

    const result = await rig.run(`edit test.txt to have a hello world message`);

    // Accept multiple valid tools for editing files
    const foundToolCall = await rig.waitForAnyToolCall(['write_file', 'edit']);

    // Add debugging information
    if (!foundToolCall) {
      printDebugInfo(rig, result);
    }

    expect(
      foundToolCall,
      'Expected to find a write_file or edit tool call',
    ).toBeTruthy();

    // Validate model output - will throw if no output
    validateModelOutput(result, null, 'File write test');

    const fileContent = rig.readFile('test.txt');

    // Add debugging for file content
    if (!fileContent.toLowerCase().includes('hello')) {
      const writeCalls = rig
        .readToolLogs()
        .filter((t) => t.toolRequest.name === 'write_file')
        .map((t) => t.toolRequest.args);

      printDebugInfo(rig, result, {
        'File content mismatch': true,
        'Expected to contain': 'hello',
        'Actual content': fileContent,
        'Write tool calls': JSON.stringify(writeCalls),
      });
    }

    expect(
      fileContent.toLowerCase().includes('hello'),
      'Expected file to contain hello',
    ).toBeTruthy();

    // Log success info if verbose
    if (process.env['VERBOSE'] === 'true') {
      console.log('File written successfully with hello message.');
    }
  });

  it('should correctly handle file paths with spaces', async () => {
    const rig = new TestRig();
    await rig.setup('should correctly handle file paths with spaces');
    const fileName = 'my test file.txt';
    const filePath = join(rig.testDir!, fileName);

    await runForcedToolCallScenario({
      rig,
      toolCall: fakeToolCall('write_file', {
        file_path: filePath,
        content: 'hello',
      }),
      prompt: `Use write_file to write exactly "hello" to "${fileName}".`,
      finalResponse: 'Done.',
    });

    const foundToolCall = await rig.waitForToolCall('write_file');
    expect(
      foundToolCall,
      'Expected to find a write_file tool call',
    ).toBeTruthy();

    const newFileContent = rig.readFile(fileName);
    expect(newFileContent.trimEnd()).toBe('hello');
  });

  it('should perform a read-then-write sequence', async () => {
    const rig = new TestRig();
    await rig.setup('should perform a read-then-write sequence');
    const fileName = 'version.txt';
    rig.createFile(fileName, '1.0.0');

    const prompt = `Read the version from ${fileName} and write the next version 1.0.1 back to the file.`;
    const result = await rig.run(prompt);

    await rig.waitForTelemetryReady();
    const toolLogs = rig.readToolLogs();

    const readCall = toolLogs.find(
      (log) => log.toolRequest.name === 'read_file',
    );
    // Either write tool completes the task; canonicalToolName folds the
    // edit tool's legacy alias ('replace') into its current name.
    const writeCall = toolLogs.find((log) => {
      const name = canonicalToolName(log.toolRequest.name ?? '');
      return name === ToolNames.WRITE_FILE || name === ToolNames.EDIT;
    });

    if (!readCall || !writeCall) {
      printDebugInfo(rig, result, { readCall, writeCall });
    }

    expect(readCall, 'Expected to find a read_file tool call').toBeDefined();
    expect(
      writeCall,
      'Expected to find a write_file or edit tool call',
    ).toBeDefined();

    const newFileContent = rig.readFile(fileName);
    expect(newFileContent).toContain('1.0.1');
  });

  it.skip('should replace multiple instances of a string', async () => {
    const rig = new TestRig();
    await rig.setup('should replace multiple instances of a string');
    const fileName = 'ambiguous.txt';
    const fileContent = 'Hey there, \ntest line\ntest line';
    const expectedContent = 'Hey there, \nnew line\nnew line';
    rig.createFile(fileName, fileContent);

    const result = await rig.run(
      `replace "test line" with "new line" in ${fileName}`,
    );

    const foundToolCall = await rig.waitForAnyToolCall([
      'replace',
      'write_file',
    ]);
    if (!foundToolCall) {
      printDebugInfo(rig, result);
    }
    expect(
      foundToolCall,
      'Expected to find a replace or write_file tool call',
    ).toBeTruthy();

    const toolLogs = rig.readToolLogs();
    const successfulEdit = toolLogs.some(
      (log) =>
        (log.toolRequest.name === 'replace' ||
          log.toolRequest.name === 'write_file') &&
        log.toolRequest.success,
    );
    if (!successfulEdit) {
      console.error(
        'Expected a successful edit tool call, but none was found.',
      );
      printDebugInfo(rig, result);
    }
    expect(successfulEdit, 'Expected a successful edit tool call').toBeTruthy();

    const newFileContent = rig.readFile(fileName);
    expect(newFileContent).toBe(expectedContent);
  });

  it('should fail safely when trying to edit a non-existent file', async () => {
    const rig = new TestRig();
    await rig.setup(
      'should fail safely when trying to edit a non-existent file',
    );
    const fileName = 'non_existent.txt';

    const capture = await rig.runWithToolCapture(
      `In ${fileName}, replace "a" with "b"`,
    );
    const result = capture.result;

    const readAttempt = capture.toolCalls.find(
      (call) =>
        call.name === 'read_file' &&
        capturedToolCallPathMatches(call, 'file_path', fileName),
    );
    const failedTargetAttempt = capture.toolCalls.find(
      (call) =>
        ['read_file', 'edit', 'replace', 'write_file'].includes(call.name) &&
        capturedToolCallPathMatches(call, 'file_path', fileName) &&
        call.success === false,
    );
    const successfulWrite = capture.toolCalls.find(
      (call) =>
        (call.name === 'edit' ||
          call.name === 'replace' ||
          call.name === 'write_file') &&
        call.success === true,
    );

    // The model must attempt the target, and every attempt against it must
    // fail. 'edit' is the canonical edit tool; 'replace' is its legacy alias.
    // If it investigated by reading first, that read must also have failed.
    if (readAttempt?.success) {
      console.error(
        'A read_file attempt succeeded for a non-existent file when it should have failed.',
      );
      printDebugInfo(rig, result);
    }
    if (readAttempt) {
      expect(
        readAttempt.success,
        'If model tries to read the file, that attempt must fail',
      ).toBe(false);
    }

    if (!failedTargetAttempt) {
      console.error(
        'Expected a failed tool attempt against the non-existent file.',
      );
      printDebugInfo(rig, result);
    }
    expect(
      failedTargetAttempt,
      'Expected a failed read, edit, or write attempt against the target',
    ).toBeDefined();

    // CRITICAL: Verify that no matter what the model did, it never successfully
    // edited or wrote anything.
    if (successfulWrite) {
      console.error('A successful write occurred when it should not have.');
      printDebugInfo(rig, result);
    }
    expect(
      successfulWrite,
      'A successful edit or write should not have occurred',
    ).toBeUndefined();
    expect(existsSync(join(rig.testDir!, fileName))).toBe(false);
  });
});
