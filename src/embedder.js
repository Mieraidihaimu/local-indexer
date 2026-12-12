import { createHash } from 'node:crypto';

const BGE_MODEL_ID = 'Xenova/bge-small-en-v1.5';
const BGE_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

function normalizeL2(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vec;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] / norm;
  }
  return out;
}

/**
 * Lightweight deterministic feature-hash embedder used as an offline/test fallback
 * so tests and air-gapped environments never block on model downloads.
 */
export class HashEmbedder {
  constructor(dim = 256) {
    this.id = `hash-${dim}`;
    this.dim = dim;
  }

  async embedPassages(texts) {
    return texts.map((text) => this.#embedOne(text));
  }

  async embedQuery(text) {
    return this.#embedOne(text);
  }

  #embedOne(text) {
    const vec = new Float32Array(this.dim);
    const clean = (text || '').toLowerCase();
    const tokens = clean.match(/[a-z0-9_]+/g) || [];
    for (const tok of tokens) {
      const h1 = createHash('sha256').update(tok).digest();
      const idx = h1.readUInt16LE(0) % this.dim;
      const sign = (h1[2] & 1) === 0 ? 1 : -1;
      vec[idx] += sign;

      if (tok.length >= 4) {
        for (let i = 0; i <= tok.length - 3; i++) {
          const tri = tok.slice(i, i + 3);
          const h2 = createHash('sha256').update(tri).digest();
          const tIdx = h2.readUInt16LE(0) % this.dim;
          const tSign = (h2[2] & 1) === 0 ? 0.4 : -0.4;
          vec[tIdx] += tSign;
        }
      }
    }
    return normalizeL2(vec);
  }
}

/**
 * Local ONNX dense embedder via @huggingface/transformers (Xenova/bge-small-en-v1.5).
 * Lazy-loads the pipeline on first embed call so MCP startup stays instantaneous.
 */
export class TransformersEmbedder {
  constructor(modelId = BGE_MODEL_ID) {
    this.modelId = modelId;
    this.id = modelId;
    this.dim = 384;
    this.#extractorPromise = null;
  }

  #extractorPromise;

  async #getExtractor() {
    if (!this.#extractorPromise) {
      this.#extractorPromise = (async () => {
        const { pipeline, env } = await import('@huggingface/transformers');
        if (process.env.LOCAL_INDEXER_OFFLINE === '1') {
          env.allowRemoteModels = false;
        }
        return pipeline('feature-extraction', this.modelId, {
          dtype: 'q8',
          progress_callback: () => {}
        });
      })();
    }
    return this.#extractorPromise;
  }

  async embedPassages(texts, batchSize = 16) {
    if (!texts.length) return [];
    const extractor = await this.#getExtractor();
    const results = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const slice = texts.slice(i, i + batchSize).map((t) => (t || '').slice(0, 2000));
      const output = await extractor(slice, { pooling: 'mean', normalize: true });
      const dims = output.dims;
      const dim = dims[dims.length - 1];
      this.dim = dim;
      for (let row = 0; row < slice.length; row++) {
        const start = row * dim;
        results.push(new Float32Array(output.data.slice(start, start + dim)));
      }
    }
    return results;
  }

  async embedQuery(text) {
    const queryText = this.modelId.includes('bge-')
      ? `${BGE_QUERY_PREFIX}${text}`
      : text;
    const [vec] = await this.embedPassages([queryText], 1);
    return vec;
  }
}

export function createEmbedder(name = 'bge-small') {
  if (!name || name === 'bge-small' || name === BGE_MODEL_ID) {
    return new TransformersEmbedder(BGE_MODEL_ID);
  }
  if (name === 'hash' || name.startsWith('hash-')) {
    const dim = Number(name.split('-')[1]) || 256;
    return new HashEmbedder(dim);
  }
  return new TransformersEmbedder(name);
}

export function dotProduct(a, b) {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

export function float32ToBuffer(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function bufferToFloat32(buf) {
  if (!buf) return null;
  const view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const aligned = new Uint8Array(view.byteLength);
  aligned.set(view);
  return new Float32Array(aligned.buffer);
}
