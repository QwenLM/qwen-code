/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Marker constants shared by build_sandbox.js and its tests. They live here
// (not in build_sandbox.js) because importing that script runs the image
// build at module scope, which a test cannot do.
export const BUILDER_TARBALL_COPY_LINE =
  'COPY --from=builder /home/node/app/dist/*.tgz /tmp/';
export const RUNTIME_STAGE_MARKER = '# Runtime stage';
