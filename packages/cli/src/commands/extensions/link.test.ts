/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { linkCommand, handleLink } from './link.js';
import yargs from 'yargs';

const mockInstallExtension = vi.hoisted(() => vi.fn());
const mockSetExtensionScope = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('./utils.js', () => ({
  getExtensionManager: vi.fn().mockResolvedValue({
    installExtension: mockInstallExtension,
    setExtensionScope: mockSetExtensionScope,
  }),
}));

vi.mock('./consent.js', () => ({
  requestConsentNonInteractive: vi.fn().mockResolvedValue(true),
  requestConsentOrFail: vi.fn(),
}));

vi.mock('../../utils/errors.js', () => ({
  getErrorMessage: vi.fn((error: Error) => error.message),
}));

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

describe('extensions link command', () => {
  it('should fail if no path is provided', () => {
    const validationParser = yargs([])
      .command(linkCommand)
      .fail(false)
      .locale('en');
    expect(() => validationParser.parse('link')).toThrow(
      'Not enough non-option arguments: got 0, need at least 1',
    );
  });

  it('should accept a path argument', () => {
    const parser = yargs([]).command(linkCommand).fail(false).locale('en');
    expect(() => parser.parse('link /some/path')).not.toThrow();
  });
});

describe('handleLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should link an extension from a local path', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockInstallExtension.mockResolvedValueOnce({ name: 'linked-extension' });

    await handleLink({
      path: '/some/local/path',
    });

    expect(mockInstallExtension).toHaveBeenCalledWith(
      {
        source: '/some/local/path',
        type: 'link',
      },
      expect.any(Function),
      // The install records the value the link targets, the invoking workspace
      // as the install workspace, and the user scope by default.
      undefined,
      process.cwd(),
      undefined,
      { scope: 'user' },
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "linked-extension" linked successfully and enabled.',
    );

    processExitSpy.mockRestore();
  });

  it('links at workspace scope without changing the shared scope preference', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockInstallExtension.mockResolvedValueOnce({ name: 'linked-extension' });

    await handleLink({ path: '/some/local/path', scope: 'workspace' });

    expect(mockInstallExtension).toHaveBeenCalledWith(
      {
        source: '/some/local/path',
        type: 'link',
      },
      expect.any(Function),
      undefined,
      process.cwd(),
      undefined,
      {
        scope: 'workspace',
        workspacePath: process.cwd(),
        versioned: true,
        declarationOwned: true,
      },
    );
    expect(mockSetExtensionScope).not.toHaveBeenCalled();

    processExitSpy.mockRestore();
  });

  it('should handle errors and exit with code 1', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockInstallExtension.mockRejectedValueOnce(new Error('Link failed'));

    await handleLink({
      path: '/some/local/path',
    });

    expect(mockWriteStderrLine).toHaveBeenCalledWith('Link failed');
    expect(processExitSpy).toHaveBeenCalledWith(1);

    processExitSpy.mockRestore();
  });

  it('does not fail after a link was committed with reload warnings', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    mockInstallExtension.mockRejectedValueOnce(
      Object.assign(new Error('Link committed but could not be reloaded.'), {
        code: 'extension_committed_with_warnings',
        committed: true,
        identity: { id: 'linked-extension', name: 'linked-extension' },
        warnings: [],
      }),
    );

    await handleLink({ path: '/some/local/path' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Warning: Link committed but could not be reloaded.',
    );
    expect(processExitSpy).not.toHaveBeenCalled();

    processExitSpy.mockRestore();
  });
});
