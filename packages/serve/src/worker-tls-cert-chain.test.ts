/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { bootValidateServingCert } from './worker-tls-cert-chain.js';

// A self-signed cert whose validity window is entirely in the future
// (notBefore = 2099-01-01, notAfter = 2100-01-01). Not a real secret.
const TEST_TLS_CERT_NOT_YET_VALID = `-----BEGIN CERTIFICATE-----
MIICnjCCAYYCAhAAMA0GCSqGSIb3DQEBCwUAMBExDzANBgNVBAMMBnRlc3RjYTAi
GA8yMDk5MDEwMTAwMDAwMFoYDzIxMDAwMTAxMDAwMDAwWjAUMRIwEAYDVQQDDAls
b2NhbGhvc3QwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDCVob6QzUW
Ib4qZLOxXB7rGJfc+sw+xMqt+rWtmmzcEJGQqjEEO/ZX+ic20Q5vCBiORRxKPcLW
n8DJHYynTFXOfq/iSrH7aBm1fjzeE41iPdnqk4RFi4PbFu+RV9L5AXP0zVWIYEEF
6r0q2rK/qLsqt0Z3P3lW5wQq54iEx/3oq1mPOxf9oTQAn7vOUlQoOeIVE4Ogrg5a
WUgamMHCr3CGXK4yT2fHSXegzvggzTrC2uyk4VR6+JAOGplQJY7j0ANQc7DpPaaJ
bUPUZ3trLs9vg0Kkudw01qhSz3cZGUJ8KfcXWoSX9mmuJL9OzYxON8aL1el91SEm
++26r8kG/0qRAgMBAAEwDQYJKoZIhvcNAQELBQADggEBAFCNR8bNs3XhVCHPzbVA
8u8aasYdWzrC+k07UWPXas1mDhVfflU00NEwaGBtgg7toEXBhrPkOjVK7m8qagjl
jnlLNUMJafOdBGrecnx4XkHYz/ZyAPEKDjr7tJ4V+Psxw6P2Aagcdyj9CDpj7xG0
pRnlmuZHoEqTI2iSXhyR7fJD4TCz9T6vU2VSGXcBpWoicL4kCq//p3MYNTYGxixr
fCjyLboMG8LJMVOwxhQfgPfV8rzW76ov2qK/6H0tVQ4rglMNtVTq7T28zERNMCJr
rvT9czSoN1Wg8kRkSx0O/9A9lxWRtxS5p3F3wt5KSqcwDF5YK73sDZiMFgyDNY3F
72Q=
-----END CERTIFICATE-----
`;

describe('bootValidateServingCert', () => {
  it('rejects a certificate whose validity window has not started yet', () => {
    expect(() =>
      bootValidateServingCert(
        Buffer.from(TEST_TLS_CERT_NOT_YET_VALID),
        'cert.pem',
      ),
    ).toThrow(/is not yet valid/);
  });
});
