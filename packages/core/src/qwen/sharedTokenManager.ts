/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { promises as fs, readFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';

import type { IQwenOAuth2Client } from './qwenOAuth2.js';
import {
  type QwenCredentials,
  type TokenRefreshData,
  type ErrorData,
  isErrorResponse,
  CredentialsClearRequiredError,
} from './qwenOAuth2.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { Storage } from '../config/storage.js';

const debugLogger = createDebugLogger('QWEN_OAUTH');

// File System Configuration
const QWEN_CREDENTIAL_FILENAME = 'oauth_creds.json';
const QWEN_LOCK_FILENAME = 'oauth_creds.lock';

// Token and Cache Configuration
const TOKEN_REFRESH_BUFFER_MS = 30 * 1000; // 30 seconds
// Must exceed QWEN_OAUTH_REFRESH_TIMEOUT_MS so an in-flight refresh keeps its lock.
const LOCK_TIMEOUT_MS = 35_000;
const CACHE_CHECK_INTERVAL_MS = 5000; // 5 seconds cache check interval (increased from 1 second)

// Login and logout must not wait for a network refresh. Serialize only
// credential publication and the refresh's final compare-and-write.
export async function withQwenCredentialWriteLock<T>(
  filePath: string,
  write: () => Promise<T>,
): Promise<T> {
  const release = await lockfile.lock(filePath, {
    realpath: false,
    retries: { retries: 10, minTimeout: 10, maxTimeout: 100 },
    onCompromised: (error) => debugLogger.warn('Credential lock lost', error),
  });
  try {
    return await write();
  } finally {
    await release().catch((error) =>
      debugLogger.warn('Credential unlock failed', error),
    );
  }
}

// Lock acquisition configuration (can be overridden for testing)
interface LockConfig {
  maxAttempts: number;
  attemptInterval: number;
  // Add exponential backoff parameters
  maxInterval: number;
}

const DEFAULT_LOCK_CONFIG: LockConfig = {
  maxAttempts: 20, // Reduced from 50 to prevent excessive waiting
  attemptInterval: 100, // Reduced from 200ms to check more frequently
  maxInterval: 2000, // Maximum interval for exponential backoff
};

/**
 * Token manager error types for better error classification
 */
export enum TokenError {
  REFRESH_FAILED = 'REFRESH_FAILED',
  NO_REFRESH_TOKEN = 'NO_REFRESH_TOKEN',
  LOCK_TIMEOUT = 'LOCK_TIMEOUT',
  FILE_ACCESS_ERROR = 'FILE_ACCESS_ERROR',
  NETWORK_ERROR = 'NETWORK_ERROR',
}

/**
 * Custom error class for token manager operations
 */
export class TokenManagerError extends Error {
  constructor(
    public type: TokenError,
    message: string,
    public originalError?: unknown,
  ) {
    super(message);
    this.name = 'TokenManagerError';
  }
}

/**
 * Interface for the memory cache state
 */
interface MemoryCache {
  credentials: QwenCredentials | null;
  fileModTime: number;
  lastCheck: number;
}

/**
 * Validates that the given data is a valid QwenCredentials object
 *
 * @param data - The data to validate
 * @returns The validated credentials object
 * @throws Error if the data is invalid
 */
function validateCredentials(data: unknown): QwenCredentials {
  if (!data || typeof data !== 'object') {
    throw new Error('Invalid credentials format');
  }

  const creds = data as Partial<QwenCredentials>;
  const requiredFields = [
    'access_token',
    'refresh_token',
    'token_type',
  ] as const;

  // Check required string fields
  for (const field of requiredFields) {
    if (!creds[field] || typeof creds[field] !== 'string') {
      throw new Error(`Invalid credentials: missing ${field}`);
    }
  }

  // Check expiry_date
  if (!creds.expiry_date || typeof creds.expiry_date !== 'number') {
    throw new Error('Invalid credentials: missing expiry_date');
  }

  return creds as QwenCredentials;
}

/**
 * Manages OAuth tokens across multiple processes using file-based caching and locking
 */
export class SharedTokenManager {
  private static instance: SharedTokenManager | null = null;

  /**
   * In-memory cache for credentials and file state tracking
   */
  private memoryCache: MemoryCache = {
    credentials: null,
    fileModTime: 0,
    lastCheck: 0,
  };

  /**
   * Promise tracking any ongoing token refresh operation
   */
  private refreshPromise: Promise<QwenCredentials> | null = null;

  /**
   * Promise tracking any ongoing file check operation to prevent concurrent checks
   */
  private checkPromise: Promise<void> | null = null;

  /**
   * Whether cleanup handlers have been registered
   */
  private cleanupHandlersRegistered = false;

  /**
   * Reference to cleanup functions for proper removal
   */
  private cleanupFunction: (() => void) | null = null;

  /**
   * Ownership token of the lock file this instance currently holds, or null
   * when it holds no lock. Used to avoid deleting another process's lock.
   * Refreshes are deduplicated through `refreshPromise`, so a single instance
   * never holds two locks at once.
   */
  private lockOwnerId: string | null = null;

  /**
   * Lock configuration for testing purposes
   */
  private lockConfig: LockConfig = DEFAULT_LOCK_CONFIG;

  /**
   * Private constructor for singleton pattern
   */
  private constructor() {
    this.registerCleanupHandlers();
  }

  /**
   * Get the singleton instance
   * @returns The shared token manager instance
   */
  static getInstance(): SharedTokenManager {
    if (!SharedTokenManager.instance) {
      SharedTokenManager.instance = new SharedTokenManager();
    }
    return SharedTokenManager.instance;
  }

  /**
   * Set up handlers to clean up lock files when the process exits
   */
  private registerCleanupHandlers(): void {
    if (this.cleanupHandlersRegistered) {
      return;
    }

    this.cleanupFunction = () => {
      if (this.lockOwnerId === null) {
        return;
      }

      try {
        const lockPath = this.getLockFilePath();
        // Only remove the lock while this process still owns it. Our lock may
        // have been evicted as stale and replaced by another process's lock.
        if (readFileSync(lockPath, 'utf8') === this.lockOwnerId) {
          // Use synchronous unlink for process exit handlers
          unlinkSync(lockPath);
        }
        this.lockOwnerId = null;
      } catch (error) {
        // A missing lock means ownership has already ended; any other failure
        // keeps the token so a later handler invocation can retry.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          this.lockOwnerId = null;
        }
      }
    };

    process.on('exit', this.cleanupFunction);
    process.on('SIGINT', this.cleanupFunction);
    process.on('SIGTERM', this.cleanupFunction);
    process.on('uncaughtException', this.cleanupFunction);
    process.on('unhandledRejection', this.cleanupFunction);

    this.cleanupHandlersRegistered = true;
  }

  /**
   * Get valid OAuth credentials, refreshing them if necessary
   *
   * @param qwenClient - The OAuth2 client instance
   * @param forceRefresh - If true, refresh token even if current one is still valid
   * @returns Promise resolving to valid credentials
   * @throws TokenManagerError if unable to obtain valid credentials
   */
  async getValidCredentials(
    qwenClient: IQwenOAuth2Client,
    forceRefresh = false,
  ): Promise<QwenCredentials> {
    try {
      // Check if credentials file has been updated by other sessions
      await this.checkAndReloadIfNeeded(qwenClient);

      // Return valid cached credentials if available (unless force refresh is requested)
      if (
        !forceRefresh &&
        this.memoryCache.credentials &&
        this.isTokenValid(this.memoryCache.credentials)
      ) {
        return this.memoryCache.credentials;
      }

      // Use a local promise variable to avoid race conditions
      let currentRefreshPromise = this.refreshPromise;

      if (!currentRefreshPromise) {
        // Start new refresh operation with distributed locking
        currentRefreshPromise = this.performTokenRefresh(
          qwenClient,
          forceRefresh,
        );
        this.refreshPromise = currentRefreshPromise;
      }

      try {
        // Wait for the refresh to complete
        const result = await currentRefreshPromise;
        return result;
      } finally {
        if (this.refreshPromise === currentRefreshPromise) {
          this.refreshPromise = null;
        }
      }
    } catch (error) {
      // Convert generic errors to TokenManagerError for better error handling
      if (error instanceof TokenManagerError) {
        throw error;
      }

      throw new TokenManagerError(
        TokenError.REFRESH_FAILED,
        `Failed to get valid credentials: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }
  }

  /**
   * Check if the credentials file was updated by another process and reload if so
   * Uses promise-based locking to prevent concurrent file checks
   */
  private async checkAndReloadIfNeeded(
    qwenClient?: IQwenOAuth2Client,
  ): Promise<void> {
    // If there's already an ongoing check, wait for it to complete
    if (this.checkPromise) {
      await this.checkPromise;
      return;
    }

    // If there's an ongoing refresh, skip the file check as refresh will handle it
    if (this.refreshPromise) {
      return;
    }

    const now = Date.now();

    // Limit check frequency to avoid excessive disk I/O
    if (now - this.memoryCache.lastCheck < CACHE_CHECK_INTERVAL_MS) {
      return;
    }

    // Start the check operation and store the promise
    this.checkPromise = this.performFileCheck(qwenClient, now);

    try {
      await this.checkPromise;
    } finally {
      this.checkPromise = null;
    }
  }

  /**
   * Utility method to add timeout to any promise operation
   * Properly cleans up the timeout when the promise completes
   */
  private withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    operationType = 'Operation',
  ): Promise<T> {
    let timeoutId: NodeJS.Timeout;

    return Promise.race([
      promise.finally(() => {
        // Clear timeout when main promise completes (success or failure)
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
      }),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () =>
            reject(
              new Error(`${operationType} timed out after ${timeoutMs}ms`),
            ),
          timeoutMs,
        );
      }),
    ]);
  }

  /**
   * Perform the actual file check and reload operation
   * This is separated to enable proper promise-based synchronization
   */
  private async performFileCheck(
    qwenClient: IQwenOAuth2Client | undefined,
    checkTime: number,
  ): Promise<void> {
    // Update lastCheck atomically at the start to prevent other calls from proceeding
    this.memoryCache.lastCheck = checkTime;

    try {
      const filePath = this.getCredentialFilePath();

      const stats = await this.withTimeout(
        fs.stat(filePath),
        3000,
        'File operation',
      );
      const fileModTime = stats.mtimeMs;

      // Reload credentials if file has been modified since last cache
      if (fileModTime > this.memoryCache.fileModTime) {
        await this.reloadCredentialsFromFile(qwenClient);
        // Update fileModTime only after successful reload
        this.memoryCache.fileModTime = fileModTime;
      }
    } catch (error) {
      // Handle file access errors
      if (
        error instanceof Error &&
        'code' in error &&
        error.code !== 'ENOENT'
      ) {
        // Clear cache atomically for non-missing file errors
        this.updateCacheState(null, 0, checkTime);

        throw new TokenManagerError(
          TokenError.FILE_ACCESS_ERROR,
          `Failed to access credentials file: ${error.message}`,
          error,
        );
      }

      // For missing files (ENOENT), just reset file modification time
      // but keep existing valid credentials in memory if they exist
      this.memoryCache.fileModTime = 0;
    }
  }

  /**
   * Force a file check without time-based throttling (used during refresh operations)
   */
  private async forceFileCheck(qwenClient?: IQwenOAuth2Client): Promise<void> {
    try {
      const filePath = this.getCredentialFilePath();
      const stats = await fs.stat(filePath);
      const fileModTime = stats.mtimeMs;

      // Reload credentials if file has been modified since last cache
      if (fileModTime > this.memoryCache.fileModTime) {
        await this.reloadCredentialsFromFile(qwenClient);
        // Update cache state atomically
        this.memoryCache.fileModTime = fileModTime;
        this.memoryCache.lastCheck = Date.now();
      }
    } catch (error) {
      // Handle file access errors
      if (
        error instanceof Error &&
        'code' in error &&
        error.code !== 'ENOENT'
      ) {
        // Clear cache atomically for non-missing file errors
        this.updateCacheState(null, 0);

        throw new TokenManagerError(
          TokenError.FILE_ACCESS_ERROR,
          `Failed to access credentials file during refresh: ${error.message}`,
          error,
        );
      }

      // For missing files (ENOENT), just reset file modification time
      this.memoryCache.fileModTime = 0;
    }
  }

  /**
   * Load credentials from the file system into memory cache and sync with qwenClient
   */
  private async reloadCredentialsFromFile(
    qwenClient?: IQwenOAuth2Client,
  ): Promise<void> {
    try {
      const filePath = this.getCredentialFilePath();
      const content = await fs.readFile(filePath, 'utf-8');
      const parsedData = JSON.parse(content);
      const credentials = validateCredentials(parsedData);

      // Store previous state for rollback
      const previousCredentials = this.memoryCache.credentials;

      // Update memory cache first
      this.memoryCache.credentials = credentials;

      // Sync with qwenClient atomically - rollback on failure
      try {
        if (qwenClient) {
          qwenClient.setCredentials(credentials);
        }
      } catch (clientError) {
        // Rollback memory cache on client sync failure
        this.memoryCache.credentials = previousCredentials;
        throw clientError;
      }
    } catch (error) {
      // Log validation errors for debugging but don't throw
      if (
        error instanceof Error &&
        error.message.includes('Invalid credentials')
      ) {
        debugLogger.warn(
          `Failed to validate credentials file: ${error.message}`,
        );
      }
      // Clear credentials but preserve other cache state
      this.memoryCache.credentials = null;
    }
  }

  /**
   * Refresh the OAuth token using file locking to prevent concurrent refreshes
   *
   * @param qwenClient - The OAuth2 client instance
   * @param forceRefresh - If true, skip checking if token is already valid after getting lock
   * @returns Promise resolving to refreshed credentials
   * @throws TokenManagerError if refresh fails or lock cannot be acquired
   */
  private async performTokenRefresh(
    qwenClient: IQwenOAuth2Client,
    forceRefresh = false,
  ): Promise<QwenCredentials> {
    const startTime = Date.now();
    const lockPath = this.getLockFilePath();
    let lockAcquired = false;

    try {
      // Check if we have a refresh token before attempting refresh
      if (
        !this.memoryCache.credentials?.refresh_token &&
        !qwenClient.getCredentials().refresh_token
      ) {
        throw new TokenManagerError(
          TokenError.NO_REFRESH_TOKEN,
          'No refresh token available for token refresh',
        );
      }

      // Acquire distributed file lock
      await this.acquireLock(lockPath);
      lockAcquired = true;

      // Check if the operation is taking too long
      const lockAcquisitionTime = Date.now() - startTime;
      if (lockAcquisitionTime > 5000) {
        // 5 seconds warning threshold
        debugLogger.warn(
          `Token refresh lock acquisition took ${lockAcquisitionTime}ms`,
        );
      }

      // Double-check if another process already refreshed the token (unless force refresh is requested)
      // Skip the time-based throttling since we're already in a locked refresh operation
      await this.forceFileCheck(qwenClient);

      // Use refreshed credentials if they're now valid (unless force refresh is requested)
      if (
        !forceRefresh &&
        this.memoryCache.credentials &&
        this.isTokenValid(this.memoryCache.credentials)
      ) {
        // No need to call qwenClient.setCredentials here as checkAndReloadIfNeeded already did it
        return this.memoryCache.credentials;
      }

      // A new client may have missed the file read. Use the credentials
      // checked under the lock, including any rotation by another process.
      if (this.memoryCache.fileModTime && this.memoryCache.credentials) {
        qwenClient.setCredentials(this.memoryCache.credentials);
      }
      const currentCredentials = qwenClient.getCredentials();
      if (!currentCredentials.refresh_token) {
        throw new TokenManagerError(
          TokenError.NO_REFRESH_TOKEN,
          'No refresh token available for token refresh',
        );
      }
      const hadStoredCredentials = this.memoryCache.credentials !== null;
      const response = await qwenClient
        .refreshAccessToken()
        .catch((error: unknown) => {
          if (error instanceof CredentialsClearRequiredError) return error;
          throw error;
        });

      // Check if the token refresh is taking too long
      const totalOperationTime = Date.now() - startTime;
      if (totalOperationTime > 10000) {
        // 10 seconds warning threshold
        debugLogger.warn(
          `Token refresh operation took ${totalOperationTime}ms`,
        );
      }

      const filePath = this.getCredentialFilePath();
      return await withQwenCredentialWriteLock(filePath, async () => {
        // A device login can replace the file while the HTTP request is in
        // flight, even within the same mtime tick. Compare both tokens.
        await this.reloadCredentialsFromFile();
        const latest = this.memoryCache.credentials;
        if (
          latest &&
          (latest.access_token !== currentCredentials.access_token ||
            latest.refresh_token !== currentCredentials.refresh_token)
        ) {
          qwenClient.setCredentials(latest);
          return latest;
        }
        if (!latest && hadStoredCredentials) {
          qwenClient.setCredentials({});
          throw new TokenManagerError(
            TokenError.NO_REFRESH_TOKEN,
            'Credentials removed during refresh',
          );
        }
        if (response instanceof CredentialsClearRequiredError) {
          if (latest) await fs.unlink(filePath);
          this.updateCacheState(null, 0, 0);
          qwenClient.setCredentials({});
          throw new TokenManagerError(
            TokenError.REFRESH_FAILED,
            response.message,
            response,
          );
        }
        if (!response || isErrorResponse(response)) {
          const errorData = response as ErrorData;
          throw new TokenManagerError(
            TokenError.REFRESH_FAILED,
            `Token refresh failed: ${errorData?.error || 'Unknown error'} - ${errorData?.error_description || 'No details provided'}`,
          );
        }

        const tokenData = response as TokenRefreshData;

        if (!tokenData.access_token) {
          throw new TokenManagerError(
            TokenError.REFRESH_FAILED,
            'Failed to refresh access token: no token returned',
          );
        }

        // Create updated credentials object
        const credentials: QwenCredentials = {
          access_token: tokenData.access_token,
          token_type: tokenData.token_type,
          refresh_token:
            tokenData.refresh_token || currentCredentials.refresh_token,
          resource_url: tokenData.resource_url,
          expiry_date: Date.now() + tokenData.expires_in * 1000,
        };

        // Update memory cache and client credentials atomically
        this.memoryCache.credentials = credentials;
        qwenClient.setCredentials(credentials);

        // Persist to file and update modification time
        await this.saveCredentialsToFile(credentials);

        return credentials;
      });
    } catch (error) {
      if (error instanceof TokenManagerError) {
        throw error;
      }

      // Handle network-related errors
      if (
        error instanceof Error &&
        (error.message.includes('fetch') ||
          error.message.includes('network') ||
          error.message.includes('timeout'))
      ) {
        throw new TokenManagerError(
          TokenError.NETWORK_ERROR,
          `Network error during token refresh: ${error.message}`,
          error,
        );
      }

      throw new TokenManagerError(
        TokenError.REFRESH_FAILED,
        `Unexpected error during token refresh: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    } finally {
      // Only release the file lock if it was successfully acquired
      if (lockAcquired) {
        await this.releaseLock(lockPath);
      }
    }
  }

  /**
   * Save credentials to file and update the cached file modification time
   *
   * @param credentials - The credentials to save
   */
  private async saveCredentialsToFile(
    credentials: QwenCredentials,
  ): Promise<void> {
    const filePath = this.getCredentialFilePath();
    const dirPath = path.dirname(filePath);

    // Create directory with restricted permissions
    try {
      await this.withTimeout(
        fs.mkdir(dirPath, { recursive: true, mode: 0o700 }),
        5000,
        'File operation',
      );
    } catch (error) {
      throw new TokenManagerError(
        TokenError.FILE_ACCESS_ERROR,
        `Failed to create credentials directory: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }

    const credString = JSON.stringify(credentials, null, 2);

    try {
      // Don't wrap atomicWriteFile in withTimeout: a timeout would reject
      // our caller while the rename can still complete after the lock is
      // released, potentially overwriting another process's newer
      // credentials. Atomic write is durable by design — accept whatever
      // latency the I/O takes. (See PR #4095 Phase 2 Codex review round 3.)
      await atomicWriteFile(filePath, credString, {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });

      // Update cached file modification time atomically after successful write
      const stats = await this.withTimeout(
        fs.stat(filePath),
        5000,
        'File operation',
      );
      this.memoryCache.fileModTime = stats.mtimeMs;
    } catch (error) {
      throw new TokenManagerError(
        TokenError.FILE_ACCESS_ERROR,
        `Failed to write credentials file: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }
  }

  /**
   * Check if the token is valid and not expired
   *
   * @param credentials - The credentials to validate
   * @returns true if token is valid and not expired, false otherwise
   */
  private isTokenValid(credentials: QwenCredentials): boolean {
    if (!credentials.expiry_date || !credentials.access_token) {
      return false;
    }
    return Date.now() < credentials.expiry_date - TOKEN_REFRESH_BUFFER_MS;
  }

  /**
   * Get the full path to the credentials file
   *
   * @returns The absolute path to the credentials file
   */
  private getCredentialFilePath(): string {
    return path.join(Storage.getGlobalQwenDir(), QWEN_CREDENTIAL_FILENAME);
  }

  /**
   * Get the full path to the lock file
   *
   * @returns The absolute path to the lock file
   */
  private getLockFilePath(): string {
    return path.join(Storage.getGlobalQwenDir(), QWEN_LOCK_FILENAME);
  }

  /**
   * Acquire a file lock to prevent other processes from refreshing tokens simultaneously
   *
   * @param lockPath - Path to the lock file
   * @throws TokenManagerError if lock cannot be acquired within timeout period
   */
  private async acquireLock(lockPath: string): Promise<void> {
    const { maxAttempts, attemptInterval, maxInterval } = this.lockConfig;
    const lockId = randomUUID(); // Use random UUID instead of PID for security

    let currentInterval = attemptInterval;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        // Attempt to create lock file atomically (exclusive mode)
        await fs.writeFile(lockPath, lockId, { flag: 'wx' });
        this.lockOwnerId = lockId;
        return; // Successfully acquired lock
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          // Lock file already exists, check if it's stale
          try {
            const stats = await fs.stat(lockPath);
            const lockAge = Date.now() - stats.mtimeMs;

            // Remove stale locks that exceed timeout
            if (lockAge > LOCK_TIMEOUT_MS) {
              // Use atomic rename operation to avoid race condition
              const tempPath = `${lockPath}.stale.${randomUUID()}`;
              try {
                // Atomic move to temporary location
                await fs.rename(lockPath, tempPath);
                // Clean up the temporary file
                await fs.unlink(tempPath);
                debugLogger.warn(
                  `Removed stale lock file: ${lockPath} (age: ${lockAge}ms)`,
                );
                continue; // Retry lock acquisition immediately
              } catch (renameError) {
                // Lock might have been removed by another process, continue trying
                debugLogger.warn(
                  `Failed to remove stale lock file ${lockPath}: ${renameError instanceof Error ? renameError.message : String(renameError)}`,
                );
                // Continue - the lock might have been removed by another process
              }
            }
          } catch (statError) {
            // Can't stat lock file, it might have been removed, continue trying
            debugLogger.warn(
              `Failed to stat lock file ${lockPath}: ${statError instanceof Error ? statError.message : String(statError)}`,
            );
          }

          // Wait before retrying with exponential backoff
          await new Promise((resolve) => setTimeout(resolve, currentInterval));
          // Increase interval for next attempt (exponential backoff), but cap at maxInterval
          currentInterval = Math.min(currentInterval * 1.5, maxInterval);
        } else {
          throw new TokenManagerError(
            TokenError.FILE_ACCESS_ERROR,
            `Failed to create lock file: ${error instanceof Error ? error.message : String(error)}`,
            error,
          );
        }
      }
    }

    throw new TokenManagerError(
      TokenError.LOCK_TIMEOUT,
      'Failed to acquire file lock for token refresh: timeout exceeded',
    );
  }

  /**
   * Release the file lock
   *
   * @param lockPath - Path to the lock file
   */
  private async releaseLock(lockPath: string): Promise<void> {
    const ownerId = this.lockOwnerId;
    try {
      // Only remove the lock while this process still owns it. A slow refresh
      // may have let another process evict our lock and take over.
      if (
        ownerId !== null &&
        (await fs.readFile(lockPath, 'utf8')) === ownerId
      ) {
        await fs.unlink(lockPath);
      }
      this.lockOwnerId = null;
    } catch (error) {
      // A missing lock means ownership has already ended; any other failure
      // keeps the token so the exit handler can retry.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.lockOwnerId = null;
      } else {
        debugLogger.warn(
          `Failed to release lock file ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /**
   * Atomically update cache state to prevent inconsistent intermediate states
   * @param credentials - New credentials to cache
   * @param fileModTime - File modification time
   * @param lastCheck - Last check timestamp (optional, defaults to current time)
   */
  private updateCacheState(
    credentials: QwenCredentials | null,
    fileModTime: number,
    lastCheck?: number,
  ): void {
    this.memoryCache = {
      credentials,
      fileModTime,
      lastCheck: lastCheck ?? Date.now(),
    };
  }

  /**
   * Clear all cached data and reset the manager to initial state
   */
  clearCache(): void {
    this.updateCacheState(null, 0, 0);
    this.refreshPromise = null;
    this.checkPromise = null;
  }

  /**
   * Get the current cached credentials (may be expired)
   *
   * @returns The currently cached credentials or null
   */
  getCurrentCredentials(): QwenCredentials | null {
    return this.memoryCache.credentials;
  }

  /**
   * Check if there's an ongoing refresh operation
   *
   * @returns true if refresh is in progress, false otherwise
   */
  isRefreshInProgress(): boolean {
    return this.refreshPromise !== null;
  }

  /**
   * Set lock configuration for testing purposes
   * @param config - Lock configuration
   */
  setLockConfig(config: Partial<LockConfig>): void {
    this.lockConfig = { ...DEFAULT_LOCK_CONFIG, ...config };
  }

  /**
   * Clean up event listeners (primarily for testing)
   */
  cleanup(): void {
    if (this.cleanupFunction && this.cleanupHandlersRegistered) {
      this.cleanupFunction();

      process.removeListener('exit', this.cleanupFunction);
      process.removeListener('SIGINT', this.cleanupFunction);
      process.removeListener('SIGTERM', this.cleanupFunction);
      process.removeListener('uncaughtException', this.cleanupFunction);
      process.removeListener('unhandledRejection', this.cleanupFunction);

      this.cleanupHandlersRegistered = false;
      this.cleanupFunction = null;
    }
  }

  /**
   * Get a summary of the current state for debugging
   *
   * @returns Object containing current state information
   */
  getDebugInfo(): {
    hasCredentials: boolean;
    credentialsExpired: boolean;
    isRefreshing: boolean;
    cacheAge: number;
  } {
    const hasCredentials = !!this.memoryCache.credentials;
    const credentialsExpired = hasCredentials
      ? !this.isTokenValid(this.memoryCache.credentials!)
      : false;

    return {
      hasCredentials,
      credentialsExpired,
      isRefreshing: this.isRefreshInProgress(),
      cacheAge: Date.now() - this.memoryCache.lastCheck,
    };
  }
}
