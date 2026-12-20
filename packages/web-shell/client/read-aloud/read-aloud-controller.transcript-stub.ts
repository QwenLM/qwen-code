/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// An exported transcript is a read-only document: nothing there can start
// playback, so there is no session to tear down. Stubbing the controller keeps
// it — and the speech-text scanner behind it — out of the byte budget
// web-templates enforces on the inlined renderer.
export const useReadAloudTranscriptTeardown = () => undefined;
