/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { v4 as uuidv4 } from 'uuid';
import * as os from 'os';
import { createDebugLogger } from './debugLogger.js';
import { isInternalPromptId } from './internalPromptIds.js';
import { getRateLimitErrorDetails } from './rateLimit.js';

export const DEFAULT_OPENAI_LOG_RETENTION_DAYS = 7;

const debugLogger = createDebugLogger('OPENAI_LOGGER');
const MAIN_SESSION_PROMPT_ID_DELIMITER = '########';
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface OpenAILogContext {
  promptId?: string;
  sessionId?: string;
}

export function resolveOpenAILogDir(
  customLogDir?: string,
  cwd?: string,
): string {
  const baseCwd = cwd || process.cwd();
  if (!customLogDir) {
    return path.join(baseCwd, 'logs', 'openai');
  }

  let resolvedPath = customLogDir;
  if (customLogDir === '~' || customLogDir.startsWith('~/')) {
    resolvedPath = path.join(os.homedir(), customLogDir.slice(1));
  } else if (!path.isAbsolute(customLogDir)) {
    resolvedPath = path.resolve(baseCwd, customLogDir);
  }
  return path.normalize(resolvedPath);
}

function sanitizeDiagnosticSuffix(
  suffix: string | undefined,
): string | undefined {
  if (!suffix) return undefined;
  const sanitized = suffix
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return sanitized || undefined;
}

function extractSubagentSuffix(promptId: string): string | undefined {
  const parts = promptId.split('#');
  if (parts.length !== 3) return undefined;

  const [, subagentId, turn] = parts;
  if (!subagentId || !turn || !/^\d+$/.test(turn)) {
    return undefined;
  }

  return `subagent-${subagentId}`;
}

function promptIdSuffixForFilename(
  promptId: string | undefined,
): string | undefined {
  if (!promptId) return undefined;
  if (isInternalPromptId(promptId)) {
    return sanitizeDiagnosticSuffix(promptId);
  }
  return sanitizeDiagnosticSuffix(extractSubagentSuffix(promptId));
}

function sessionIdFromPromptId(
  promptId: string | undefined,
): string | undefined {
  if (!promptId) return undefined;

  const mainSessionDelimiterIndex = promptId.indexOf(
    MAIN_SESSION_PROMPT_ID_DELIMITER,
  );
  if (mainSessionDelimiterIndex > 0) {
    return promptId.slice(0, mainSessionDelimiterIndex);
  }

  if (UUID_PATTERN.test(promptId)) {
    return promptId;
  }

  const parts = promptId.split('#');
  if (parts.length >= 3 && parts[0]) {
    return parts[0];
  }

  return undefined;
}

function contextForPromptId(
  promptId: string | undefined,
): OpenAILogContext | null {
  const trimmedPromptId = promptId?.trim();
  const sessionId = sessionIdFromPromptId(trimmedPromptId);

  if (!trimmedPromptId && !sessionId) {
    return null;
  }

  return {
    ...(trimmedPromptId ? { promptId: trimmedPromptId } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function getErrorRequestId(error: Error): string | undefined {
  const source = error as {
    requestID?: unknown;
    request_id?: unknown;
    requestId?: unknown;
    response_id?: unknown;
  };
  return (
    getString(source.requestID) ??
    getString(source.request_id) ??
    getString(source.requestId) ??
    getString(source.response_id) ??
    getRateLimitErrorDetails(error).requestId
  );
}

function serializeError(error: Error): {
  message: string;
  stack?: string;
  requestId?: string;
} {
  const requestId = getErrorRequestId(error);
  return {
    message: error.message,
    stack: error.stack,
    ...(requestId ? { requestId } : {}),
  };
}

/**
 * Logger specifically for OpenAI API requests and responses
 */
export class OpenAILogger {
  private logDir: string;
  private initialized: boolean = false;

  /**
   * Creates a new OpenAI logger
   * @param customLogDir Optional custom log directory path (supports relative paths, absolute paths, and ~ expansion)
   * @param cwd Optional working directory for resolving relative paths. Defaults to process.cwd().
   *            In ACP mode, process.cwd() may be '/' (filesystem root), so callers should
   *            pass the project working directory from Config.getWorkingDir().
   */
  constructor(customLogDir?: string, cwd?: string) {
    this.logDir = resolveOpenAILogDir(customLogDir, cwd);
  }

  /**
   * Initialize the logger by creating the log directory if it doesn't exist
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      await fs.mkdir(this.logDir, { recursive: true });
      this.initialized = true;
    } catch (error) {
      debugLogger.error('Failed to initialize OpenAI logger:', error);
      throw new Error(`Failed to initialize OpenAI logger: ${error}`);
    }
  }

  /**
   * Logs an OpenAI API request and its response
   * @param request The request sent to OpenAI
   * @param response The response received from OpenAI
   * @param error Optional error if the request failed
   * @param promptId Optional prompt id; internal and subagent prompt ids are
   *                 appended to the filename after timestamp and id.
   * @returns The file path where the log was written
   */
  async logInteraction(
    request: unknown,
    response?: unknown,
    error?: Error,
    promptId?: string,
  ): Promise<string> {
    if (!this.initialized) {
      await this.initialize();
    }

    const timestamp = new Date().toISOString().replace(/:/g, '-');
    const id = uuidv4().slice(0, 8);
    const promptIdSuffix = promptIdSuffixForFilename(promptId);
    const filename = promptIdSuffix
      ? `openai-${timestamp}-${id}-${promptIdSuffix}.json`
      : `openai-${timestamp}-${id}.json`;
    const filePath = path.join(this.logDir, filename);

    const logData = {
      timestamp: new Date().toISOString(),
      request,
      response: response || null,
      error: error ? serializeError(error) : null,
      context: contextForPromptId(promptId),
      system: {
        hostname: os.hostname(),
        platform: os.platform(),
        release: os.release(),
        nodeVersion: process.version,
      },
    };

    try {
      await fs.writeFile(filePath, JSON.stringify(logData, null, 2), 'utf-8');
      return filePath;
    } catch (writeError) {
      debugLogger.error('Failed to write OpenAI log file:', writeError);
      throw new Error(`Failed to write OpenAI log file: ${writeError}`);
    }
  }

  /**
   * Get all logged interactions
   * @param limit Optional limit on the number of log files to return (sorted by most recent first)
   * @returns Array of log file paths
   */
  async getLogFiles(limit?: number): Promise<string[]> {
    if (!this.initialized) {
      await this.initialize();
    }

    try {
      const files = await fs.readdir(this.logDir);
      const logFiles = files
        .filter((file) => file.startsWith('openai-') && file.endsWith('.json'))
        .map((file) => path.join(this.logDir, file))
        .sort()
        .reverse();

      return limit === undefined ? logFiles : logFiles.slice(0, limit);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      debugLogger.error('Failed to read OpenAI log directory:', error);
      return [];
    }
  }

  /**
   * Read a specific log file
   * @param filePath The path to the log file
   * @returns The log file content
   */
  async readLogFile(filePath: string): Promise<unknown> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      return JSON.parse(content);
    } catch (error) {
      debugLogger.error(`Failed to read log file ${filePath}:`, error);
      throw new Error(`Failed to read log file: ${error}`);
    }
  }
}

// Create a singleton instance for easy import
export const openaiLogger = new OpenAILogger();
