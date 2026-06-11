import fs from 'fs';
import path from 'path';
import { Mistral } from '@mistralai/mistralai';
import { config } from './config';
import { ManifestEntry, RecordingSession } from './session';

interface QueueItem {
  entry: ManifestEntry;
  session: RecordingSession;
  contextBias: string[];
}

export class TranscriptionQueue {
  private mistral: Mistral;
  private queue: QueueItem[];
  private running: number;
  private drainResolvers: Array<() => void>;

  constructor() {
    this.mistral = new Mistral({ apiKey: config.mistralApiKey });
    this.queue = [];
    this.running = 0;
    this.drainResolvers = [];
  }

  enqueue(entry: ManifestEntry, session: RecordingSession, contextBias: string[]): void {
    this.queue.push({ entry, session, contextBias });
    this.tick();
  }

  // Resolves when queue is empty and all in-flight requests have settled
  drain(): Promise<void> {
    if (this.queue.length === 0 && this.running === 0) return Promise.resolve();
    return new Promise((resolve) => this.drainResolvers.push(resolve));
  }

  get pendingCount(): number {
    return this.queue.length + this.running;
  }

  private tick(): void {
    while (this.running < config.transcriptionConcurrency && this.queue.length > 0) {
      const item = this.queue.shift()!;
      this.running++;
      this.process(item).finally(() => {
        this.running--;
        if (this.queue.length === 0 && this.running === 0) {
          for (const resolve of this.drainResolvers) resolve();
          this.drainResolvers = [];
        }
        this.tick();
      });
    }
  }

  private async process({ entry, session, contextBias }: QueueItem): Promise<void> {
    try {
      const result = await withRetry(() =>
        this.mistral.audio.transcriptions.complete({
          model: 'voxtral-mini-latest',
          file: {
            fileName: path.basename(entry.file),
            content: fs.readFileSync(entry.file), // Buffer extends Uint8Array — accepted by SDK
          },
          language: 'en',
          ...(contextBias.length > 0 && { contextBias }),
        }),
      );

      session.updateEntry(entry.file, { status: 'transcribed', transcription: result.text });

      const preview = result.text.length > 60 ? result.text.slice(0, 60) + '…' : result.text;
      console.log(`[transcribe] ✓ ${entry.displayName}: "${preview}"`);
    } catch (err) {
      console.error(`[transcribe] ✗ ${path.basename(entry.file)}:`, err);
      session.updateEntry(entry.file, { status: 'failed' });
    }
  }
}

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastErr = err;
      const status = (err as { statusCode?: number; status?: number })?.statusCode
        ?? (err as { status?: number })?.status
        ?? 0;
      if (attempt < maxAttempts - 1 && (status === 429 || status >= 500)) {
        const delayMs = 2 ** attempt * 1000 + Math.random() * 500;
        console.warn(`[transcribe] attempt ${attempt + 1} failed (HTTP ${status}), retrying in ${Math.round(delayMs)}ms`);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}
