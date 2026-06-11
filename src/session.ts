import fs from 'fs';
import path from 'path';
import { config } from './config';

export interface ManifestEntry {
  file: string;
  userId: string;
  displayName: string;
  startedAt: number;
  durationMs: number;
  status: 'pending' | 'transcribed' | 'failed';
  transcription?: string;
}

interface Manifest {
  sessionId: string;
  startedAt: number;
  entries: ManifestEntry[];
}

export class RecordingSession {
  readonly sessionId: string;
  readonly dir: string;
  private manifest: Manifest;
  private manifestPath: string;

  private constructor(sessionId: string, dir: string, manifest: Manifest) {
    this.sessionId = sessionId;
    this.dir = dir;
    this.manifest = manifest;
    this.manifestPath = path.join(dir, 'manifest.json');
  }

  static create(): RecordingSession {
    const sessionId = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.resolve(config.recordingsDir, sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const manifest: Manifest = { sessionId, startedAt: Date.now(), entries: [] };
    const session = new RecordingSession(sessionId, dir, manifest);
    session.flush();
    return session;
  }

  get startedAt(): number {
    return this.manifest.startedAt;
  }

  addEntry(entry: ManifestEntry): void {
    this.manifest.entries.push(entry);
    this.flush();
  }

  updateEntry(file: string, patch: Partial<ManifestEntry>): void {
    const idx = this.manifest.entries.findIndex((e) => e.file === file);
    if (idx !== -1) {
      this.manifest.entries[idx] = { ...this.manifest.entries[idx]!, ...patch };
      this.flush();
    }
  }

  getEntries(): ManifestEntry[] {
    return [...this.manifest.entries];
  }

  // Atomic write: tmp → rename so a crash never produces a corrupt manifest
  private flush(): void {
    const tmp = this.manifestPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.manifest, null, 2), 'utf8');
    fs.renameSync(tmp, this.manifestPath);
  }
}
