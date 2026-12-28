/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { getErrorMessage } from '../utils/errors.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { credentialsBindToConfiguredUrl } from './oauth-utils.js';
import type {
  OAuthToken,
  OAuthCredentials,
  TokenStorage,
} from './token-storage/types.js';
import { HybridTokenStorage } from './token-storage/hybrid-token-storage.js';
import {
  DEFAULT_SERVICE_NAME,
  FORCE_ENCRYPTED_FILE_ENV_VAR,
} from './token-storage/index.js';

const debugLogger = createDebugLogger('MCP_OAUTH');

let didWarnPlaintextTokenStorage = false;

function warnPlaintextTokenStorage(tokenFile: string): void {
  if (didWarnPlaintextTokenStorage) {
    return;
  }
  didWarnPlaintextTokenStorage = true;
  const message =
    `MCP OAuth tokens are stored unencrypted at ${tokenFile}. ` +
    `Set ${FORCE_ENCRYPTED_FILE_ENV_VAR}=true to require encrypted file storage.`;
  debugLogger.warn(message);
  try {
    process.stderr.write(`Warning: ${message}\n`);
  } catch {
    // Stderr is best-effort; token persistence has already succeeded.
  }
}

/**
 * Class for managing MCP OAuth token storage and retrieval.
 */
export class MCPOAuthTokenStorage implements TokenStorage {
  private readonly hybridTokenStorage = new HybridTokenStorage(
    DEFAULT_SERVICE_NAME,
  );
  private readonly useEncryptedFile =
    process.env[FORCE_ENCRYPTED_FILE_ENV_VAR] === 'true';

  /**
   * Get the path to the token storage file.
   *
   * @returns The full path to the token storage file
   */
  private getTokenFilePath(): string {
    return Storage.getMcpOAuthTokensPath();
  }

  /**
   * Ensure the config directory exists.
   */
  private async ensureConfigDir(): Promise<void> {
    const configDir = path.dirname(this.getTokenFilePath());
    await fs.mkdir(configDir, { recursive: true });
  }

  private async readPlaintextCredentials(
    credentials = new Map<string, OAuthCredentials>(),
  ): Promise<Map<string, OAuthCredentials>> {
    try {
      const data = await fs.readFile(this.getTokenFilePath(), 'utf-8');
      const tokens = JSON.parse(data) as OAuthCredentials[];
      for (const token of tokens) {
        credentials.set(token.serverName, token);
      }
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error('Token file corrupted');
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return credentials;
  }

  /**
   * Load all stored MCP OAuth tokens.
   *
   * @returns A map of server names to credentials
   */
  async getAllCredentials(): Promise<Map<string, OAuthCredentials>> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.getAllCredentials();
    }
    // Preserve credentials read before a malformed entry for legacy callers.
    const tokenMap = new Map<string, OAuthCredentials>();
    try {
      await this.readPlaintextCredentials(tokenMap);
    } catch (error) {
      debugLogger.error(
        `Failed to load MCP OAuth tokens: ${getErrorMessage(error)}`,
      );
    }
    return tokenMap;
  }

  async listServers(): Promise<string[]> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.listServers();
    }
    const tokens = await this.getAllCredentials();
    return Array.from(tokens.keys());
  }

  async setCredentials(credentials: OAuthCredentials): Promise<void> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.setCredentials(credentials);
    }
    const tokens = await this.getAllCredentials();
    tokens.set(credentials.serverName, credentials);

    const tokenArray = Array.from(tokens.values());
    const tokenFile = this.getTokenFilePath();

    try {
      await atomicWriteFile(tokenFile, JSON.stringify(tokenArray, null, 2), {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });
      warnPlaintextTokenStorage(tokenFile);
    } catch (error) {
      debugLogger.error(
        `Failed to save MCP OAuth token: ${getErrorMessage(error)}`,
      );
      throw error;
    }
  }

  /**
   * Save a token for a specific MCP server.
   *
   * @param serverName The name of the MCP server
   * @param token The OAuth token to save
   * @param clientId Optional client ID used for this token
   * @param tokenUrl Optional token URL used for this token
   * @param mcpServerUrl Optional MCP server URL
   */
  async saveToken(
    serverName: string,
    token: OAuthToken,
    clientId?: string,
    tokenUrl?: string,
    mcpServerUrl?: string,
  ): Promise<void> {
    await this.ensureConfigDir();

    const credential: OAuthCredentials = {
      serverName,
      token,
      clientId,
      tokenUrl,
      mcpServerUrl,
      updatedAt: Date.now(),
    };

    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.setCredentials(credential);
    }
    await this.setCredentials(credential);
  }

  /**
   * Get a token for a specific MCP server.
   *
   * @param serverName The name of the MCP server
   * @returns The stored credentials or null if not found
   */
  async getCredentials(serverName: string): Promise<OAuthCredentials | null> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.getCredentials(serverName);
    }
    const tokens = await this.getAllCredentials();
    return tokens.get(serverName) || null;
  }

  /** An expired token is still a saved login. Only missing credentials return null. */
  async getSavedCredentials(
    serverName: string,
  ): Promise<OAuthCredentials | null> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.getCredentials(serverName, {
        includeExpired: true,
        allowMissing: true,
      });
    }
    return (await this.readPlaintextCredentials()).get(serverName) ?? null;
  }

  /**
   * Remove a token for a specific MCP server.
   *
   * @param serverName The name of the MCP server
   */
  async deleteCredentials(serverName: string): Promise<void> {
    await this.deleteStoredCredentials(serverName);
  }

  async deleteCredentialsForEndpoint(
    serverName: string,
    endpoint: string,
  ): Promise<OAuthCredentials | null> {
    return this.deleteStoredCredentials(serverName, endpoint);
  }

  private async deleteStoredCredentials(
    serverName: string,
    endpoint?: string,
  ): Promise<OAuthCredentials | null> {
    if (this.useEncryptedFile) {
      const credentials =
        endpoint === undefined
          ? null
          : await this.getSavedCredentials(serverName);
      if (
        endpoint !== undefined &&
        (credentials?.serverName !== serverName ||
          !credentialsBindToConfiguredUrl(credentials, { httpUrl: endpoint }))
      ) {
        return null;
      }
      await this.hybridTokenStorage.deleteCredentials(serverName);
      return credentials;
    }
    const tokens =
      endpoint === undefined
        ? await this.getAllCredentials()
        : await this.readPlaintextCredentials();
    const credentials = tokens.get(serverName);
    if (
      !credentials ||
      (endpoint !== undefined &&
        !credentialsBindToConfiguredUrl(credentials, { httpUrl: endpoint }))
    ) {
      return null;
    }

    tokens.delete(serverName);
    const tokenFile = this.getTokenFilePath();
    try {
      if (tokens.size === 0) {
        await fs.unlink(tokenFile);
      } else {
        const tokenArray = Array.from(tokens.values());
        await atomicWriteFile(tokenFile, JSON.stringify(tokenArray, null, 2), {
          mode: 0o600,
          forceMode: true,
          noFollow: true,
        });
        warnPlaintextTokenStorage(tokenFile);
      }
      return credentials;
    } catch (error) {
      debugLogger.error(
        `Failed to remove MCP OAuth token: ${getErrorMessage(error)}`,
      );
      if (endpoint !== undefined) throw error;
      return null;
    }
  }

  /**
   * Check if a token is expired.
   *
   * @param token The token to check
   * @returns True if the token is expired
   */
  isTokenExpired(token: OAuthToken): boolean {
    if (!token.expiresAt) {
      return false; // No expiry, assume valid
    }

    // Add a 5-minute buffer to account for clock skew
    const bufferMs = 5 * 60 * 1000;
    return Date.now() + bufferMs >= token.expiresAt;
  }

  /**
   * Clear all stored MCP OAuth tokens.
   */
  async clearAll(): Promise<void> {
    if (this.useEncryptedFile) {
      return this.hybridTokenStorage.clearAll();
    }
    try {
      const tokenFile = this.getTokenFilePath();
      await fs.unlink(tokenFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        debugLogger.error(
          `Failed to clear MCP OAuth tokens: ${getErrorMessage(error)}`,
        );
      }
    }
  }
}
