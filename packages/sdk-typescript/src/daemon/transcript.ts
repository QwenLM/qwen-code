/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export {
  createStreamingChatRecordProjector,
  projectChatRecordsToDaemonTranscript,
  projectChatRecordsToDaemonTranscriptAsync,
  TranscriptProjectionInputError,
} from './ui/chat-record-transcript.js';
export type {
  ChatRecordTranscriptOptions,
  ChatRecordTranscriptProjection,
  StreamingChatRecordProjector,
  TranscriptProjectionDiagnostic,
  TranscriptProjectionInputErrorCode,
} from './ui/chat-record-transcript.js';
export type { DaemonResourceLink, DaemonTranscriptBlock } from './ui/types.js';
