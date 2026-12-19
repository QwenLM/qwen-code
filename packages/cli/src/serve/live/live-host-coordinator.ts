/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocket, type RawData } from 'ws';
import { getErrorMessage } from '@qwen-code/serve/support/utils/get-error-message.js';
import {
  LiveVisualCaptureStore,
  type LiveVisualCaptureSink,
} from './visual-capture-store.js';
import { ConversationRuntimeOwnershipError } from '../conversations/conversation-runtime-errors.js';
import {
  LIVE_HOST_BUNDLE_ID,
  LIVE_HOST_PROTOCOL_VERSION,
  LIVE_WEB_HOST_BUNDLE_ID,
  LIVE_INPUT_AUDIO_EPOCH_BYTES,
  LIVE_OUTPUT_AUDIO_EPOCH_BYTES,
  LIVE_OUTPUT_AUDIO_HEADER_BYTES,
  type LiveAppshotReadiness,
  type LiveDaemonMessage,
  type LiveHostAction,
  type LiveScreenFeedMessage,
  type LiveScreenFeedPhase,
  type LiveHostHello,
  type LiveHostKind,
  type LiveHostShortcutResult,
  type LiveHostVisualCaptureResult,
  type LiveHostStatus,
  type LiveHostMessage,
  type LiveMuteUpdate,
  type LivePermissionState,
  type LiveProviderReadiness,
  type LiveSessionLocator,
  type LiveProjectSessionTarget,
  type LiveState,
  type LiveStatus,
} from './types.js';

const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 15_000;
const DEFAULT_SHORTCUT_TIMEOUT_MS = 5_000;
const MAX_HOST_TEXT_BYTES = 512 * 1024;
const MAX_HOST_AUDIO_BYTES = 64 * 1024;
const MAX_HOST_VISUAL_IMAGE_BYTES = 190 * 1024;
const MAX_HOST_VISUAL_BASE64_LENGTH =
  Math.ceil(MAX_HOST_VISUAL_IMAGE_BYTES / 3) * 4;
const MAX_HOST_AUDIO_WIRE_BYTES =
  LIVE_INPUT_AUDIO_EPOCH_BYTES + MAX_HOST_AUDIO_BYTES;
const MAX_DAEMON_AUDIO_BYTES = 256 * 1024;
const MAX_SOCKET_BUFFERED_BYTES = 1024 * 1024;
const MAX_ID_LENGTH = 128;
const MAX_VERSION_LENGTH = 128;
const MAX_TRANSCRIPT_LENGTH = 8_192;
const MAX_STATUS_TEXT_LENGTH = 512;
const DEFAULT_SHORTCUT = 'Command+E';
const MAX_SHORTCUT_LENGTH = 128;
const MAX_APPSHOT_TEXT_LENGTH = 32_000;
const DEFAULT_APPSHOT_TIMEOUT_MS = 15_000;

function writeLiveHostDiagnostic(
  event: string,
  details: Readonly<Record<string, string | number | boolean | undefined>>,
): void {
  if (process.env['QWEN_LIVE_DIAGNOSTICS'] !== '1') return;
  process.stderr.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      source: 'live-host-coordinator',
      event,
      ...details,
    })}\n`,
  );
}

interface LiveCall {
  screenFeedId?: string;
  epoch: number;
  callId: string;
  mode: 'resume' | 'new';
  state: Exclude<LiveState, 'unavailable' | 'idle'>;
  transcript?: string;
  caption?: string;
  statusText?: string;
  coordinator?: LiveSessionLocator;
  pendingPermission: boolean;
  workers: LiveSessionLocator[];
}

interface HostLease {
  kind: LiveHostKind;
  socket: WebSocket;
  hello?: LiveHostHello;
  helloTimer: NodeJS.Timeout;
  heartbeatTimer?: NodeJS.Timeout;
  lastPongAt: number;
  pingId?: string;
}

export interface LiveCallHandlers {
  onScreenFeed?: (message: LiveScreenFeedMessage) => void;
  beforeStart?: (target?: LiveProjectSessionTarget) => Promise<void>;
  onHostReady?: () => void | Promise<void>;
  onStart?: (call: {
    epoch: number;
    callId: string;
    mode: 'resume' | 'new';
    target?: LiveProjectSessionTarget;
  }) => void | Promise<void>;
  onStop?: (call: {
    epoch: number;
    callId: string;
  }) => void | { error: string } | Promise<void | { error: string }>;
  onInputAudio?: (call: {
    epoch: number;
    callId: string;
    pcm16: Buffer;
  }) => boolean;
}

export interface LiveHostCoordinatorOptions {
  daemonInstanceNonce?: string;
  getProviderReadiness: () => LiveProviderReadiness;
  shortcut?: string;
  handlers?: LiveCallHandlers;
  helloTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  appshotTimeoutMs?: number;
  visualCaptures?: LiveVisualCaptureSink;
  now?: () => number;
}

export interface LiveVisualCapture {
  appName: string;
  windowTitle?: string;
  accessibilityText: string;
  screenshotPath: string;
}

interface PendingAppshot {
  epoch: number;
  timer: NodeJS.Timeout;
  resolve: (capture: LiveVisualCapture) => void;
  reject: (error: Error) => void;
}

interface PendingShortcut {
  requestId: string;
  shortcut: string;
  timer: NodeJS.Timeout;
  resolve: (status: LiveStatus) => void;
  reject: (error: Error) => void;
}

export class LiveUnavailableError extends Error {
  readonly code = 'live_unavailable' as const;

  constructor(readonly status: LiveStatus) {
    super(status.message ?? 'Live Voice is unavailable.');
    this.name = 'LiveUnavailableError';
  }
}

export class LiveBrowserHostUnsupportedError extends Error {
  readonly code = 'live_browser_host_unsupported' as const;

  constructor(readonly feature: 'screen') {
    super('This browser cannot share a screen with Live Voice.');
    this.name = 'LiveBrowserHostUnsupportedError';
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength = MAX_ID_LENGTH): boolean {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= maxLength
  );
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPermissionState(value: unknown): value is LivePermissionState {
  return (
    value === 'granted' || value === 'denied' || value === 'not_determined'
  );
}

function isHostKind(value: unknown): value is LiveHostKind {
  return value === 'native' || value === 'browser';
}

/**
 * A browser Host owns only the microphone and the audio devices. It has no
 * Accessibility, Screen Recording, global shortcut or Appshot surface, so its
 * hello may omit them; they are normalized to the fail-closed value. The shape
 * is selected by bundle id here and re-checked against the ingress route's
 * kind in `handleHello`.
 */
function parseBrowserHello(
  value: Record<string, unknown>,
): LiveHostHello | undefined {
  const protocolVersion = value['protocolVersion'];
  const permissions = value['permissions'];
  const selfChecks = value['selfChecks'];
  const kind = value['kind'];
  if (
    typeof protocolVersion !== 'number' ||
    !Number.isInteger(protocolVersion) ||
    !isBoundedString(value['hostVersion'], MAX_VERSION_LENGTH) ||
    !isBoundedString(value['instanceNonce']) ||
    (kind !== undefined && !isHostKind(kind)) ||
    !isObject(permissions) ||
    !isPermissionState(permissions['microphone']) ||
    !isObject(selfChecks) ||
    typeof selfChecks['audioInput'] !== 'boolean' ||
    typeof selfChecks['audioOutput'] !== 'boolean'
  ) {
    return undefined;
  }
  return {
    type: 'host.hello',
    ...(kind !== undefined ? { kind } : {}),
    protocolVersion,
    hostVersion: value['hostVersion'] as string,
    bundleId: LIVE_WEB_HOST_BUNDLE_ID,
    instanceNonce: value['instanceNonce'] as string,
    permissions: {
      microphone: permissions['microphone'],
      camera: 'not_determined',
      accessibility: 'not_determined',
      screenRecording: 'not_determined',
    },
    selfChecks: {
      audioInput: selfChecks['audioInput'],
      audioOutput: selfChecks['audioOutput'],
      globalShortcut: false,
      appshot: false,
      // Absent on a Host that predates the field, which then never gets asked
      // for a screen.
      screenShare: selfChecks['screenShare'] === true,
    },
  };
}

function parseHello(value: Record<string, unknown>): LiveHostHello | undefined {
  if (
    value['type'] === 'host.hello' &&
    value['bundleId'] === LIVE_WEB_HOST_BUNDLE_ID
  ) {
    return parseBrowserHello(value);
  }
  const protocolVersion = value['protocolVersion'];
  const permissions = value['permissions'];
  const selfChecks = value['selfChecks'];
  if (value['kind'] !== undefined && !isHostKind(value['kind'])) {
    return undefined;
  }
  const cameraPermission = isObject(permissions)
    ? permissions['camera']
    : undefined;
  const legacyHelloWithoutCamera =
    protocolVersion !== LIVE_HOST_PROTOCOL_VERSION &&
    cameraPermission === undefined;
  if (
    value['type'] !== 'host.hello' ||
    typeof protocolVersion !== 'number' ||
    !Number.isInteger(protocolVersion) ||
    !isBoundedString(value['hostVersion'], MAX_VERSION_LENGTH) ||
    !isBoundedString(value['bundleId']) ||
    !isBoundedString(value['instanceNonce']) ||
    !isObject(permissions) ||
    !isPermissionState(permissions['microphone']) ||
    (!isPermissionState(cameraPermission) && !legacyHelloWithoutCamera) ||
    !isPermissionState(permissions['accessibility']) ||
    !isPermissionState(permissions['screenRecording']) ||
    !isObject(selfChecks) ||
    typeof selfChecks['audioInput'] !== 'boolean' ||
    typeof selfChecks['audioOutput'] !== 'boolean' ||
    typeof selfChecks['globalShortcut'] !== 'boolean' ||
    typeof selfChecks['appshot'] !== 'boolean'
  ) {
    return undefined;
  }
  return {
    ...(value as unknown as LiveHostHello),
    permissions: {
      ...permissions,
      camera: isPermissionState(cameraPermission)
        ? cameraPermission
        : 'not_determined',
    } as LiveHostHello['permissions'],
  };
}

function parseAction(
  value: Record<string, unknown>,
): LiveHostAction | undefined {
  if (value['type'] !== 'host.action') return undefined;
  const action = value['action'];
  const epoch = value['epoch'];
  if (
    epoch !== undefined &&
    (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0)
  ) {
    return undefined;
  }
  if (action === 'toggle' || action === 'new' || action === 'stop') {
    return {
      type: 'host.action',
      action,
      ...(epoch !== undefined ? { epoch } : {}),
    };
  }
  if (action === 'mute') {
    const inputMuted = value['inputMuted'];
    const outputMuted = value['outputMuted'];
    if (
      (inputMuted === undefined && outputMuted === undefined) ||
      (inputMuted !== undefined && typeof inputMuted !== 'boolean') ||
      (outputMuted !== undefined && typeof outputMuted !== 'boolean')
    ) {
      return undefined;
    }
    return {
      type: 'host.action',
      action,
      ...(inputMuted !== undefined ? { inputMuted } : {}),
      ...(outputMuted !== undefined ? { outputMuted } : {}),
      ...(epoch !== undefined ? { epoch } : {}),
    };
  }
  return undefined;
}

function isBoundedVisualImage(image: unknown): image is string {
  if (
    typeof image !== 'string' ||
    image.length === 0 ||
    image.length > MAX_HOST_VISUAL_BASE64_LENGTH ||
    image.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(image)
  ) {
    return false;
  }
  const jpeg = Buffer.from(image, 'base64');
  return (
    jpeg.byteLength >= 4 &&
    jpeg.byteLength <= MAX_HOST_VISUAL_IMAGE_BYTES &&
    jpeg[0] === 0xff &&
    jpeg[1] === 0xd8 &&
    jpeg[jpeg.byteLength - 2] === 0xff &&
    jpeg[jpeg.byteLength - 1] === 0xd9 &&
    jpeg.toString('base64') === image
  );
}

function parseVisualCaptureResult(
  value: Record<string, unknown>,
): LiveHostVisualCaptureResult | undefined {
  const requestId = value['requestId'];
  if (
    value['type'] !== 'host.visual_capture_result' ||
    !isBoundedString(requestId)
  ) {
    return undefined;
  }
  if (value['success'] === false && isBoundedString(value['error'], 1_024)) {
    return {
      type: 'host.visual_capture_result',
      requestId: requestId as string,
      success: false,
      error: value['error'] as string,
    };
  }
  const width = value['width'];
  const height = value['height'];
  if (
    value['success'] !== true ||
    value['source'] !== 'screen' ||
    !isBoundedVisualImage(value['image']) ||
    typeof width !== 'number' ||
    !Number.isSafeInteger(width) ||
    width <= 0 ||
    typeof height !== 'number' ||
    !Number.isSafeInteger(height) ||
    height <= 0 ||
    !isBoundedString(value['appName'], 512) ||
    (value['windowTitle'] !== undefined &&
      !isBoundedString(value['windowTitle'], 2_048)) ||
    typeof value['accessibilityText'] !== 'string' ||
    value['accessibilityText'].length > MAX_APPSHOT_TEXT_LENGTH ||
    // A browser Host has no filesystem on this machine and sends no path; the
    // daemon persists the image itself. Which Hosts may omit it is decided in
    // `handleVisualCaptureResult`, where the lease kind is known.
    (value['screenshotPath'] !== undefined &&
      !isBoundedString(value['screenshotPath'], 4_096))
  ) {
    return undefined;
  }
  return {
    type: 'host.visual_capture_result',
    requestId: requestId as string,
    success: true,
    source: 'screen',
    image: value['image'],
    width,
    height,
    appName: value['appName'] as string,
    ...(value['windowTitle']
      ? { windowTitle: value['windowTitle'] as string }
      : {}),
    accessibilityText: value['accessibilityText'],
    ...(value['screenshotPath'] !== undefined
      ? { screenshotPath: value['screenshotPath'] as string }
      : {}),
  };
}

function parseHostMessage(text: string): LiveHostMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  if (
    value['type'] === 'host.screen_feed_start' ||
    value['type'] === 'host.screen_feed_stop' ||
    value['type'] === 'host.screen_feed_frame'
  ) {
    const epoch = value['epoch'];
    const feedId = value['feedId'];
    if (!isNonNegativeSafeInteger(epoch) || !isBoundedString(feedId))
      return undefined;
    const base = { epoch, feedId: feedId as string };
    if (value['type'] === 'host.screen_feed_stop') {
      return { type: value['type'], ...base };
    }
    if (value['type'] === 'host.screen_feed_start') {
      return { type: value['type'], ...base };
    }
    return isBoundedVisualImage(value['image'])
      ? { type: value['type'], ...base, image: value['image'] }
      : undefined;
  }
  if (value['type'] === 'host.hello') return parseHello(value);
  if (value['type'] === 'host.action') return parseAction(value);
  if (value['type'] === 'host.visual_capture_result') {
    return parseVisualCaptureResult(value);
  }
  if (value['type'] === 'host.pong' && isBoundedString(value['pingId'])) {
    return { type: 'host.pong', pingId: value['pingId'] as string };
  }
  if (value['type'] === 'host.shortcut_result') {
    const requestId = value['requestId'];
    const shortcut = value['shortcut'];
    const success = value['success'];
    const error = value['error'];
    if (
      isBoundedString(requestId) &&
      typeof shortcut === 'string' &&
      shortcut.length <= MAX_SHORTCUT_LENGTH &&
      typeof success === 'boolean' &&
      (error === undefined ||
        (typeof error === 'string' && error.length <= 1_024))
    ) {
      return {
        type: 'host.shortcut_result',
        requestId: requestId as string,
        shortcut,
        success,
        ...(error ? { error } : {}),
      };
    }
  }
  if (
    value['type'] === 'host.playback_started' &&
    isNonNegativeSafeInteger(value['epoch']) &&
    isNonNegativeSafeInteger(value['outputId'])
  ) {
    return {
      type: 'host.playback_started',
      epoch: value['epoch'],
      outputId: value['outputId'],
    };
  }
  if (
    value['type'] === 'host.playback_completed' &&
    isNonNegativeSafeInteger(value['epoch']) &&
    isNonNegativeSafeInteger(value['outputId'])
  ) {
    return {
      type: 'host.playback_completed',
      epoch: value['epoch'],
      outputId: value['outputId'],
    };
  }
  return undefined;
}

function permissionRequirement(
  value: LivePermissionState,
): 'ready' | 'missing' | 'denied' {
  if (value === 'granted') return 'ready';
  if (value === 'denied') return 'denied';
  return 'missing';
}

function projectStatusForHost(
  status: LiveStatus,
  includeCoordinator = false,
): LiveHostStatus {
  return {
    v: status.v,
    available: status.available,
    state: status.state,
    shortcut: status.shortcut,
    ...(includeCoordinator && status.currentSessionSupported
      ? { currentSessionSupported: true }
      : {}),
    ...(status.blocker ? { blocker: status.blocker } : {}),
    ...(status.message ? { message: status.message } : {}),
    ...(status.callId ? { callId: status.callId } : {}),
    ...(includeCoordinator && status.coordinator
      ? { coordinator: { ...status.coordinator } }
      : {}),
    ...(status.inputMuted !== undefined
      ? { inputMuted: status.inputMuted }
      : {}),
    ...(status.outputMuted !== undefined
      ? { outputMuted: status.outputMuted }
      : {}),
    ...(status.transcript ? { transcript: status.transcript } : {}),
    ...(status.caption ? { caption: status.caption } : {}),
    ...(status.statusText ? { statusText: status.statusText } : {}),
    ...(status.pendingPermission
      ? { pendingPermission: { ...status.pendingPermission } }
      : {}),
    ...(status.requirements
      ? { requirements: { ...status.requirements } }
      : {}),
    ...(status.host ? { host: { ...status.host } } : {}),
  };
}

export class LiveHostCoordinator {
  readonly daemonInstanceNonce: string;
  private readonly now: () => number;
  private readonly helloTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly appshotTimeoutMs: number;
  private shortcut: string;
  private handlers: LiveCallHandlers;
  private host?: HostLease;
  private hadConnectedHost = false;
  private lastHostFailure?: 'host_disconnected' | 'host_version';
  private providerOverride?: LiveProviderReadiness;
  private appshotReadiness: LiveAppshotReadiness = {
    state: 'unavailable',
    message: 'The dedicated Appshot channel has not been verified.',
  };
  private call?: LiveCall;
  private pendingStartMode?: 'new';
  private actionGeneration = 0;
  private nextEpoch = 0;
  private nextOutputId = 0;
  private activeOutputId?: number;
  private inputMuted = false;
  private outputMuted = false;
  private lastCallError?: string;
  private readonly pendingAppshots = new Map<string, PendingAppshot>();
  private readonly visualCaptures: LiveVisualCaptureSink;
  private pendingShortcut?: PendingShortcut;
  private readonly inactiveWaiters = new Set<() => void>();

  constructor(private readonly options: LiveHostCoordinatorOptions) {
    this.daemonInstanceNonce = options.daemonInstanceNonce ?? randomUUID();
    this.handlers = options.handlers ?? {};
    this.now = options.now ?? Date.now;
    this.helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs =
      options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.appshotTimeoutMs =
      options.appshotTimeoutMs ?? DEFAULT_APPSHOT_TIMEOUT_MS;
    this.visualCaptures =
      options.visualCaptures ?? new LiveVisualCaptureStore();
    const shortcut = options.shortcut?.trim();
    this.shortcut =
      shortcut && shortcut.length <= MAX_SHORTCUT_LENGTH
        ? shortcut
        : DEFAULT_SHORTCUT;
  }

  setHandlers(handlers: LiveCallHandlers): void {
    this.handlers = handlers;
  }

  setConfiguredShortcut(shortcut: string): LiveStatus {
    const normalized = shortcut.trim();
    if (normalized.length > MAX_SHORTCUT_LENGTH) {
      throw new Error('The Live shortcut is too long.');
    }
    this.shortcut = normalized;
    this.broadcastState();
    return this.getStatus();
  }

  async deactivate(): Promise<void> {
    ++this.actionGeneration;
    this.pendingStartMode = undefined;
    if (this.call) {
      const stopped = new Promise<void>((resolve) => {
        this.inactiveWaiters.add(resolve);
      });
      this.stop();
      await stopped;
    }
    if (!this.host) return;
    const lease = this.host;
    if (lease.socket.readyState === WebSocket.OPEN) {
      lease.socket.close(1001, 'Live Voice disabled.');
    }
    this.detachHost(lease, 'host_disconnected');
  }

  attachHost(socket: WebSocket, daemonNonce: string | undefined): void {
    const expectedNonce = Buffer.from(this.daemonInstanceNonce);
    const presentedNonce = Buffer.from(daemonNonce ?? '');
    if (
      expectedNonce.byteLength !== presentedNonce.byteLength ||
      !timingSafeEqual(expectedNonce, presentedNonce)
    ) {
      socket.close(4003, 'Invalid daemon instance nonce.');
      return;
    }
    this.acquireLease(socket, 'native', false);
  }

  /**
   * Admits the Web Shell as the audio endpoint. The daemon-instance nonce is a
   * request header browsers cannot set; this ingress is authenticated by the
   * WS upgrade listener (bearer subprotocol, loopback/CSRF) instead, and the
   * page is served by this very daemon, so there is no other instance to
   * confuse it with.
   */
  attachBrowserHost(socket: WebSocket, options: { takeover?: boolean } = {}) {
    this.acquireLease(socket, 'browser', options.takeover === true);
  }

  private acquireLease(
    socket: WebSocket,
    kind: LiveHostKind,
    takeover: boolean,
  ): void {
    const current = this.host;
    if (current && this.isLeaseHealthy(current)) {
      // Single lease. A native Host is a superset (visual context, global
      // shortcut) the user installed on purpose, so it supersedes a browser
      // tab; a browser never displaces a native Host, and displaces another
      // browser only when the user explicitly asked to take over.
      const supersedes =
        current.kind === 'browser' && (kind === 'native' || takeover);
      if (!supersedes) {
        socket.close(4009, 'A Live Host is already connected.');
        return;
      }
      this.disconnectHost(
        current,
        4010,
        kind === 'native'
          ? 'Superseded by native Live Host.'
          : 'Superseded by another Web Shell tab.',
      );
    } else if (current) {
      this.disconnectHost(current, 4008, 'Host lease expired.');
    }

    const lease: HostLease = {
      kind,
      socket,
      lastPongAt: this.now(),
      helloTimer: setTimeout(() => {
        if (this.host === lease && !lease.hello) {
          socket.close(4000, 'Host hello timeout.');
          this.detachHost(lease, 'host_disconnected');
        }
      }, this.helloTimeoutMs),
    };
    lease.helloTimer.unref?.();
    this.host = lease;

    socket.on('message', (data, isBinary) => {
      if (this.host !== lease) return;
      if (isBinary) this.handleAudioFrame(lease, data);
      else this.handleTextFrame(lease, data);
    });
    socket.on('close', () => {
      if (this.host === lease) this.detachHost(lease, 'host_disconnected');
    });
    socket.on('error', () => {
      if (this.host === lease) this.detachHost(lease, 'host_disconnected');
    });
  }

  setScreenFeedState(
    epoch: number,
    feedId: string,
    phase: LiveScreenFeedPhase,
    message?: string,
  ): boolean {
    if (
      this.host?.kind !== 'browser' ||
      this.call?.epoch !== epoch ||
      this.call.screenFeedId !== feedId
    )
      return false;
    return this.sendHost({
      type: 'host.screen_feed_state',
      epoch,
      feedId,
      phase,
      ...(message ? { message: message.slice(0, 2_000) } : {}),
    });
  }

  getStatus(): LiveStatus {
    return this.buildStatus(true);
  }

  private buildStatus(stopOnReadinessLoss: boolean): LiveStatus {
    const provider = this.readProviderReadiness();
    const appshot = this.appshotReadiness;
    const hello = this.host?.hello;
    const requirements: NonNullable<LiveStatus['requirements']> = {
      host: hello
        ? 'ready'
        : this.lastHostFailure === 'host_version'
          ? 'unavailable'
          : this.hadConnectedHost
            ? 'unavailable'
            : 'missing',
      provider:
        provider.state === 'ready'
          ? 'ready'
          : provider.state === 'checking'
            ? 'checking'
            : 'unavailable',
    };
    if (hello) {
      requirements.microphone = permissionRequirement(
        hello.permissions.microphone,
      );
    }
    if (hello && this.host?.kind === 'browser') {
      requirements.audioInput = hello.selfChecks.audioInput
        ? 'ready'
        : 'unavailable';
      requirements.audioOutput = hello.selfChecks.audioOutput
        ? 'ready'
        : 'unavailable';
      requirements.appshot = appshot.state;
    } else if (hello) {
      requirements.accessibility = permissionRequirement(
        hello.permissions.accessibility,
      );
      requirements.screenRecording = permissionRequirement(
        hello.permissions.screenRecording,
      );
      requirements.audioInput = hello.selfChecks.audioInput
        ? 'ready'
        : 'unavailable';
      requirements.audioOutput = hello.selfChecks.audioOutput
        ? 'ready'
        : 'unavailable';
      requirements.globalShortcut = hello.selfChecks.globalShortcut
        ? 'ready'
        : 'unavailable';
      requirements.appshot = hello.selfChecks.appshot
        ? appshot.state
        : 'unavailable';
    } else if (appshot.state !== 'ready') {
      requirements.appshot = appshot.state;
    }

    const blocker = this.resolveBlocker(provider, appshot, hello);
    const providerChecking = provider.state === 'checking';
    const available = !providerChecking && blocker === undefined;
    const preserveCheckingCall =
      providerChecking && blocker === undefined && this.call !== undefined;
    if (
      !available &&
      this.call &&
      stopOnReadinessLoss &&
      !preserveCheckingCall
    ) {
      this.stopForReadinessLoss();
    }
    const active = this.call;
    return {
      v: 1,
      currentSessionSupported: true,
      available,
      shortcut: this.shortcut,
      state: preserveCheckingCall
        ? (active?.state ?? 'starting')
        : available
          ? (active?.state ?? (this.lastCallError ? 'error' : 'idle'))
          : 'unavailable',
      ...(blocker ? { blocker } : {}),
      ...(blocker
        ? { message: this.blockerMessage(blocker, provider, appshot, hello) }
        : this.lastCallError
          ? { message: this.lastCallError }
          : {}),
      ...(active ? { callId: active.callId } : {}),
      ...(active?.coordinator ? { coordinator: active.coordinator } : {}),
      inputMuted: this.inputMuted,
      outputMuted: this.outputMuted,
      ...(active?.transcript ? { transcript: active.transcript } : {}),
      ...(active?.caption ? { caption: active.caption } : {}),
      ...(active?.statusText ? { statusText: active.statusText } : {}),
      ...(active?.pendingPermission && active.coordinator?.workspaceId
        ? {
            pendingPermission: {
              workspaceId: active.coordinator.workspaceId,
              sessionId: active.coordinator.sessionId,
            },
          }
        : {}),
      requirements,
      ...(hello
        ? {
            host: {
              version: hello.hostVersion,
              protocolVersion: hello.protocolVersion,
              ...(this.host?.kind === 'browser'
                ? { kind: 'browser' as const }
                : {}),
            },
          }
        : {}),
    };
  }

  async requestStart(
    mode: 'resume' | 'new',
    target?: LiveProjectSessionTarget,
  ): Promise<LiveStatus> {
    const generation = ++this.actionGeneration;
    this.pendingStartMode = undefined;
    try {
      await this.handlers.beforeStart?.(target);
    } catch (error) {
      if (generation !== this.actionGeneration) return this.getStatus();
      throw error;
    }
    if (generation !== this.actionGeneration) return this.getStatus();
    return this.start(mode, target).status;
  }

  start(
    mode: 'resume' | 'new',
    target?: LiveProjectSessionTarget,
  ): {
    epoch: number;
    callId: string;
    status: LiveStatus;
  } {
    const status = this.getStatus();
    if (!status.available) throw new LiveUnavailableError(status);
    if (target && (this.host?.kind !== 'browser' || this.call)) {
      throw new LiveUnavailableError({
        ...status,
        message: 'End any active call and connect a browser microphone first.',
      });
    }
    if (mode === 'resume' && this.call) {
      return {
        epoch: this.call.epoch,
        callId: this.call.callId,
        status,
      };
    }
    if (this.call) {
      const replacedCall = this.call;
      this.pendingStartMode = 'new';
      this.beginCallStop(replacedCall);
      const reportedCall = this.call ?? replacedCall;
      return {
        epoch: reportedCall.epoch,
        callId: reportedCall.callId,
        status: this.getStatus(),
      };
    }
    return this.startCall(mode, target);
  }

  private startCall(
    mode: 'resume' | 'new',
    target?: LiveProjectSessionTarget,
  ): {
    epoch: number;
    callId: string;
    status: LiveStatus;
  } {
    const call: LiveCall = {
      epoch: ++this.nextEpoch,
      callId: randomUUID(),
      mode,
      state: 'starting',
      pendingPermission: false,
      workers: [],
    };
    this.call = call;
    this.lastCallError = undefined;
    this.broadcastState();
    try {
      void Promise.resolve(
        this.handlers.onStart?.({
          epoch: call.epoch,
          callId: call.callId,
          mode,
          ...(target ? { target } : {}),
        }),
      ).catch(() => {
        this.failCall(call.epoch, 'Live Voice failed to start.');
      });
    } catch {
      this.failCall(call.epoch, 'Live Voice failed to start.');
    }
    return { epoch: call.epoch, callId: call.callId, status: this.getStatus() };
  }

  stop(): LiveStatus {
    ++this.actionGeneration;
    this.pendingStartMode = undefined;
    if (this.call) this.beginCallStop(this.call);
    return this.getStatus();
  }

  setMute(update: LiveMuteUpdate): LiveStatus {
    if (update.inputMuted !== undefined) {
      this.inputMuted = update.inputMuted;
    }
    if (update.outputMuted !== undefined) {
      this.outputMuted = update.outputMuted;
      if (update.outputMuted && this.call) this.clearOutput(this.call.epoch);
    }
    this.broadcastState();
    return this.getStatus();
  }

  setShortcut(shortcut: string): Promise<LiveStatus> {
    const normalized = shortcut.trim();
    if (normalized.length > MAX_SHORTCUT_LENGTH) {
      return Promise.reject(new Error('The Live shortcut is too long.'));
    }
    if (normalized === this.shortcut) {
      return Promise.resolve(this.getStatus());
    }
    if (this.pendingShortcut) {
      return Promise.reject(
        new Error('Another Live shortcut update is already in progress.'),
      );
    }
    const host = this.host;
    if (!host?.hello || !this.isLeaseHealthy(host)) {
      return Promise.reject(
        new Error('Qwen Live Host must be connected to change the shortcut.'),
      );
    }
    if (host.kind === 'browser') {
      // A page cannot register a global shortcut, so there is nothing to
      // confirm. The value is still the user's setting: keep it, and the next
      // native Host picks it up from its welcome.
      return Promise.resolve(this.setConfiguredShortcut(normalized));
    }
    const requestId = randomUUID();
    return new Promise<LiveStatus>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rejectPendingShortcut(
          new Error('Qwen Live Host did not confirm the shortcut change.'),
        );
      }, DEFAULT_SHORTCUT_TIMEOUT_MS);
      timer.unref?.();
      this.pendingShortcut = {
        requestId,
        shortcut: normalized,
        timer,
        resolve,
        reject,
      };
      if (
        !this.sendHost({
          type: 'host.set_shortcut',
          requestId,
          shortcut: normalized,
        })
      ) {
        this.rejectPendingShortcut(
          new Error('Qwen Live Host is unavailable for shortcut changes.'),
        );
      }
    });
  }

  setCallState(epoch: number, state: LiveCall['state']): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    if (this.call.state === state) return true;
    this.call.state = state;
    this.broadcastState();
    return true;
  }

  setCoordinator(epoch: number, locator: LiveSessionLocator): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    this.call.coordinator = locator;
    this.broadcastState();
    return true;
  }

  setPendingPermission(epoch: number, pending: boolean): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    if (this.call.pendingPermission === pending) return true;
    this.call.pendingPermission = pending;
    this.broadcastState();
    return true;
  }

  setTranscript(epoch: number, transcript: string): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    const truncated = transcript.slice(0, MAX_TRANSCRIPT_LENGTH);
    if (this.call.transcript === truncated) return true;
    this.call.transcript = truncated;
    this.broadcastState();
    return true;
  }

  setCaption(epoch: number, caption: string): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    const truncated = caption.slice(0, MAX_TRANSCRIPT_LENGTH);
    if (this.call.caption === truncated) return true;
    this.call.caption = truncated || undefined;
    this.broadcastState();
    return true;
  }

  setStatusText(epoch: number, statusText?: string): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    const truncated = statusText?.trim().slice(0, MAX_STATUS_TEXT_LENGTH);
    if (this.call.statusText === truncated) return true;
    this.call.statusText = truncated || undefined;
    this.broadcastState();
    return true;
  }

  setWorkers(epoch: number, workers: readonly LiveSessionLocator[]): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    this.call.workers = [...workers];
    this.broadcastState();
    return true;
  }

  isActiveSession(sessionId: string): boolean {
    const call = this.call;
    return (
      call !== undefined &&
      (call.coordinator?.sessionId === sessionId ||
        call.workers.some((worker) => worker.sessionId === sessionId))
    );
  }

  captureVisualContext(callerSessionId: string): Promise<LiveVisualCapture> {
    const call = this.call;
    const host = this.host;
    const browser = host?.kind === 'browser';
    if (browser && host?.hello && !host.hello.selfChecks.screenShare) {
      return Promise.reject(new LiveBrowserHostUnsupportedError('screen'));
    }
    if (
      !call ||
      call.coordinator?.sessionId !== callerSessionId ||
      !host?.hello ||
      !this.isLeaseHealthy(host) ||
      // Accessibility, Screen Recording and the Appshot self-check describe the
      // native Host's macOS surface. A browser has none of them: the user's own
      // grant is the screen it chose to share, and it reports that it can be
      // asked through `selfChecks.screenShare`.
      (!browser &&
        (host.hello.permissions.accessibility !== 'granted' ||
          host.hello.permissions.screenRecording !== 'granted' ||
          !host.hello.selfChecks.appshot))
    ) {
      return Promise.reject(
        new Error(
          'Appshot is available only to the active Live session with a ready Host.',
        ),
      );
    }
    const requestId = randomUUID();
    return new Promise<LiveVisualCapture>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAppshots.delete(requestId);
        reject(new Error('Live Host Appshot timed out.'));
      }, this.appshotTimeoutMs);
      timer.unref?.();
      this.pendingAppshots.set(requestId, {
        epoch: call.epoch,
        timer,
        resolve,
        reject,
      });
      if (
        !this.sendHost({
          type: 'host.capture_visual',
          requestId,
          epoch: call.epoch,
          source: 'screen',
        })
      ) {
        this.rejectPendingAppshot(
          requestId,
          new Error('Live Host is unavailable for Appshot.'),
        );
      }
    });
  }

  setProviderReachability(readiness?: LiveProviderReadiness): void {
    this.providerOverride = readiness;
    const status = this.getStatus();
    this.sendState(status);
  }

  setAppshotReadiness(readiness: LiveAppshotReadiness): void {
    this.appshotReadiness = { ...readiness };
    this.sendState(this.getStatus());
  }

  failCall(epoch: number, message = 'Live Voice failed.'): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    const call = this.call;
    this.pendingStartMode = undefined;
    this.lastCallError = message;
    this.beginCallStop(call);
    return true;
  }

  sendOutputAudio(epoch: number, pcm16: Uint8Array): boolean {
    if (
      !this.call ||
      this.call.epoch !== epoch ||
      pcm16.byteLength === 0 ||
      pcm16.byteLength > MAX_DAEMON_AUDIO_BYTES ||
      pcm16.byteLength % 2 !== 0
    ) {
      return false;
    }
    if (this.outputMuted) return true;
    const socket = this.host?.socket;
    if (
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      socket.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES
    ) {
      return false;
    }
    const outputId = this.activeOutputId ?? this.allocateOutputId();
    const frame = Buffer.allocUnsafe(
      LIVE_OUTPUT_AUDIO_HEADER_BYTES + pcm16.byteLength,
    );
    frame.writeBigUInt64BE(BigInt(epoch), 0);
    frame.writeBigUInt64BE(BigInt(outputId), LIVE_OUTPUT_AUDIO_EPOCH_BYTES);
    frame.set(pcm16, LIVE_OUTPUT_AUDIO_HEADER_BYTES);
    socket.send(frame, { binary: true });
    this.activeOutputId = outputId;
    writeLiveHostDiagnostic('output_audio_sent', {
      epoch,
      outputId,
      bytes: pcm16.byteLength,
      socketBufferedBytes: socket.bufferedAmount,
    });
    return true;
  }

  clearOutput(epoch: number): void {
    if (this.call && this.call.epoch !== epoch) return;
    this.activeOutputId = undefined;
    writeLiveHostDiagnostic('clear_output_sent', { epoch });
    this.sendHost({ type: 'host.clear_output', epoch });
  }

  dispose(): void {
    ++this.actionGeneration;
    this.pendingStartMode = undefined;
    if (this.call) this.finishCall(this.call);
    if (this.host) {
      const lease = this.host;
      this.host = undefined;
      this.clearLeaseTimers(lease);
      if (lease.socket.readyState === WebSocket.OPEN) {
        lease.socket.close(1001, 'Daemon shutting down.');
      }
    }
    this.rejectPendingAppshots(new Error('Live Voice is shutting down.'));
    this.rejectPendingShortcut(new Error('Live Voice is shutting down.'));
    this.visualCaptures.dispose();
    this.notifyInactive();
  }

  private readProviderReadiness(): LiveProviderReadiness {
    if (this.providerOverride) return this.providerOverride;
    try {
      return this.options.getProviderReadiness();
    } catch {
      return {
        state: 'unavailable',
        blocker: 'provider_config',
        message: 'Live provider configuration is invalid.',
      };
    }
  }

  private resolveBlocker(
    provider: LiveProviderReadiness,
    appshot: LiveAppshotReadiness,
    hello: LiveHostHello | undefined,
  ): LiveStatus['blocker'] {
    if (provider.state === 'unavailable') {
      return provider.blocker ?? 'provider_config';
    }
    if (!hello) {
      if (this.lastHostFailure === 'host_version') return 'host_version';
      return this.hadConnectedHost ? 'host_disconnected' : 'host_missing';
    }
    if (hello.permissions.microphone !== 'granted') {
      return 'microphone_permission';
    }
    if (this.host?.kind === 'browser') {
      if (!hello.selfChecks.audioInput) return 'audio_input';
      if (!hello.selfChecks.audioOutput) return 'audio_output';
      // `appshot` readiness doubles as "the Live conversation runtime is
      // bound"; that still gates a browser call. Only the Host-side
      // self-check is native-only.
      if (appshot.state !== 'ready') return 'appshot';
      return undefined;
    }
    if (hello.permissions.accessibility !== 'granted') {
      return 'accessibility_permission';
    }
    if (hello.permissions.screenRecording !== 'granted') {
      return 'screen_recording_permission';
    }
    if (!hello.selfChecks.audioInput) return 'audio_input';
    if (!hello.selfChecks.audioOutput) return 'audio_output';
    if (!hello.selfChecks.globalShortcut) return 'global_shortcut';
    if (!hello.selfChecks.appshot) return 'appshot';
    if (appshot.state !== 'ready') return 'appshot';
    return undefined;
  }

  private blockerMessage(
    blocker: NonNullable<LiveStatus['blocker']>,
    provider: LiveProviderReadiness,
    appshot: LiveAppshotReadiness,
    hello: LiveHostHello | undefined,
  ): string {
    if (
      (blocker === 'provider_config' || blocker === 'provider_unreachable') &&
      provider.message
    ) {
      return provider.message;
    }
    if (
      blocker === 'appshot' &&
      (hello?.selfChecks.appshot || this.host?.kind === 'browser') &&
      appshot.message
    ) {
      // A browser Host has no self-check to fail: for it this blocker only
      // ever means the daemon-side Live runtime is not ready yet.
      return appshot.message;
    }
    const messages: Record<NonNullable<LiveStatus['blocker']>, string> = {
      host_missing: 'Qwen Live Host is not connected.',
      host_disconnected: 'Qwen Live Host disconnected.',
      host_version: 'Qwen Live Host is not protocol-compatible.',
      microphone_permission: 'Microphone permission is required.',
      camera_permission: 'Camera permission is required.',
      accessibility_permission: 'Accessibility permission is required.',
      screen_recording_permission: 'Screen Recording permission is required.',
      audio_input: 'Live Host audio input self-check failed.',
      audio_output: 'Live Host audio output self-check failed.',
      global_shortcut: 'Live Host global shortcut self-check failed.',
      appshot: 'Appshot self-check failed.',
      provider_config: 'Live provider configuration is invalid.',
      provider_unreachable: 'The Live provider is unreachable.',
    };
    return messages[blocker];
  }

  private isLeaseHealthy(lease: HostLease): boolean {
    return (
      lease.socket.readyState === WebSocket.OPEN &&
      this.now() - lease.lastPongAt <= this.heartbeatTimeoutMs
    );
  }

  private handleTextFrame(lease: HostLease, data: RawData): void {
    const text = Buffer.isBuffer(data)
      ? data.toString('utf8')
      : Array.isArray(data)
        ? Buffer.concat(data).toString('utf8')
        : Buffer.from(data).toString('utf8');
    if (Buffer.byteLength(text) > MAX_HOST_TEXT_BYTES) {
      lease.socket.close(1009, 'Host message is too large.');
      return;
    }
    const message = parseHostMessage(text);
    if (!message) {
      this.sendHostError('invalid_message', 'Invalid Live Host message.');
      lease.socket.close(1002, 'Invalid Live Host message.');
      return;
    }
    if (message.type === 'host.hello') {
      this.handleHello(lease, message);
      return;
    }
    if (!lease.hello) {
      lease.socket.close(1002, 'host.hello must be the first message.');
      return;
    }
    if (message.type === 'host.pong') {
      if (message.pingId === lease.pingId) {
        lease.lastPongAt = this.now();
        lease.pingId = undefined;
      }
      return;
    }
    if (
      message.type === 'host.screen_feed_start' ||
      message.type === 'host.screen_feed_stop' ||
      message.type === 'host.screen_feed_frame'
    ) {
      const call = this.call;
      if (
        lease.kind !== 'browser' ||
        !lease.hello.selfChecks.screenShare ||
        !this.handlers.onScreenFeed
      ) {
        this.sendHostError(
          'invalid_message',
          'Screen sharing is unavailable on this host.',
        );
        return;
      }
      if (
        !call ||
        call.epoch !== message.epoch ||
        !['listening', 'thinking', 'speaking'].includes(call.state)
      ) {
        this.sendHostError(
          'stale_epoch',
          'Screen sharing requires the current active call.',
        );
        return;
      }
      if (message.type === 'host.screen_feed_start') {
        // Retransmission must not restart an already admitted feed.
        if (call.screenFeedId === message.feedId) return;
        call.screenFeedId = message.feedId;
      } else if (call.screenFeedId !== message.feedId) {
        return;
      }
      try {
        this.handlers.onScreenFeed(message);
      } catch {
        this.setScreenFeedState(
          call.epoch,
          message.feedId,
          'error',
          'Screen sharing failed. Stop sharing and share again.',
        );
      }
      return;
    }
    if (message.type === 'host.visual_capture_result') {
      this.handleVisualCaptureResult(lease, message);
      return;
    }
    if (message.type === 'host.shortcut_result') {
      this.handleShortcutResult(message);
      return;
    }
    // Standalone extensions are not advertised by the built-in Live daemon
    // and are unreachable because this parser intentionally omits them.
    if (
      message.type === 'host.playback_started' ||
      message.type === 'host.playback_completed' ||
      message.type === 'host.visual_frame' ||
      message.type === 'host.visual_settings' ||
      message.type === 'host.memory_action'
    ) {
      return;
    }
    this.handleAction(message);
  }

  private handleShortcutResult(message: LiveHostShortcutResult): void {
    const pending = this.pendingShortcut;
    if (!pending || message.requestId !== pending.requestId) return;
    this.pendingShortcut = undefined;
    clearTimeout(pending.timer);
    if (message.shortcut !== pending.shortcut) {
      pending.reject(
        new Error('Qwen Live Host returned a mismatched shortcut.'),
      );
      return;
    }
    if (!message.success) {
      pending.reject(
        new Error(
          message.error || 'The Live shortcut could not be registered.',
        ),
      );
      return;
    }
    this.shortcut = pending.shortcut;
    const status = this.getStatus();
    this.sendState(status);
    pending.resolve(status);
  }

  private handleVisualCaptureResult(
    lease: HostLease,
    message: LiveHostVisualCaptureResult,
  ): void {
    const pending = this.pendingAppshots.get(message.requestId);
    if (!pending) return;
    const call = this.call;
    if (!call || call.epoch !== pending.epoch) {
      this.rejectPendingAppshot(
        message.requestId,
        new Error('The Live call changed before Appshot completed.'),
      );
      return;
    }
    this.pendingAppshots.delete(message.requestId);
    clearTimeout(pending.timer);
    if (!message.success) {
      pending.reject(new Error(message.error));
      return;
    }
    if (message.source !== 'screen') {
      pending.reject(
        new Error('Qwen Live Host returned a non-screen Appshot.'),
      );
      return;
    }
    const describe = (screenshotPath: string): LiveVisualCapture => ({
      appName: message.appName,
      ...(message.windowTitle ? { windowTitle: message.windowTitle } : {}),
      accessibilityText: message.accessibilityText,
      screenshotPath,
    });
    if (lease.kind === 'browser') {
      // Whatever path a browser names would be a path on *this* machine that a
      // remote page chose, so it is dropped unread. The daemon writes the image
      // it has already bounded and checked, and owns the only path that leaves
      // here.
      this.visualCaptures
        .store(Buffer.from(message.image, 'base64'))
        .then((screenshotPath) => pending.resolve(describe(screenshotPath)))
        .catch((error: unknown) =>
          pending.reject(
            new Error(
              `The shared screen could not be saved: ${getErrorMessage(error)}`,
            ),
          ),
        );
      return;
    }
    if (!message.screenshotPath) {
      pending.reject(
        new Error('Qwen Live Host did not persist the requested Appshot.'),
      );
      return;
    }
    pending.resolve(describe(message.screenshotPath));
  }

  private handleHello(lease: HostLease, hello: LiveHostHello): void {
    if (
      hello.protocolVersion !== LIVE_HOST_PROTOCOL_VERSION ||
      hello.bundleId !==
        (lease.kind === 'browser'
          ? LIVE_WEB_HOST_BUNDLE_ID
          : LIVE_HOST_BUNDLE_ID) ||
      (hello.kind !== undefined && hello.kind !== lease.kind) ||
      (lease.hello && lease.hello.instanceNonce !== hello.instanceNonce)
    ) {
      this.lastHostFailure = 'host_version';
      this.detachHost(lease, 'host_version');
      lease.socket.close(4006, 'Incompatible Live Host.');
      return;
    }
    lease.hello = hello;
    lease.lastPongAt = this.now();
    this.hadConnectedHost = true;
    this.lastHostFailure = undefined;
    clearTimeout(lease.helloTimer);
    if (!lease.heartbeatTimer) {
      lease.heartbeatTimer = setInterval(
        () => this.heartbeat(lease),
        this.heartbeatIntervalMs,
      );
      lease.heartbeatTimer.unref?.();
    }
    try {
      void Promise.resolve(this.handlers.onHostReady?.()).catch(
        () => undefined,
      );
    } catch {
      /* readiness remains fail-closed until a later Host hello */
    }
    const status = this.getStatus();
    this.sendHost({
      type: 'host.welcome',
      ...(lease.kind === 'browser' && this.handlers.onScreenFeed
        ? { screenFeedV1: true as const }
        : {}),
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      daemonInstanceNonce: this.daemonInstanceNonce,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      epoch: this.nextEpoch,
      status: projectStatusForHost(status, lease.kind === 'browser'),
    });
    this.sendState(status);
  }

  private handleAction(action: LiveHostAction): void {
    if (
      action.epoch !== undefined &&
      action.epoch !== (this.call?.epoch ?? this.nextEpoch)
    ) {
      this.sendHostError('stale_epoch', 'The Live action epoch is stale.');
      return;
    }
    switch (action.action) {
      case 'toggle':
        if (this.call) this.stop();
        else this.startFromHost('resume');
        return;
      case 'new':
        this.startFromHost('new');
        return;
      case 'stop':
        this.stop();
        return;
      case 'mute':
        this.setMute(action);
        return;
      default:
        return;
    }
  }

  private startFromHost(mode: 'resume' | 'new'): void {
    void this.requestStart(mode).catch((error: unknown) => {
      if (error instanceof LiveUnavailableError) {
        this.sendState(error.status);
        return;
      }
      this.lastCallError =
        error instanceof ConversationRuntimeOwnershipError
          ? error.message
          : 'Live Voice failed to start.';
      this.sendState(this.buildStatus(false));
    });
  }

  private handleAudioFrame(lease: HostLease, data: RawData): void {
    if (!lease.hello) {
      lease.socket.close(1002, 'host.hello must precede audio.');
      return;
    }
    const audio = Buffer.isBuffer(data)
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data);
    if (
      audio.byteLength <= LIVE_INPUT_AUDIO_EPOCH_BYTES ||
      audio.byteLength > MAX_HOST_AUDIO_WIRE_BYTES ||
      (audio.byteLength - LIVE_INPUT_AUDIO_EPOCH_BYTES) % 2 !== 0
    ) {
      lease.socket.close(1009, 'Invalid Live audio frame.');
      return;
    }
    const encodedEpoch = audio.readBigUInt64BE(0);
    if (encodedEpoch > BigInt(Number.MAX_SAFE_INTEGER)) {
      lease.socket.close(1009, 'Invalid Live audio frame.');
      return;
    }
    const epoch = Number(encodedEpoch);
    const call = this.call;
    if (
      !call ||
      epoch !== call.epoch ||
      call.state === 'stopping' ||
      this.inputMuted
    ) {
      return;
    }
    const pcm16 = audio.subarray(LIVE_INPUT_AUDIO_EPOCH_BYTES);
    try {
      const accepted = this.handlers.onInputAudio?.({
        epoch,
        callId: call.callId,
        pcm16: Buffer.from(pcm16),
      });
      if (accepted === false) {
        this.failCall(call.epoch, 'Live Voice audio transport dropped input.');
      }
    } catch {
      this.failCall(call.epoch, 'Live Voice audio input failed.');
    }
  }

  private heartbeat(lease: HostLease): void {
    if (this.host !== lease) return;
    if (this.now() - lease.lastPongAt > this.heartbeatTimeoutMs) {
      this.disconnectHost(lease, 4008, 'Live Host heartbeat timed out.');
      return;
    }
    const pingId = randomUUID();
    lease.pingId = pingId;
    this.sendHost({ type: 'host.ping', pingId });
  }

  private finishCall(call: LiveCall): void {
    if (this.call !== call) return;
    this.pendingStartMode = undefined;
    call.state = 'stopping';
    this.sendState(this.buildStatus(false));
    this.clearOutput(call.epoch);
    this.call = undefined;
    this.notifyInactive();
    this.rejectPendingAppshots(
      new Error('The Live call ended before Appshot completed.'),
      call.epoch,
    );
    ++this.nextEpoch;
    try {
      void Promise.resolve(
        this.handlers.onStop?.({ epoch: call.epoch, callId: call.callId }),
      ).catch(() => {});
    } catch {
      // The call is already stopped. Handler failures cannot restore it.
    }
    this.broadcastState();
  }

  private beginCallStop(call: LiveCall): void {
    if (this.call !== call || call.state === 'stopping') return;
    call.state = 'stopping';
    this.sendState(this.buildStatus(false));
    this.clearOutput(call.epoch);
    let result: void | { error: string } | Promise<void | { error: string }>;
    try {
      result = this.handlers.onStop?.({
        epoch: call.epoch,
        callId: call.callId,
      });
    } catch {
      this.failStoppingCall(call, 'Live Voice failed to stop safely.');
      return;
    }
    if (!result || !('then' in result)) {
      this.finishStoppingCall(call, result);
      return;
    }
    void Promise.resolve(result).then(
      (outcome) => this.finishStoppingCall(call, outcome),
      () => this.failStoppingCall(call, 'Live Voice failed to stop safely.'),
    );
  }

  private finishStoppingCall(
    call: LiveCall,
    outcome: void | { error: string },
  ): void {
    if (this.call !== call || call.state !== 'stopping') return;
    if (outcome?.error) {
      this.failStoppingCall(call, outcome.error);
      return;
    }
    this.call = undefined;
    this.notifyInactive();
    this.rejectPendingAppshots(
      new Error('The Live call ended before Appshot completed.'),
      call.epoch,
    );
    ++this.nextEpoch;
    const pendingStartMode = this.pendingStartMode;
    this.pendingStartMode = undefined;
    if (pendingStartMode) {
      const status = this.getStatus();
      if (status.available) {
        this.startCall(pendingStartMode);
        return;
      }
    }
    this.broadcastState();
  }

  private failStoppingCall(call: LiveCall, message: string): void {
    if (this.call !== call || call.state !== 'stopping') return;
    this.pendingStartMode = undefined;
    this.call = undefined;
    this.notifyInactive();
    this.rejectPendingAppshots(new Error(message), call.epoch);
    this.lastCallError = message;
    ++this.nextEpoch;
    this.broadcastState();
  }

  private stopForReadinessLoss(): void {
    ++this.actionGeneration;
    this.pendingStartMode = undefined;
    const call = this.call;
    if (!call) return;
    this.beginCallStop(call);
  }

  private disconnectHost(lease: HostLease, code: number, reason: string): void {
    if (lease.socket.readyState === WebSocket.OPEN) {
      lease.socket.close(code, reason);
    }
    this.detachHost(lease, 'host_disconnected');
  }

  private detachHost(
    lease: HostLease,
    failure: 'host_disconnected' | 'host_version',
  ): void {
    if (this.host !== lease) return;
    this.host = undefined;
    this.clearLeaseTimers(lease);
    this.lastHostFailure = failure;
    this.rejectPendingAppshots(new Error('Qwen Live Host disconnected.'));
    this.rejectPendingShortcut(new Error('Qwen Live Host disconnected.'));
    this.stopForReadinessLoss();
  }

  private rejectPendingShortcut(error: Error): void {
    const pending = this.pendingShortcut;
    if (!pending) return;
    this.pendingShortcut = undefined;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private rejectPendingAppshot(requestId: string, error: Error): void {
    const pending = this.pendingAppshots.get(requestId);
    if (!pending) return;
    this.pendingAppshots.delete(requestId);
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private rejectPendingAppshots(error: Error, epoch?: number): void {
    for (const [requestId, pending] of this.pendingAppshots) {
      if (epoch !== undefined && pending.epoch !== epoch) continue;
      this.rejectPendingAppshot(requestId, error);
    }
  }

  private clearLeaseTimers(lease: HostLease): void {
    clearTimeout(lease.helloTimer);
    if (lease.heartbeatTimer) clearInterval(lease.heartbeatTimer);
  }

  private broadcastState(): void {
    this.sendState(this.getStatus());
  }

  private sendState(status: LiveStatus): void {
    this.sendHost({
      type: 'host.state',
      epoch: this.nextEpoch,
      status: projectStatusForHost(status, this.host?.kind === 'browser'),
    });
  }

  private sendHostError(
    code: Extract<LiveDaemonMessage, { type: 'host.error' }>['code'],
    message: string,
  ): void {
    this.sendHost({ type: 'host.error', code, message });
  }

  private sendHost(message: LiveDaemonMessage): boolean {
    const lease = this.host;
    const socket = lease?.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES) {
      this.disconnectHost(lease, 4008, 'Live Host is not consuming messages.');
      return false;
    }
    socket.send(JSON.stringify(message));
    return true;
  }

  private allocateOutputId(): number {
    if (this.nextOutputId >= Number.MAX_SAFE_INTEGER) {
      this.nextOutputId = 0;
    }
    this.nextOutputId += 1;
    return this.nextOutputId;
  }

  private notifyInactive(): void {
    if (this.call) return;
    for (const resolve of this.inactiveWaiters) resolve();
    this.inactiveWaiters.clear();
  }
}
