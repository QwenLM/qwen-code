// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

pub(crate) const DEFAULT_PREFIX_CHUNK_SIZE: u64 = 1024 * 1024;
const MIN_PREFIX_CHUNK_SIZE: u64 = 64;
const MAX_PREFIX_CHUNK_SIZE: u64 = 64 * 1024 * 1024;

// ---------- Zero-dependency SHA-256 & parallel chunked prefix verification ----------

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

pub(crate) const SHA256_IV: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

macro_rules! sha256_rnd {
    ($a:ident, $b:ident, $c:ident, $d:ident, $e:ident, $f:ident, $g:ident, $h:ident, $wk:expr) => {{
        let s1 = $e.rotate_right(6) ^ $e.rotate_right(11) ^ $e.rotate_right(25);
        let ch = ($e & $f) ^ ((!$e) & $g);
        let t1 = $h.wrapping_add(s1).wrapping_add(ch).wrapping_add($wk);
        let s0 = $a.rotate_right(2) ^ $a.rotate_right(13) ^ $a.rotate_right(22);
        let maj = ($a & $b) ^ ($a & $c) ^ ($b & $c);
        $d = $d.wrapping_add(t1);
        $h = t1.wrapping_add(s0).wrapping_add(maj);
    }};
}

macro_rules! sha256_msg_sched {
    ($w:ident, $i:expr) => {{
        let w15 = $w[($i + 1) & 15];
        let w2 = $w[($i + 14) & 15];
        let s0 = w15.rotate_right(7) ^ w15.rotate_right(18) ^ (w15 >> 3);
        let s1 = w2.rotate_right(17) ^ w2.rotate_right(19) ^ (w2 >> 10);
        let val = $w[$i & 15]
            .wrapping_add(s0)
            .wrapping_add($w[($i + 9) & 15])
            .wrapping_add(s1);
        $w[$i & 15] = val;
        val
    }};
}

pub(crate) fn sha256_compress_scalar(state: &mut [u32; 8], blocks: &[u8]) {
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
    for chunk in blocks.chunks_exact(64) {
        let mut w = [0u32; 16];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
        }
        let (sa, sb, sc, sd, se, sf, sg, sh) = (a, b, c, d, e, f, g, h);

        sha256_rnd!(a, b, c, d, e, f, g, h, SHA256_K[0].wrapping_add(w[0]));
        sha256_rnd!(h, a, b, c, d, e, f, g, SHA256_K[1].wrapping_add(w[1]));
        sha256_rnd!(g, h, a, b, c, d, e, f, SHA256_K[2].wrapping_add(w[2]));
        sha256_rnd!(f, g, h, a, b, c, d, e, SHA256_K[3].wrapping_add(w[3]));
        sha256_rnd!(e, f, g, h, a, b, c, d, SHA256_K[4].wrapping_add(w[4]));
        sha256_rnd!(d, e, f, g, h, a, b, c, SHA256_K[5].wrapping_add(w[5]));
        sha256_rnd!(c, d, e, f, g, h, a, b, SHA256_K[6].wrapping_add(w[6]));
        sha256_rnd!(b, c, d, e, f, g, h, a, SHA256_K[7].wrapping_add(w[7]));
        sha256_rnd!(a, b, c, d, e, f, g, h, SHA256_K[8].wrapping_add(w[8]));
        sha256_rnd!(h, a, b, c, d, e, f, g, SHA256_K[9].wrapping_add(w[9]));
        sha256_rnd!(g, h, a, b, c, d, e, f, SHA256_K[10].wrapping_add(w[10]));
        sha256_rnd!(f, g, h, a, b, c, d, e, SHA256_K[11].wrapping_add(w[11]));
        sha256_rnd!(e, f, g, h, a, b, c, d, SHA256_K[12].wrapping_add(w[12]));
        sha256_rnd!(d, e, f, g, h, a, b, c, SHA256_K[13].wrapping_add(w[13]));
        sha256_rnd!(c, d, e, f, g, h, a, b, SHA256_K[14].wrapping_add(w[14]));
        sha256_rnd!(b, c, d, e, f, g, h, a, SHA256_K[15].wrapping_add(w[15]));

        let mut base = 16usize;
        while base < 64 {
            let w0 = sha256_msg_sched!(w, 0);
            sha256_rnd!(a, b, c, d, e, f, g, h, SHA256_K[base].wrapping_add(w0));
            let w1 = sha256_msg_sched!(w, 1);
            sha256_rnd!(h, a, b, c, d, e, f, g, SHA256_K[base + 1].wrapping_add(w1));
            let w2 = sha256_msg_sched!(w, 2);
            sha256_rnd!(g, h, a, b, c, d, e, f, SHA256_K[base + 2].wrapping_add(w2));
            let w3 = sha256_msg_sched!(w, 3);
            sha256_rnd!(f, g, h, a, b, c, d, e, SHA256_K[base + 3].wrapping_add(w3));
            let w4 = sha256_msg_sched!(w, 4);
            sha256_rnd!(e, f, g, h, a, b, c, d, SHA256_K[base + 4].wrapping_add(w4));
            let w5 = sha256_msg_sched!(w, 5);
            sha256_rnd!(d, e, f, g, h, a, b, c, SHA256_K[base + 5].wrapping_add(w5));
            let w6 = sha256_msg_sched!(w, 6);
            sha256_rnd!(c, d, e, f, g, h, a, b, SHA256_K[base + 6].wrapping_add(w6));
            let w7 = sha256_msg_sched!(w, 7);
            sha256_rnd!(b, c, d, e, f, g, h, a, SHA256_K[base + 7].wrapping_add(w7));
            let w8 = sha256_msg_sched!(w, 8);
            sha256_rnd!(a, b, c, d, e, f, g, h, SHA256_K[base + 8].wrapping_add(w8));
            let w9 = sha256_msg_sched!(w, 9);
            sha256_rnd!(h, a, b, c, d, e, f, g, SHA256_K[base + 9].wrapping_add(w9));
            let w10 = sha256_msg_sched!(w, 10);
            sha256_rnd!(g, h, a, b, c, d, e, f, SHA256_K[base + 10].wrapping_add(w10));
            let w11 = sha256_msg_sched!(w, 11);
            sha256_rnd!(f, g, h, a, b, c, d, e, SHA256_K[base + 11].wrapping_add(w11));
            let w12 = sha256_msg_sched!(w, 12);
            sha256_rnd!(e, f, g, h, a, b, c, d, SHA256_K[base + 12].wrapping_add(w12));
            let w13 = sha256_msg_sched!(w, 13);
            sha256_rnd!(d, e, f, g, h, a, b, c, SHA256_K[base + 13].wrapping_add(w13));
            let w14 = sha256_msg_sched!(w, 14);
            sha256_rnd!(c, d, e, f, g, h, a, b, SHA256_K[base + 14].wrapping_add(w14));
            let w15 = sha256_msg_sched!(w, 15);
            sha256_rnd!(b, c, d, e, f, g, h, a, SHA256_K[base + 15].wrapping_add(w15));
            base += 16;
        }

        a = a.wrapping_add(sa);
        b = b.wrapping_add(sb);
        c = c.wrapping_add(sc);
        d = d.wrapping_add(sd);
        e = e.wrapping_add(se);
        f = f.wrapping_add(sf);
        g = g.wrapping_add(sg);
        h = h.wrapping_add(sh);
    }
    *state = [a, b, c, d, e, f, g, h];
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,bmi1,bmi2")]
unsafe fn sha256_compress_avx2_8x(state: &mut [u32; 8], blocks: &[u8]) {
    use std::arch::x86_64::*;

    #[inline(always)]
    unsafe fn rotr256<const N: i32, const M: i32>(x: __m256i) -> __m256i {
        _mm256_or_si256(_mm256_srli_epi32::<N>(x), _mm256_slli_epi32::<M>(x))
    }

    #[inline(always)]
    unsafe fn transpose4x2(
        r0: __m256i,
        r1: __m256i,
        r2: __m256i,
        r3: __m256i,
    ) -> (__m256i, __m256i, __m256i, __m256i) {
        let t0 = _mm256_unpacklo_epi32(r0, r1);
        let t1 = _mm256_unpacklo_epi32(r2, r3);
        let t2 = _mm256_unpackhi_epi32(r0, r1);
        let t3 = _mm256_unpackhi_epi32(r2, r3);
        (
            _mm256_unpacklo_epi64(t0, t1),
            _mm256_unpackhi_epi64(t0, t1),
            _mm256_unpacklo_epi64(t2, t3),
            _mm256_unpackhi_epi64(t2, t3),
        )
    }

    let bswap = _mm256_setr_epi8(
        3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12,
        3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12,
    );
    let mut wk = [[0u32; 64]; 8];
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;

    let mut offset = 0usize;
    while offset + 512 <= blocks.len() {
        let ptr = blocks.as_ptr().add(offset);
        let mut w = [_mm256_setzero_si256(); 16];
        for grp in 0..4 {
            let load_pair = |lo_blk: usize, hi_blk: usize| -> __m256i {
                let lo = _mm_loadu_si128(ptr.add(lo_blk * 64 + grp * 16) as *const __m128i);
                let hi = _mm_loadu_si128(ptr.add(hi_blk * 64 + grp * 16) as *const __m128i);
                _mm256_shuffle_epi8(
                    _mm256_inserti128_si256::<1>(_mm256_castsi128_si256(lo), hi),
                    bswap,
                )
            };
            let v0 = load_pair(0, 4);
            let v1 = load_pair(1, 5);
            let v2 = load_pair(2, 6);
            let v3 = load_pair(3, 7);
            let kv128 = _mm_loadu_si128(SHA256_K.as_ptr().add(grp * 4) as *const __m128i);
            let kv = _mm256_broadcastsi128_si256(kv128);
            let s0 = _mm256_add_epi32(v0, kv);
            let s1 = _mm256_add_epi32(v1, kv);
            let s2 = _mm256_add_epi32(v2, kv);
            let s3 = _mm256_add_epi32(v3, kv);
            _mm_storeu_si128(
                wk[0].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_castsi256_si128(s0),
            );
            _mm_storeu_si128(
                wk[4].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s0),
            );
            _mm_storeu_si128(
                wk[1].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_castsi256_si128(s1),
            );
            _mm_storeu_si128(
                wk[5].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s1),
            );
            _mm_storeu_si128(
                wk[2].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_castsi256_si128(s2),
            );
            _mm_storeu_si128(
                wk[6].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s2),
            );
            _mm_storeu_si128(
                wk[3].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_castsi256_si128(s3),
            );
            _mm_storeu_si128(
                wk[7].as_mut_ptr().add(grp * 4) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s3),
            );
            let (t0, t1, t2, t3) = transpose4x2(v0, v1, v2, v3);
            w[grp * 4] = t0;
            w[grp * 4 + 1] = t1;
            w[grp * 4 + 2] = t2;
            w[grp * 4 + 3] = t3;
        }
        let mut r = 16usize;
        while r < 64 {
            let mut t = [_mm256_setzero_si256(); 4];
            for j in 0..4 {
                let idx = r + j;
                let w15 = w[(idx + 1) & 15];
                let w2 = w[(idx + 14) & 15];
                let s0 = _mm256_xor_si256(
                    _mm256_xor_si256(rotr256::<7, 25>(w15), rotr256::<18, 14>(w15)),
                    _mm256_srli_epi32::<3>(w15),
                );
                let s1 = _mm256_xor_si256(
                    _mm256_xor_si256(rotr256::<17, 15>(w2), rotr256::<19, 13>(w2)),
                    _mm256_srli_epi32::<10>(w2),
                );
                let val = _mm256_add_epi32(
                    _mm256_add_epi32(w[idx & 15], s0),
                    _mm256_add_epi32(w[(idx + 9) & 15], s1),
                );
                w[idx & 15] = val;
                t[j] = val;
            }
            let (t0, t1, t2, t3) = transpose4x2(t[0], t[1], t[2], t[3]);
            let kv128 = _mm_loadu_si128(SHA256_K.as_ptr().add(r) as *const __m128i);
            let kv = _mm256_broadcastsi128_si256(kv128);
            let s0 = _mm256_add_epi32(t0, kv);
            let s1 = _mm256_add_epi32(t1, kv);
            let s2 = _mm256_add_epi32(t2, kv);
            let s3 = _mm256_add_epi32(t3, kv);
            _mm_storeu_si128(
                wk[0].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_castsi256_si128(s0),
            );
            _mm_storeu_si128(
                wk[4].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s0),
            );
            _mm_storeu_si128(
                wk[1].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_castsi256_si128(s1),
            );
            _mm_storeu_si128(
                wk[5].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s1),
            );
            _mm_storeu_si128(
                wk[2].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_castsi256_si128(s2),
            );
            _mm_storeu_si128(
                wk[6].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s2),
            );
            _mm_storeu_si128(
                wk[3].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_castsi256_si128(s3),
            );
            _mm_storeu_si128(
                wk[7].as_mut_ptr().add(r) as *mut __m128i,
                _mm256_extracti128_si256::<1>(s3),
            );
            r += 4;
        }

        for p in &wk {
            let (sa, sb, sc, sd, se, sf, sg, sh) = (a, b, c, d, e, f, g, h);
            let mut r = 0usize;
            while r < 64 {
                sha256_rnd!(a, b, c, d, e, f, g, h, p[r]);
                sha256_rnd!(h, a, b, c, d, e, f, g, p[r + 1]);
                sha256_rnd!(g, h, a, b, c, d, e, f, p[r + 2]);
                sha256_rnd!(f, g, h, a, b, c, d, e, p[r + 3]);
                sha256_rnd!(e, f, g, h, a, b, c, d, p[r + 4]);
                sha256_rnd!(d, e, f, g, h, a, b, c, p[r + 5]);
                sha256_rnd!(c, d, e, f, g, h, a, b, p[r + 6]);
                sha256_rnd!(b, c, d, e, f, g, h, a, p[r + 7]);
                r += 8;
            }
            a = a.wrapping_add(sa);
            b = b.wrapping_add(sb);
            c = c.wrapping_add(sc);
            d = d.wrapping_add(sd);
            e = e.wrapping_add(se);
            f = f.wrapping_add(sf);
            g = g.wrapping_add(sg);
            h = h.wrapping_add(sh);
        }
        offset += 512;
    }
    *state = [a, b, c, d, e, f, g, h];
}

#[cfg(all(unix, target_arch = "x86_64"))]
#[target_feature(enable = "avx2")]
pub(crate) unsafe fn sha256_compress_avx2_8way(states: &mut [[u32; 8]; 8], lanes: [&[u8]; 8]) {
    use std::arch::x86_64::*;

    #[inline(always)]
    unsafe fn rotr256<const N: i32, const M: i32>(x: __m256i) -> __m256i {
        _mm256_or_si256(_mm256_srli_epi32::<N>(x), _mm256_slli_epi32::<M>(x))
    }

    let nblocks = lanes[0].len() / 64;
    let mut a = _mm256_setr_epi32(
        states[0][0] as i32, states[1][0] as i32, states[2][0] as i32, states[3][0] as i32,
        states[4][0] as i32, states[5][0] as i32, states[6][0] as i32, states[7][0] as i32,
    );
    let mut b = _mm256_setr_epi32(
        states[0][1] as i32, states[1][1] as i32, states[2][1] as i32, states[3][1] as i32,
        states[4][1] as i32, states[5][1] as i32, states[6][1] as i32, states[7][1] as i32,
    );
    let mut c = _mm256_setr_epi32(
        states[0][2] as i32, states[1][2] as i32, states[2][2] as i32, states[3][2] as i32,
        states[4][2] as i32, states[5][2] as i32, states[6][2] as i32, states[7][2] as i32,
    );
    let mut d = _mm256_setr_epi32(
        states[0][3] as i32, states[1][3] as i32, states[2][3] as i32, states[3][3] as i32,
        states[4][3] as i32, states[5][3] as i32, states[6][3] as i32, states[7][3] as i32,
    );
    let mut e = _mm256_setr_epi32(
        states[0][4] as i32, states[1][4] as i32, states[2][4] as i32, states[3][4] as i32,
        states[4][4] as i32, states[5][4] as i32, states[6][4] as i32, states[7][4] as i32,
    );
    let mut f = _mm256_setr_epi32(
        states[0][5] as i32, states[1][5] as i32, states[2][5] as i32, states[3][5] as i32,
        states[4][5] as i32, states[5][5] as i32, states[6][5] as i32, states[7][5] as i32,
    );
    let mut g = _mm256_setr_epi32(
        states[0][6] as i32, states[1][6] as i32, states[2][6] as i32, states[3][6] as i32,
        states[4][6] as i32, states[5][6] as i32, states[6][6] as i32, states[7][6] as i32,
    );
    let mut h = _mm256_setr_epi32(
        states[0][7] as i32, states[1][7] as i32, states[2][7] as i32, states[3][7] as i32,
        states[4][7] as i32, states[5][7] as i32, states[6][7] as i32, states[7][7] as i32,
    );
    let mut w = [_mm256_setzero_si256(); 16];
    for blk in 0..nblocks {
        let off = blk * 64;
        for i in 0..16 {
            let j = off + i * 4;
            let load = |l: usize| -> i32 {
                let s = lanes[l];
                u32::from_be_bytes([s[j], s[j + 1], s[j + 2], s[j + 3]]) as i32
            };
            w[i] = _mm256_setr_epi32(
                load(0), load(1), load(2), load(3), load(4), load(5), load(6), load(7),
            );
        }
        let (sa, sb, sc, sd, se, sf, sg, sh) = (a, b, c, d, e, f, g, h);
        for r in 0..64 {
            let wi = if r < 16 {
                w[r]
            } else {
                let w15 = w[(r + 1) & 15];
                let w2 = w[(r + 14) & 15];
                let s0 = _mm256_xor_si256(
                    _mm256_xor_si256(rotr256::<7, 25>(w15), rotr256::<18, 14>(w15)),
                    _mm256_srli_epi32::<3>(w15),
                );
                let s1 = _mm256_xor_si256(
                    _mm256_xor_si256(rotr256::<17, 15>(w2), rotr256::<19, 13>(w2)),
                    _mm256_srli_epi32::<10>(w2),
                );
                let val = _mm256_add_epi32(
                    _mm256_add_epi32(w[r & 15], s0),
                    _mm256_add_epi32(w[(r + 9) & 15], s1),
                );
                w[r & 15] = val;
                val
            };
            let s1 = _mm256_xor_si256(
                _mm256_xor_si256(rotr256::<6, 26>(e), rotr256::<11, 21>(e)),
                rotr256::<25, 7>(e),
            );
            let ch = _mm256_xor_si256(_mm256_and_si256(e, f), _mm256_andnot_si256(e, g));
            let t1 = _mm256_add_epi32(
                _mm256_add_epi32(_mm256_add_epi32(h, s1), ch),
                _mm256_add_epi32(_mm256_set1_epi32(SHA256_K[r] as i32), wi),
            );
            let s0 = _mm256_xor_si256(
                _mm256_xor_si256(rotr256::<2, 30>(a), rotr256::<13, 19>(a)),
                rotr256::<22, 10>(a),
            );
            let maj = _mm256_xor_si256(
                _mm256_xor_si256(_mm256_and_si256(a, b), _mm256_and_si256(a, c)),
                _mm256_and_si256(b, c),
            );
            let t2 = _mm256_add_epi32(s0, maj);
            h = g;
            g = f;
            f = e;
            e = _mm256_add_epi32(d, t1);
            d = c;
            c = b;
            b = a;
            a = _mm256_add_epi32(t1, t2);
        }
        a = _mm256_add_epi32(a, sa);
        b = _mm256_add_epi32(b, sb);
        c = _mm256_add_epi32(c, sc);
        d = _mm256_add_epi32(d, sd);
        e = _mm256_add_epi32(e, se);
        f = _mm256_add_epi32(f, sf);
        g = _mm256_add_epi32(g, sg);
        h = _mm256_add_epi32(h, sh);
    }
    let regs = [a, b, c, d, e, f, g, h];
    for (word_i, reg) in regs.iter().enumerate() {
        let mut tmp = [0u32; 8];
        _mm256_storeu_si256(tmp.as_mut_ptr() as *mut __m256i, *reg);
        for lane in 0..8 {
            states[lane][word_i] = tmp[lane];
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sha,sse4.1")]
unsafe fn sha256_compress_shani(state: &mut [u32; 8], blocks: &[u8]) {
    use std::arch::x86_64::*;

    let bswap = _mm_setr_epi8(3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12);

    // Load [A,B,C,D] and [E,F,G,H] and pack into SHA-NI register layout:
    // state0 = [A, B, E, F] (lanes 3..0), state1 = [C, D, G, H] (lanes 3..0).
    let tmp = _mm_loadu_si128(state.as_ptr() as *const __m128i);
    let mut state1 = _mm_loadu_si128(state.as_ptr().add(4) as *const __m128i);
    let tmp = _mm_shuffle_epi32::<0xB1>(tmp);
    state1 = _mm_shuffle_epi32::<0x1B>(state1);
    let mut state0 = _mm_alignr_epi8::<8>(tmp, state1);
    state1 = _mm_blend_epi16::<0xF0>(state1, tmp);

    let mut offset = 0usize;
    while offset + 64 <= blocks.len() {
        let ptr = blocks.as_ptr().add(offset);
        let abef_save = state0;
        let cdgh_save = state1;

        let mut msg0 = _mm_shuffle_epi8(_mm_loadu_si128(ptr as *const __m128i), bswap);
        let mut msg = _mm_add_epi32(msg0, _mm_loadu_si128(SHA256_K.as_ptr() as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);

        let mut msg1 = _mm_shuffle_epi8(_mm_loadu_si128(ptr.add(16) as *const __m128i), bswap);
        msg = _mm_add_epi32(msg1, _mm_loadu_si128(SHA256_K.as_ptr().add(4) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);
        msg0 = _mm_sha256msg1_epu32(msg0, msg1);

        let mut msg2 = _mm_shuffle_epi8(_mm_loadu_si128(ptr.add(32) as *const __m128i), bswap);
        msg = _mm_add_epi32(msg2, _mm_loadu_si128(SHA256_K.as_ptr().add(8) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);
        msg1 = _mm_sha256msg1_epu32(msg1, msg2);

        let mut msg3 = _mm_shuffle_epi8(_mm_loadu_si128(ptr.add(48) as *const __m128i), bswap);
        msg = _mm_add_epi32(msg3, _mm_loadu_si128(SHA256_K.as_ptr().add(12) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg0 = _mm_add_epi32(msg0, _mm_alignr_epi8::<4>(msg3, msg2));
        msg0 = _mm_sha256msg2_epu32(msg0, msg3);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);
        msg2 = _mm_sha256msg1_epu32(msg2, msg3);

        // Rounds 16..51 (9 groups of 4 rounds with schedule updates)
        let mut k_off = 16usize;
        while k_off < 52 {
            msg = _mm_add_epi32(msg0, _mm_loadu_si128(SHA256_K.as_ptr().add(k_off) as *const __m128i));
            state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
            msg1 = _mm_add_epi32(msg1, _mm_alignr_epi8::<4>(msg0, msg3));
            msg1 = _mm_sha256msg2_epu32(msg1, msg0);
            msg = _mm_shuffle_epi32::<0x0E>(msg);
            state0 = _mm_sha256rnds2_epu32(state0, state1, msg);
            msg3 = _mm_sha256msg1_epu32(msg3, msg0);

            let prev0 = msg0;
            msg0 = msg1;
            msg1 = msg2;
            msg2 = msg3;
            msg3 = prev0;
            k_off += 4;
        }

        // Rounds 52..55
        msg = _mm_add_epi32(msg0, _mm_loadu_si128(SHA256_K.as_ptr().add(52) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg1 = _mm_add_epi32(msg1, _mm_alignr_epi8::<4>(msg0, msg3));
        msg1 = _mm_sha256msg2_epu32(msg1, msg0);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);

        // Rounds 56..59
        msg = _mm_add_epi32(msg1, _mm_loadu_si128(SHA256_K.as_ptr().add(56) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg2 = _mm_add_epi32(msg2, _mm_alignr_epi8::<4>(msg1, msg0));
        msg2 = _mm_sha256msg2_epu32(msg2, msg1);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);

        // Rounds 60..63
        msg = _mm_add_epi32(msg2, _mm_loadu_si128(SHA256_K.as_ptr().add(60) as *const __m128i));
        state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
        msg = _mm_shuffle_epi32::<0x0E>(msg);
        state0 = _mm_sha256rnds2_epu32(state0, state1, msg);

        state0 = _mm_add_epi32(state0, abef_save);
        state1 = _mm_add_epi32(state1, cdgh_save);
        offset += 64;
    }

    let tmp = _mm_shuffle_epi32::<0x1B>(state0);
    let state1 = _mm_shuffle_epi32::<0xB1>(state1);
    let abcd = _mm_blend_epi16::<0xF0>(tmp, state1);
    let efgh = _mm_alignr_epi8::<8>(state1, tmp);
    _mm_storeu_si128(state.as_mut_ptr() as *mut __m128i, abcd);
    _mm_storeu_si128(state.as_mut_ptr().add(4) as *mut __m128i, efgh);
}

#[cfg(all(target_arch = "aarch64", target_endian = "little"))]
#[target_feature(enable = "sha2")]
unsafe fn sha256_compress_aarch64_sha2(state: &mut [u32; 8], blocks: &[u8]) {
    use std::arch::aarch64::*;

    let mut abcd = vld1q_u32(state.as_ptr());
    let mut efgh = vld1q_u32(state.as_ptr().add(4));

    let mut offset = 0usize;
    while offset + 64 <= blocks.len() {
        let ptr = blocks.as_ptr().add(offset);
        let abcd_save = abcd;
        let efgh_save = efgh;

        let mut w0 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(ptr)));
        let mut w1 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(ptr.add(16))));
        let mut w2 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(ptr.add(32))));
        let mut w3 = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(ptr.add(48))));

        // Rounds 0..47 (12 groups of 4 rounds + message schedule)
        let mut k_off = 0usize;
        while k_off < 48 {
            let wk = vaddq_u32(w0, vld1q_u32(SHA256_K.as_ptr().add(k_off)));
            let prev = abcd;
            abcd = vsha256hq_u32(abcd, efgh, wk);
            efgh = vsha256h2q_u32(efgh, prev, wk);
            let next_w = vsha256su1q_u32(vsha256su0q_u32(w0, w1), w2, w3);
            w0 = w1;
            w1 = w2;
            w2 = w3;
            w3 = next_w;
            k_off += 4;
        }

        // Rounds 48..63 (final 4 groups of 4 rounds)
        for (w, k_idx) in [(w0, 48usize), (w1, 52), (w2, 56), (w3, 60)] {
            let wk = vaddq_u32(w, vld1q_u32(SHA256_K.as_ptr().add(k_idx)));
            let prev = abcd;
            abcd = vsha256hq_u32(abcd, efgh, wk);
            efgh = vsha256h2q_u32(efgh, prev, wk);
        }

        abcd = vaddq_u32(abcd, abcd_save);
        efgh = vaddq_u32(efgh, efgh_save);
        offset += 64;
    }

    vst1q_u32(state.as_mut_ptr(), abcd);
    vst1q_u32(state.as_mut_ptr().add(4), efgh);
}

#[derive(Clone)]
pub(crate) struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    pub(crate) total_len: u64,
}

impl Sha256 {
    pub(crate) fn new() -> Self {
        Self {
            state: SHA256_IV,
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress(&mut self, blocks: &[u8]) {
        #[cfg(target_arch = "x86_64")]
        {
            if std::is_x86_feature_detected!("sha") && std::is_x86_feature_detected!("sse4.1") {
                unsafe { sha256_compress_shani(&mut self.state, blocks) };
                return;
            }
            if blocks.len() >= 512
                && std::is_x86_feature_detected!("avx2")
                && std::is_x86_feature_detected!("bmi1")
                && std::is_x86_feature_detected!("bmi2")
            {
                let aligned = blocks.len() & !511;
                unsafe { sha256_compress_avx2_8x(&mut self.state, &blocks[..aligned]) };
                if aligned < blocks.len() {
                    sha256_compress_scalar(&mut self.state, &blocks[aligned..]);
                }
                return;
            }
        }
        #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
        {
            if std::arch::is_aarch64_feature_detected!("sha2") {
                unsafe { sha256_compress_aarch64_sha2(&mut self.state, blocks) };
                return;
            }
        }
        sha256_compress_scalar(&mut self.state, blocks);
    }

    pub(crate) fn update(&mut self, mut data: &[u8]) {
        if data.is_empty() {
            return;
        }
        self.total_len = self.total_len.saturating_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                sha256_compress_scalar(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
        let aligned = data.len() & !63;
        if aligned > 0 {
            self.compress(&data[..aligned]);
        }
        let rem = &data[aligned..];
        if !rem.is_empty() {
            self.buf[..rem.len()].copy_from_slice(rem);
            self.buf_len = rem.len();
        }
    }

    pub(crate) fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            sha256_compress_scalar(&mut self.state, &block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        sha256_compress_scalar(&mut self.state, &block);
        let mut out = [0u8; 32];
        for (i, &w) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&w.to_be_bytes());
        }
        out
    }

    pub(crate) fn export_midstate(&self) -> String {
        let mut state_bytes = [0u8; 32];
        for (i, &w) in self.state.iter().enumerate() {
            state_bytes[i * 4..i * 4 + 4].copy_from_slice(&w.to_be_bytes());
        }
        format!(
            "{}:{}:{}",
            hex_encode(&state_bytes),
            self.total_len,
            hex_encode(&self.buf[..self.buf_len])
        )
    }

    pub(crate) fn from_midstate(spec: &str) -> Option<Self> {
        let mut parts = spec.split(':');
        let state_hex = parts.next()?;
        let len_str = parts.next()?;
        let tail_hex = parts.next()?;
        if parts.next().is_some() || state_hex.len() != 64 || tail_hex.len() > 126 {
            return None;
        }
        let total_len = len_str.parse::<u64>().ok()?;
        let state_bytes = hex_decode(state_hex)?;
        let tail_bytes = hex_decode(tail_hex)?;
        if state_bytes.len() != 32 || tail_bytes.len() != (total_len % 64) as usize {
            return None;
        }
        let mut state = [0u32; 8];
        for i in 0..8 {
            let j = i * 4;
            state[i] = u32::from_be_bytes([
                state_bytes[j],
                state_bytes[j + 1],
                state_bytes[j + 2],
                state_bytes[j + 3],
            ]);
        }
        let mut buf = [0u8; 64];
        buf[..tail_bytes.len()].copy_from_slice(&tail_bytes);
        Some(Self {
            state,
            buf,
            buf_len: tail_bytes.len(),
            total_len,
        })
    }
}

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

pub(crate) fn hex_decode(s: &str) -> Option<Vec<u8>> {
    let bytes = s.as_bytes();
    if bytes.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut i = 0;
    while i < bytes.len() {
        let hi = hex_nibble(bytes[i])?;
        let lo = hex_nibble(bytes[i + 1])?;
        out.push((hi << 4) | lo);
        i += 2;
    }
    Some(out)
}

pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

pub(crate) fn is_valid_prefix_chunk_size(chunk_size: u64) -> bool {
    chunk_size >= MIN_PREFIX_CHUNK_SIZE
        && chunk_size <= MAX_PREFIX_CHUNK_SIZE
        && chunk_size % 64 == 0
}

pub(crate) fn compute_chunk_root(
    chunk_size: u64,
    prefix_size: u64,
    full_chunks: &[[u8; 32]],
    tail_digest: Option<&[u8; 32]>,
) -> [u8; 32] {
    let mut h = Sha256::new();
    for digest in full_chunks {
        h.update(digest);
    }
    if let Some(tail) = tail_digest {
        h.update(tail);
    }
    h.update(&chunk_size.to_le_bytes());
    h.update(&prefix_size.to_le_bytes());
    h.finalize()
}

pub(crate) struct ChunkHashAccumulator {
    pub(crate) chunk_size: u64,
    pub(crate) current: Sha256,
    pub(crate) full_chunks: Vec<[u8; 32]>,
}

impl ChunkHashAccumulator {
    pub(crate) fn new(chunk_size: u64, initial_tail: Sha256) -> Self {
        Self {
            chunk_size,
            current: initial_tail,
            full_chunks: Vec::new(),
        }
    }

    pub(crate) fn update(&mut self, mut data: &[u8]) {
        while !data.is_empty() {
            let need = (self.chunk_size - self.current.total_len) as usize;
            let take = need.min(data.len());
            self.current.update(&data[..take]);
            data = &data[take..];
            if self.current.total_len == self.chunk_size {
                let done = std::mem::replace(&mut self.current, Sha256::new());
                self.full_chunks.push(done.finalize());
            }
        }
    }
}

pub(crate) fn encode_chunk_hashes_hex(chunks: &[[u8; 32]]) -> String {
    let mut raw = Vec::with_capacity(chunks.len() * 32);
    for c in chunks {
        raw.extend_from_slice(c);
    }
    hex_encode(&raw)
}

