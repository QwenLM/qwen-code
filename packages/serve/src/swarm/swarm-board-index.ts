/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SwarmBoardMessageType } from './types.js';

export interface SwarmIndexedPost {
  seq: number;
  ts: number;
  agent: string;
  text: string;
  refs: readonly number[];
  kind?: 'brief' | 'post' | 'system';
  messageType?: SwarmBoardMessageType;
  scope?: string;
  basis?: string;
  resolvedBySeq?: number;
}

export interface SwarmBoardSearchOptions {
  topK?: number;
  messageTypes?: readonly SwarmBoardMessageType[];
}

export interface SwarmBoardSearchResult {
  post: SwarmIndexedPost;
  score: number;
  bm25: number;
  citationWeight: number;
  referencedBy: number[];
}

export const SWARM_INDEX_BM25_K1 = 1.5;
export const SWARM_INDEX_BM25_B = 0.75;
export const SWARM_INDEX_CITATION_ALPHA = 0.3;
export const SWARM_INDEX_DECAY_INTERVAL = 5;
export const SWARM_INDEX_DECAY_FACTOR = 0.98;
export const SWARM_INDEX_DEFAULT_TOP_K = 8;
export const SWARM_INDEX_MAX_REFERENCED_BY = 8;

const ASCII_TOKEN_REGEX = /[a-z0-9]+/g;
const CJK_RUN_REGEX = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;

export function tokenizeBoardText(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];

  for (const match of lower.matchAll(ASCII_TOKEN_REGEX)) {
    tokens.push(match[0]);
  }

  for (const match of lower.matchAll(CJK_RUN_REGEX)) {
    const run = match[0];
    for (let i = 0; i < run.length; i += 1) {
      tokens.push(run[i]!);
      if (i + 1 < run.length) {
        tokens.push(run.slice(i, i + 2));
      }
    }
  }

  return tokens;
}

interface IndexedDoc {
  readonly post: SwarmIndexedPost;
  readonly length: number;
}

/**
 * In-memory incremental BM25 + decaying peer-citation index for Swarm boards.
 *
 * Enforces a strict `BM25(q, m) > 0` lexical relevance gate so heavily cited
 * but topically unrelated posts can never rank for a query.
 */
export class SwarmBoardIndex {
  private readonly docs = new Map<number, IndexedDoc>();
  private readonly postings = new Map<string, Map<number, number>>();
  private readonly citationWeights = new Map<number, number>();
  private readonly referencedByMap = new Map<number, number[]>();
  private totalDocLength = 0;
  private indexedCount = 0;

  static fromPosts(posts: readonly SwarmIndexedPost[]): SwarmBoardIndex {
    const index = new SwarmBoardIndex();
    index.addPosts(posts);
    return index;
  }

  get size(): number {
    return this.docs.size;
  }

  has(seq: number): boolean {
    return this.docs.has(seq);
  }

  addPosts(posts: readonly SwarmIndexedPost[]): void {
    const sorted = [...posts].sort((a, b) => a.seq - b.seq);
    for (const post of sorted) {
      this.addPost(post);
    }
  }

  addPost(post: SwarmIndexedPost): void {
    if (!Number.isSafeInteger(post.seq) || post.seq <= 0) return;
    if (this.docs.has(post.seq)) return;

    const searchable = [post.text, post.scope, post.basis]
      .filter(
        (part): part is string => typeof part === 'string' && part.length > 0,
      )
      .join(' ');
    const tokens = tokenizeBoardText(searchable);
    const termFreqs = new Map<string, number>();
    for (const token of tokens) {
      termFreqs.set(token, (termFreqs.get(token) ?? 0) + 1);
    }

    this.docs.set(post.seq, { post, length: tokens.length });
    this.totalDocLength += tokens.length;
    this.citationWeights.set(post.seq, 0);
    this.indexedCount += 1;

    for (const [term, tf] of termFreqs) {
      let posting = this.postings.get(term);
      if (!posting) {
        posting = new Map<number, number>();
        this.postings.set(term, posting);
      }
      posting.set(post.seq, tf);
    }

    if (Array.isArray(post.refs) && post.refs.length > 0) {
      const uniqueRefs = new Set<number>();
      for (const refSeq of post.refs) {
        if (
          Number.isSafeInteger(refSeq) &&
          refSeq > 0 &&
          refSeq < post.seq &&
          this.docs.has(refSeq)
        ) {
          uniqueRefs.add(refSeq);
        }
      }
      for (const refSeq of uniqueRefs) {
        const currentWeight = this.citationWeights.get(refSeq) ?? 0;
        const nextWeight =
          currentWeight + SWARM_INDEX_CITATION_ALPHA * (1 - currentWeight);
        this.citationWeights.set(refSeq, nextWeight);

        let citing = this.referencedByMap.get(refSeq);
        if (!citing) {
          citing = [];
          this.referencedByMap.set(refSeq, citing);
        }
        citing.push(post.seq);
      }
    }

    if (this.indexedCount % SWARM_INDEX_DECAY_INTERVAL === 0) {
      for (const [seq, weight] of this.citationWeights) {
        if (weight > 0) {
          this.citationWeights.set(seq, weight * SWARM_INDEX_DECAY_FACTOR);
        }
      }
    }
  }

  getCitationWeight(seq: number): number {
    return this.citationWeights.get(seq) ?? 0;
  }

  getReferencedBy(
    seq: number,
    limit = SWARM_INDEX_MAX_REFERENCED_BY,
  ): number[] {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const citing = this.referencedByMap.get(seq);
    if (!citing || citing.length === 0) return [];
    const cap = Math.floor(limit);
    return citing.length <= cap ? [...citing] : citing.slice(-cap);
  }

  search(
    query: string,
    options: SwarmBoardSearchOptions = {},
  ): SwarmBoardSearchResult[] {
    const requestedTopK = options.topK ?? SWARM_INDEX_DEFAULT_TOP_K;
    if (!Number.isFinite(requestedTopK) || requestedTopK <= 0) return [];
    const topK = Math.min(50, Math.floor(requestedTopK));

    const queryTerms = [...new Set(tokenizeBoardText(query))];
    const docCount = this.docs.size;
    if (
      queryTerms.length === 0 ||
      docCount === 0 ||
      this.totalDocLength === 0
    ) {
      return [];
    }

    const allowedTypes =
      options.messageTypes && options.messageTypes.length > 0
        ? new Set<SwarmBoardMessageType>(options.messageTypes)
        : null;

    const avgdl = this.totalDocLength / docCount;
    const candidateBm25 = new Map<number, number>();

    for (const term of queryTerms) {
      const posting = this.postings.get(term);
      if (!posting || posting.size === 0) continue;
      const df = posting.size;
      const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
      for (const [seq, tf] of posting) {
        const doc = this.docs.get(seq);
        if (!doc) continue;
        if (allowedTypes) {
          const docType: SwarmBoardMessageType = doc.post.messageType ?? 'post';
          if (!allowedTypes.has(docType)) continue;
        }
        const denom =
          tf +
          SWARM_INDEX_BM25_K1 *
            (1 -
              SWARM_INDEX_BM25_B +
              SWARM_INDEX_BM25_B * (doc.length / avgdl));
        const termScore = idf * ((tf * (SWARM_INDEX_BM25_K1 + 1)) / denom);
        candidateBm25.set(seq, (candidateBm25.get(seq) ?? 0) + termScore);
      }
    }

    let maxBm25 = 0;
    for (const score of candidateBm25.values()) {
      if (score > maxBm25) maxBm25 = score;
    }
    if (maxBm25 <= 0) return [];

    const results: SwarmBoardSearchResult[] = [];
    for (const [seq, bm25] of candidateBm25) {
      if (bm25 <= 0) continue;
      const doc = this.docs.get(seq);
      if (!doc) continue;
      const citationWeight = this.citationWeights.get(seq) ?? 0;
      const score = citationWeight + bm25 / maxBm25;
      results.push({
        post: doc.post,
        score,
        bm25,
        citationWeight,
        referencedBy: this.getReferencedBy(seq, SWARM_INDEX_MAX_REFERENCED_BY),
      });
    }

    results.sort(
      (a, b) => b.score - a.score || b.bm25 - a.bm25 || b.post.seq - a.post.seq,
    );

    return results.slice(0, topK);
  }
}
