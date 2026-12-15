// Embedder implementation with Transformers.js

import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { env, pipeline } from '@huggingface/transformers'
import { EmbeddingError } from '../errors/index.js'
import { withTimeout } from '../utils/timeout.js'

// Re-export error class for backwards compatibility
export { EmbeddingError } from '../errors/index.js'

// ============================================
// Type Definitions
// ============================================

/**
 * Embedder configuration
 */
export interface EmbedderConfig {
  /** HuggingFace model path */
  modelPath: string
  /** Batch size */
  batchSize: number
  /** Model cache directory */
  cacheDir: string
  /**
   * Device hint for Transformers.js runtime.
   * Examples: auto, cpu, cuda, dml, webgpu
   */
  device?: string
  /**
   * Timeout for model initialization/download in milliseconds.
   * Default: 600000 (10 minutes). Configure via EMBEDDER_INIT_TIMEOUT_MS env var.
   */
  initTimeoutMs?: number
}

const SUPPORTED_EMBEDDING_DEVICES = [
  'auto',
  'gpu',
  'cpu',
  'wasm',
  'webgpu',
  'cuda',
  'dml',
  'webnn',
  'webnn-npu',
  'webnn-gpu',
  'webnn-cpu',
] as const

type EmbeddingDevice = (typeof SUPPORTED_EMBEDDING_DEVICES)[number]
const SUPPORTED_EMBEDDING_DEVICE_SET = new Set<string>(SUPPORTED_EMBEDDING_DEVICES)

/** Default init timeout: 10 minutes (model download can be ~90MB) */
const DEFAULT_INIT_TIMEOUT_MS = 10 * 60 * 1000

/**
 * Get init timeout from config or environment variable
 */
function getInitTimeoutMs(configValue?: number): number {
  if (configValue !== undefined && configValue > 0) return configValue
  const envValue = process.env['EMBEDDER_INIT_TIMEOUT_MS']
  if (envValue) {
    const parsed = Number.parseInt(envValue, 10)
    if (!Number.isNaN(parsed) && parsed > 0) return parsed
  }
  return DEFAULT_INIT_TIMEOUT_MS
}

// ============================================
// Embedder Class
// ============================================

/**
 * Embedding generation class using Transformers.js
 *
 * Responsibilities:
 * - Generate embedding vectors (dimension depends on model)
 * - Transformers.js wrapper
 * - Batch processing (size 8)
 */
export class Embedder {
  // Using unknown to avoid TS2590 (union type too complex with @types/jsdom)
  private model: unknown = null
  private initPromise: Promise<void> | null = null
  private readonly config: EmbedderConfig

  constructor(config: EmbedderConfig) {
    this.config = config
  }

  /**
   * Get the model name/path
   */
  getModelName(): string {
    return this.config.modelPath
  }

  /**
   * Initialize Transformers.js model
   */
  async initialize(): Promise<void> {
    // Skip if already initialized
    if (this.model) {
      return
    }

    try {
      // Set cache directory BEFORE creating pipeline
      env.cacheDir = this.config.cacheDir
      const device = this.resolveDevice()

      console.error(`Embedder: Setting cache directory to "${this.config.cacheDir}"`)
      console.error(`Embedder: Using device preference "${device}"`)
      const timeoutMs = getInitTimeoutMs(this.config.initTimeoutMs)
      console.error(
        `Embedder: Loading model "${this.config.modelPath}" (timeout: ${Math.round(timeoutMs / 1000)}s)...`
      )
      // Use type assertion to avoid TS2590 (union type too complex with @types/jsdom)
      this.model = await withTimeout(
        pipeline('feature-extraction', this.config.modelPath, { device }),
        timeoutMs,
        'Embedder model initialization'
      )
      console.error('Embedder: Model loaded successfully')
    } catch (error) {
      // Some ONNX caches fail with "Protobuf parsing failed". Retry once with isolated cache path.
      if (this.isRecoverableCacheError(error)) {
        const recoveryCacheDir = this.getRecoveryCacheDir()
        console.error(
          `Embedder: Detected corrupted model cache. Retrying with isolated cache: "${recoveryCacheDir}"`
        )

        try {
          await mkdir(recoveryCacheDir, { recursive: true })
          env.cacheDir = recoveryCacheDir
          const device = this.resolveDevice()
          this.model = await withTimeout(
            pipeline('feature-extraction', this.config.modelPath, { device }),
            getInitTimeoutMs(this.config.initTimeoutMs),
            'Embedder model initialization (recovery)'
          )
          console.error('Embedder: Model loaded successfully via recovery cache')
          return
        } catch (recoveryError) {
          throw new EmbeddingError(
            `Failed to initialize Embedder after cache recovery attempt: ${(recoveryError as Error).message}`,
            recoveryError as Error
          )
        }
      }

      // "auto" asks ONNX Runtime for every provider at once. On Windows that list
      // mixes DirectML with others, which onnxruntime-node refuses ("DML EP can
      // only be used with CPU EPs"), so out of the box nothing could be ingested.
      // An explicit device choice still fails loudly; only "auto" falls back, and
      // not after our own init timeout, which would just double the user's wait.
      const timedOut = /timed out after/.test((error as Error).message)
      if (this.resolveDevice() === 'auto' && !timedOut) {
        console.error(
          `Embedder: Device "auto" failed (${(error as Error).message.split('\n')[0]}). Retrying on "cpu". Set RAG_EMBEDDING_DEVICE to choose a device explicitly.`
        )
        try {
          this.model = await withTimeout(
            pipeline('feature-extraction', this.config.modelPath, { device: 'cpu' }),
            getInitTimeoutMs(this.config.initTimeoutMs),
            'Embedder model initialization (cpu fallback)'
          )
          console.error('Embedder: Model loaded successfully on cpu')
          return
        } catch (cpuError) {
          throw new EmbeddingError(
            `Failed to initialize Embedder: ${(error as Error).message}; cpu fallback also failed: ${(cpuError as Error).message}`,
            cpuError as Error
          )
        }
      }

      throw new EmbeddingError(
        `Failed to initialize Embedder: ${(error as Error).message}`,
        error as Error
      )
    }
  }

  /**
   * Ensure model is initialized (lazy initialization)
   * This method is called automatically by embed() and embedBatch()
   */
  private async ensureInitialized(): Promise<void> {
    // Already initialized
    if (this.model) {
      return
    }

    // Initialization already in progress, wait for it
    if (this.initPromise) {
      await this.initPromise
      return
    }

    // Synchronous guard: assign promise in the same tick as the check
    // to prevent concurrent callers from both starting initialization
    console.error(
      'Embedder: First use detected. Initializing model (downloading ~90MB, may take 1-2 minutes)...'
    )

    const initWork = this.initialize().catch((error) => {
      // Clear initPromise on failure to allow retry
      this.initPromise = null

      // Enhance error message with detailed guidance
      throw new EmbeddingError(
        `Failed to initialize embedder on first use: ${(error as Error).message}\n\nPossible causes:\n  • Network connectivity issues during model download\n  • Insufficient disk space (need ~90MB)\n  • Corrupted model cache\n\nRecommended actions:\n  1. Check your internet connection and try again\n  2. Ensure sufficient disk space is available\n  3. If problem persists, delete cache: ${this.config.cacheDir}\n  4. Then retry your query\n`,
        error as Error
      )
    })
    // Assign synchronously before any await to prevent double-init race
    this.initPromise = initWork

    await this.initPromise
  }

  /**
   * Convert single text to embedding vector
   *
   * @param text - Text
   * @returns Embedding vector (dimension depends on model)
   */
  async embed(text: string): Promise<number[]> {
    // Lazy initialization: initialize on first use if not already initialized
    await this.ensureInitialized()

    try {
      // Fail-fast for empty string: cannot generate meaningful embedding
      if (text.length === 0) {
        throw new EmbeddingError('Cannot generate embedding for empty text')
      }

      // Use type assertion to avoid complex Transformers.js type definitions
      // This is due to external library type definition constraints, runtime behavior is guaranteed
      const options = { pooling: 'mean', normalize: true }
      const modelCall = this.model as (
        text: string,
        options: unknown
      ) => Promise<{ data: Float32Array }>
      const output = await modelCall(text, options)

      // Access raw data via .data property
      const embedding = Array.from(output.data)
      return embedding
    } catch (error) {
      if (error instanceof EmbeddingError) {
        throw error
      }
      throw new EmbeddingError(
        `Failed to generate embedding: ${(error as Error).message}`,
        error as Error
      )
    }
  }

  /**
   * Convert multiple texts to embedding vectors with batch processing
   *
   * @param texts - Array of texts
   * @param signal - Optional AbortSignal for cancellation support
   * @returns Array of embedding vectors (dimension depends on model)
   */
  async embedBatch(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    // Lazy initialization: initialize on first use if not already initialized
    await this.ensureInitialized()

    if (texts.length === 0) {
      return []
    }

    try {
      const embeddings: number[][] = []

      // Process in batches according to batch size
      for (let i = 0; i < texts.length; i += this.config.batchSize) {
        // Check for cancellation before each batch
        if (signal?.aborted) {
          throw new EmbeddingError('Embedding operation was cancelled')
        }

        const batch = texts.slice(i, i + this.config.batchSize)
        const batchEmbeddings = await Promise.all(batch.map((text) => this.embed(text)))
        embeddings.push(...batchEmbeddings)
      }

      return embeddings
    } catch (error) {
      if (error instanceof EmbeddingError) {
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      throw new EmbeddingError(
        `Failed to generate batch embeddings: ${message}`,
        error instanceof Error ? error : undefined
      )
    }
  }

  /**
   * Detect known cache-corruption signatures from ONNX/protobuf loaders.
   */
  private isRecoverableCacheError(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false
    }

    const message = error.message.toLowerCase()
    return (
      message.includes('protobuf parsing failed') ||
      (message.includes('protobuf') && message.includes('failed to parse'))
    )
  }

  /**
   * Build a model-specific fallback cache path to avoid reusing corrupted artifacts.
   */
  private getRecoveryCacheDir(): string {
    const safeModelName = this.config.modelPath.replace(/[^a-z0-9_./-]/gi, '_').replace(/\//g, '__')
    return path.join(this.config.cacheDir, '.recovery-cache', safeModelName)
  }

  /**
   * Resolve device preference for Transformers.js.
   * Priority: constructor config -> RAG_EMBEDDING_DEVICE env -> auto
   */
  private resolveDevice(): EmbeddingDevice {
    const rawDevice = this.config.device ?? process.env['RAG_EMBEDDING_DEVICE'] ?? 'auto'
    const normalized = rawDevice.trim().toLowerCase()

    if (normalized === 'directml') {
      return 'dml'
    }

    if (SUPPORTED_EMBEDDING_DEVICE_SET.has(normalized)) {
      return normalized as EmbeddingDevice
    }

    console.warn(
      `Embedder: Unsupported device "${rawDevice}". Falling back to "auto". Supported values: ${SUPPORTED_EMBEDDING_DEVICES.join(', ')}`
    )
    return 'auto'
  }
}
