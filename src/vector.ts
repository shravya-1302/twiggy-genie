/**
 * Tiny in-process vector index for semantic dish search.
 * Each dish name is turned into a TF-IDF weighted vector of word tokens plus
 * character trigrams (so typos still land close). Cosine similarity ranks
 * "similar" dishes when no dish matches the query words exactly.
 * No external service is needed; the whole index is built in memory at startup.
 */

export interface VectorDoc {
  id: string;
  text: string;
}

function normalizeText(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function features(text: string): Map<string, number> {
  const out = new Map<string, number>();
  const add = (key: string, weight: number) => out.set(key, (out.get(key) ?? 0) + weight);
  for (const word of normalizeText(text)) {
    if (word.length < 2) continue;
    add(`w:${word}`, 2);
    const padded = `^${word}$`;
    for (let i = 0; i < padded.length - 2; i++) add(`c:${padded.slice(i, i + 3)}`, 1);
  }
  return out;
}

export class VectorIndex {
  private readonly idf = new Map<string, number>();
  private readonly vectors = new Map<string, Map<string, number>>();
  private lastQuery = { text: '\u0000', vec: new Map<string, number>() };

  constructor(docs: VectorDoc[]) {
    const docFreq = new Map<string, number>();
    const raw: { id: string; tf: Map<string, number> }[] = [];
    for (const doc of docs) {
      const tf = features(doc.text);
      raw.push({ id: doc.id, tf });
      for (const key of tf.keys()) docFreq.set(key, (docFreq.get(key) ?? 0) + 1);
    }
    const n = Math.max(docs.length, 1);
    for (const [key, df] of docFreq) this.idf.set(key, Math.log(1 + n / df));
    for (const { id, tf } of raw) this.vectors.set(id, this.toVector(tf));
  }

  private toVector(tf: Map<string, number>): Map<string, number> {
    const vec = new Map<string, number>();
    let norm = 0;
    for (const [key, tfValue] of tf) {
      const idf = this.idf.get(key) ?? 0;
      if (!idf) continue;
      const value = tfValue * idf;
      if (!value) continue;
      vec.set(key, value);
      norm += value * value;
    }
    if (norm > 0) {
      const inv = 1 / Math.sqrt(norm);
      for (const [key, value] of vec) vec.set(key, value * inv);
    }
    return vec;
  }

  private queryVector(query: string): Map<string, number> {
    if (query !== this.lastQuery.text) {
      this.lastQuery = { text: query, vec: this.toVector(features(query)) };
    }
    return this.lastQuery.vec;
  }

  /** Cosine similarity between the query text and one indexed document (0 to 1). */
  score(query: string, id: string): number {
    const vec = this.vectors.get(id);
    if (!vec || vec.size === 0) return 0;
    const qvec = this.queryVector(query);
    let dot = 0;
    for (const [key, value] of qvec) {
      const other = vec.get(key);
      if (other) dot += value * other;
    }
    return dot;
  }

  /** All documents with similarity at or above minScore, best first. */
  search(query: string, minScore = 0): { id: string; score: number }[] {
    const qvec = this.queryVector(query);
    const out: { id: string; score: number }[] = [];
    for (const [id, vec] of this.vectors) {
      let dot = 0;
      for (const [key, value] of qvec) {
        const other = vec.get(key);
        if (other) dot += value * other;
      }
      if (dot >= minScore) out.push({ id, score: dot });
    }
    return out.sort((a, b) => b.score - a.score);
  }
}

/** Damerau-Levenshtein distance (optimal string alignment), small inputs only. */
export function editDistance(a: string, b: string): number {
  const al = a.length;
  const bl = b.length;
  if (al === 0) return bl;
  if (bl === 0) return al;
  const d: number[][] = Array.from({ length: al + 1 }, () => new Array<number>(bl + 1).fill(0));
  for (let i = 0; i <= al; i++) d[i][0] = i;
  for (let j = 0; j <= bl; j++) d[0][j] = j;
  for (let i = 1; i <= al; i++) {
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, d[i - 2][j - 2] + 1);
      }
      d[i][j] = best;
    }
  }
  return d[al][bl];
}

/** True when a query word equals a text word, allowing plural, small typos and prefixes. */
export function fuzzyWordMatch(query: string, word: string): boolean {
  if (!query || !word) return false;
  if (word === query) return true;
  if (word === `${query}s` || `${word}s` === query) return true;
  if (query.length >= 3 && word.startsWith(query)) return true;
  if (word.length >= 3 && query.startsWith(word)) return true;
  const max = query.length >= 8 ? 2 : query.length >= 4 ? 1 : 0;
  if (max > 0 && Math.abs(query.length - word.length) <= max && editDistance(query, word) <= max) return true;
  return false;
}

export function wordsOf(text: string): string[] {
  return normalizeText(text);
}
