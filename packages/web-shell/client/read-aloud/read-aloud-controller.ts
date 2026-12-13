/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useSyncExternalStore } from 'react';
import {
  detectSpeechLang,
  extractSpeechText,
  selectSpeechVoice,
  splitSpeechChunks,
} from './speech-text';

export const READ_ALOUD_STORAGE_KEY = 'qwen-code-web-shell-read-aloud';

export const READ_ALOUD_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

export type ReadAloudRate = (typeof READ_ALOUD_RATES)[number];

export interface ReadAloudPreferences {
  /** Restrict playback to on-device voices (`voice.localService === true`). */
  localOnly: boolean;
  /** Explicit `SpeechSynthesisVoice.voiceURI`, or `''` for auto-matching. */
  voiceURI: string;
  /** Playback speed multiplier. */
  rate: number;
}

export type ReadAloudErrorCode =
  | 'unsupported'
  | 'no-local-voice'
  | 'empty-text'
  | 'synthesis-failed';

export interface ReadAloudVoiceInfo {
  voiceURI: string;
  name: string;
  lang: string;
  localService: boolean;
  isDefault: boolean;
}

export interface ReadAloudSnapshot {
  supported: boolean;
  activeId: string | null;
  error: { id: string; code: ReadAloudErrorCode } | null;
  preferences: ReadAloudPreferences;
  persistent: boolean;
  voices: readonly ReadAloudVoiceInfo[];
}

const DEFAULT_PREFERENCES: ReadAloudPreferences = {
  localOnly: true,
  voiceURI: '',
  rate: 1,
};

const SERVER_SNAPSHOT: ReadAloudSnapshot = {
  supported: false,
  activeId: null,
  error: null,
  preferences: DEFAULT_PREFERENCES,
  persistent: false,
  voices: [],
};

const VOICE_WAIT_TIMEOUT_MS = 400;

function getSpeechSynthesis(): SpeechSynthesis | null {
  if (typeof window === 'undefined') return null;
  if (
    typeof window.speechSynthesis !== 'object' ||
    window.speechSynthesis === null ||
    typeof window.speechSynthesis.speak !== 'function' ||
    typeof window.SpeechSynthesisUtterance !== 'function'
  ) {
    return null;
  }
  return window.speechSynthesis;
}

function normalizeRate(raw: unknown): ReadAloudRate {
  if (
    typeof raw === 'number' &&
    (READ_ALOUD_RATES as readonly number[]).includes(raw)
  ) {
    return raw as ReadAloudRate;
  }
  return 1;
}

function readStoredPreferences(): {
  preferences: ReadAloudPreferences;
  persistent: boolean;
} {
  if (typeof window === 'undefined') {
    return { preferences: DEFAULT_PREFERENCES, persistent: false };
  }
  try {
    const raw = window.localStorage.getItem(READ_ALOUD_STORAGE_KEY);
    if (!raw) {
      return { preferences: { ...DEFAULT_PREFERENCES }, persistent: true };
    }
    const parsed = JSON.parse(raw) as Partial<ReadAloudPreferences> | null;
    return {
      preferences: {
        localOnly:
          typeof parsed?.localOnly === 'boolean'
            ? parsed.localOnly
            : DEFAULT_PREFERENCES.localOnly,
        voiceURI:
          typeof parsed?.voiceURI === 'string'
            ? parsed.voiceURI
            : DEFAULT_PREFERENCES.voiceURI,
        rate: normalizeRate(parsed?.rate),
      },
      persistent: true,
    };
  } catch {
    return { preferences: { ...DEFAULT_PREFERENCES }, persistent: false };
  }
}

function writeStoredPreferences(preferences: ReadAloudPreferences): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(
      READ_ALOUD_STORAGE_KEY,
      JSON.stringify(preferences),
    );
    return true;
  } catch {
    return false;
  }
}

function toVoiceInfoList(
  voices: readonly SpeechSynthesisVoice[],
): ReadAloudVoiceInfo[] {
  const seen = new Set<string>();
  const list: ReadAloudVoiceInfo[] = [];
  for (const voice of voices) {
    if (!voice.voiceURI || seen.has(voice.voiceURI)) continue;
    seen.add(voice.voiceURI);
    list.push({
      voiceURI: voice.voiceURI,
      name: voice.name,
      lang: voice.lang,
      localService: Boolean(voice.localService),
      isDefault: Boolean(voice.default),
    });
  }
  return list;
}

function readRawVoices(synth: SpeechSynthesis | null): SpeechSynthesisVoice[] {
  if (!synth || typeof synth.getVoices !== 'function') return [];
  try {
    return synth.getVoices() ?? [];
  } catch {
    return [];
  }
}

let initialized = false;
let playbackToken = 0;
let activeVoiceIsLocal: boolean | null = null;
let voicesListenerCleanup: (() => void) | null = null;
let unloadListenerCleanup: (() => void) | null = null;
let storageListenerCleanup: (() => void) | null = null;
const listeners = new Set<() => void>();

let state: ReadAloudSnapshot = SERVER_SNAPSHOT;

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function setState(next: ReadAloudSnapshot): void {
  state = next;
  emit();
}

function applyStoredPreferences(): void {
  const { preferences, persistent } = readStoredPreferences();
  if (
    preferences.localOnly &&
    state.activeId !== null &&
    activeVoiceIsLocal !== true
  ) {
    stopReadAloud();
  }
  setState({
    ...state,
    preferences,
    persistent,
  });
}

function attachBrowserListeners(): void {
  const synth = getSpeechSynthesis();
  if (synth && !voicesListenerCleanup) {
    const handleVoicesChanged = () => {
      refreshReadAloudVoices();
    };
    if (typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', handleVoicesChanged);
      voicesListenerCleanup = () => {
        synth.removeEventListener('voiceschanged', handleVoicesChanged);
      };
    }
  }
  if (typeof window !== 'undefined' && !unloadListenerCleanup) {
    const handleUnload = () => {
      stopReadAloud();
    };
    window.addEventListener('pagehide', handleUnload);
    window.addEventListener('beforeunload', handleUnload);
    unloadListenerCleanup = () => {
      window.removeEventListener('pagehide', handleUnload);
      window.removeEventListener('beforeunload', handleUnload);
    };
  }
  if (typeof window !== 'undefined' && !storageListenerCleanup) {
    const handleStorage = (event: StorageEvent) => {
      // A null key means storage was cleared, which also resets preferences.
      if (event.key !== null && event.key !== READ_ALOUD_STORAGE_KEY) return;
      applyStoredPreferences();
    };
    window.addEventListener('storage', handleStorage);
    storageListenerCleanup = () => {
      window.removeEventListener('storage', handleStorage);
    };
  }
}

function ensureInitialized(): void {
  if (initialized) return;
  if (typeof window === 'undefined') return;
  initialized = true;
  const synth = getSpeechSynthesis();
  const { preferences, persistent } = readStoredPreferences();
  state = {
    supported: synth !== null,
    activeId: null,
    error: null,
    preferences,
    persistent,
    voices: toVoiceInfoList(readRawVoices(synth)),
  };
  attachBrowserListeners();
}

function waitForVoices(
  synth: SpeechSynthesis,
): Promise<SpeechSynthesisVoice[]> {
  const immediate = readRawVoices(synth);
  if (immediate.length > 0) return Promise.resolve(immediate);

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (typeof synth.removeEventListener === 'function') {
        synth.removeEventListener('voiceschanged', handleVoicesChanged);
      }
      resolve(readRawVoices(synth));
    };
    const handleVoicesChanged = () => {
      if (readRawVoices(synth).length > 0) {
        finish();
      }
    };
    if (typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', handleVoicesChanged);
    }
    const timer = window.setTimeout(finish, VOICE_WAIT_TIMEOUT_MS);
  });
}

export function getReadAloudSnapshot(): ReadAloudSnapshot {
  ensureInitialized();
  return state;
}

export function getReadAloudServerSnapshot(): ReadAloudSnapshot {
  return SERVER_SNAPSHOT;
}

export function subscribeReadAloud(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useReadAloud(): ReadAloudSnapshot {
  return useSyncExternalStore(
    subscribeReadAloud,
    getReadAloudSnapshot,
    getReadAloudServerSnapshot,
  );
}

export function refreshReadAloudVoices(): void {
  ensureInitialized();
  const synth = getSpeechSynthesis();
  const nextVoices = toVoiceInfoList(readRawVoices(synth));
  const supported = synth !== null;
  if (
    supported === state.supported &&
    nextVoices.length === state.voices.length &&
    nextVoices.every(
      (voice, idx) =>
        voice.voiceURI === state.voices[idx]?.voiceURI &&
        voice.localService === state.voices[idx]?.localService &&
        voice.lang === state.voices[idx]?.lang &&
        voice.name === state.voices[idx]?.name,
    )
  ) {
    return;
  }
  setState({
    ...state,
    supported,
    voices: nextVoices,
  });
}

export function stopReadAloud(): void {
  ensureInitialized();
  playbackToken += 1;
  activeVoiceIsLocal = null;
  const synth = getSpeechSynthesis();
  if (synth && (synth.speaking || synth.pending || state.activeId !== null)) {
    try {
      synth.cancel();
    } catch {
      // Ignore browser-specific cancel errors when idle.
    }
  }
  if (state.activeId !== null || state.error !== null) {
    setState({
      ...state,
      activeId: null,
      error: null,
    });
  }
}

export function stopReadAloudIfActive(id: string): void {
  if (state.activeId === id) {
    stopReadAloud();
  }
}

export function clearReadAloudError(id?: string): void {
  if (!state.error) return;
  if (id !== undefined && state.error.id !== id) return;
  setState({
    ...state,
    error: null,
  });
}

function updatePreferences(
  updater: (current: ReadAloudPreferences) => ReadAloudPreferences,
): void {
  ensureInitialized();
  const nextPrefs = updater(state.preferences);
  const persistent = writeStoredPreferences(nextPrefs);
  setState({
    ...state,
    preferences: nextPrefs,
    persistent,
  });
}

export function setReadAloudLocalOnly(localOnly: boolean): void {
  ensureInitialized();
  if (localOnly && state.activeId !== null && activeVoiceIsLocal !== true) {
    stopReadAloud();
  }
  updatePreferences((current) => {
    let voiceURI = current.voiceURI;
    if (localOnly && voiceURI) {
      const match = state.voices.find((voice) => voice.voiceURI === voiceURI);
      if (match && !match.localService) {
        voiceURI = '';
      }
    }
    return {
      ...current,
      localOnly,
      voiceURI,
    };
  });
}

export function setReadAloudVoiceURI(voiceURI: string): void {
  updatePreferences((current) => ({
    ...current,
    voiceURI,
  }));
}

export function setReadAloudRate(rate: number): void {
  const safeRate = normalizeRate(rate);
  updatePreferences((current) => ({
    ...current,
    rate: safeRate,
  }));
}

export async function toggleReadAloud(
  id: string,
  markdown: string,
  fallbackLang = 'en',
): Promise<void> {
  ensureInitialized();
  if (state.activeId === id) {
    stopReadAloud();
    return;
  }

  const synth = getSpeechSynthesis();
  if (!synth) {
    setState({
      ...state,
      supported: false,
      activeId: null,
      error: { id, code: 'unsupported' },
    });
    return;
  }

  const readable = extractSpeechText(markdown);
  const chunks = splitSpeechChunks(readable);
  if (chunks.length === 0) {
    stopReadAloud();
    setState({
      ...state,
      error: { id, code: 'empty-text' },
    });
    return;
  }

  // Cancel any in-flight utterance before queuing the new message.
  playbackToken += 1;
  const token = playbackToken;
  activeVoiceIsLocal = null;
  if (synth.speaking || synth.pending || state.activeId !== null) {
    try {
      synth.cancel();
    } catch {
      // Ignore cancel errors from idle engines.
    }
  }

  setState({
    ...state,
    supported: true,
    activeId: id,
    error: null,
  });

  const startWithVoices = (
    rawVoices: readonly SpeechSynthesisVoice[],
  ): void => {
    if (token !== playbackToken) return;

    const voiceList = toVoiceInfoList(rawVoices);
    const prefs = state.preferences;
    const lang = detectSpeechLang(readable, fallbackLang);
    const selectedVoice = selectSpeechVoice(rawVoices, {
      localOnly: prefs.localOnly,
      voiceURI: prefs.voiceURI,
      lang,
    });

    if (prefs.localOnly && !selectedVoice) {
      setState({
        ...state,
        activeId: null,
        voices: voiceList,
        error: { id, code: 'no-local-voice' },
      });
      return;
    }

    activeVoiceIsLocal = selectedVoice
      ? Boolean(selectedVoice.localService)
      : false;
    setState({
      ...state,
      voices: voiceList,
    });

    const speakChunk = (index: number): void => {
      if (token !== playbackToken) return;
      if (index >= chunks.length) {
        activeVoiceIsLocal = null;
        setState({
          ...state,
          activeId: null,
        });
        return;
      }

      const utterance = new window.SpeechSynthesisUtterance(chunks[index]!);
      if (selectedVoice) {
        utterance.voice = selectedVoice;
        utterance.lang = selectedVoice.lang || lang;
      } else {
        utterance.lang = lang;
      }
      utterance.rate = prefs.rate;

      utterance.onend = () => {
        if (token !== playbackToken) return;
        speakChunk(index + 1);
      };

      utterance.onerror = (event: SpeechSynthesisErrorEvent) => {
        if (token !== playbackToken) return;
        activeVoiceIsLocal = null;
        // Controller-initiated stops already bumped playbackToken, so a
        // current-token cancel/interrupt came from the engine itself and still
        // ends this playback — reset the state instead of leaving it active.
        const engineInterrupted =
          event?.error === 'canceled' || event?.error === 'interrupted';
        setState({
          ...state,
          activeId: null,
          error: engineInterrupted ? null : { id, code: 'synthesis-failed' },
        });
      };

      try {
        synth.speak(utterance);
      } catch {
        if (token !== playbackToken) return;
        activeVoiceIsLocal = null;
        setState({
          ...state,
          activeId: null,
          error: { id, code: 'synthesis-failed' },
        });
      }
    };

    speakChunk(0);
  };

  // Speak synchronously inside the click gesture when voices are already loaded
  // (required by iOS/macOS Safari); only wait for voiceschanged when empty.
  const immediateVoices = readRawVoices(synth);
  if (immediateVoices.length > 0) {
    startWithVoices(immediateVoices);
    return;
  }

  const loadedVoices = await waitForVoices(synth);
  startWithVoices(loadedVoices);
}

/** Resets singleton controller state between isolated unit tests. */
export function resetReadAloudControllerForTest(): void {
  playbackToken += 1;
  activeVoiceIsLocal = null;
  voicesListenerCleanup?.();
  voicesListenerCleanup = null;
  unloadListenerCleanup?.();
  unloadListenerCleanup = null;
  storageListenerCleanup?.();
  storageListenerCleanup = null;
  listeners.clear();
  initialized = false;
  state = SERVER_SNAPSHOT;
}
