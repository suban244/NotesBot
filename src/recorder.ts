import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream';
import { EndBehaviorType, VoiceConnection } from '@discordjs/voice';
import { Guild } from 'discord.js';
import { config } from './config';
import { ManifestEntry, RecordingSession } from './session';
import { OggOpusWriter } from './ogg-writer';

interface ActiveStream {
  filePath: string;
  startedAt: number;
  maxTimer: NodeJS.Timeout;
  opusStream: ReturnType<VoiceConnection['receiver']['subscribe']>;
}

export function startRecording(
  connection: VoiceConnection,
  session: RecordingSession,
  guild: Guild,
  onUtteranceReady: (entry: ManifestEntry) => void,
): () => Promise<void> {
  const receiver = connection.receiver;
  const active = new Map<string, ActiveStream>();

  // Counts open stream pipelines so stop() can wait for them all to flush before
  // the caller drains the transcription queue — prevents last-second utterances being lost.
  let openPipelines = 0;
  const pipelineDoneCallbacks: Array<() => void> = [];

  function pipelineClosed(): void {
    openPipelines--;
    if (openPipelines === 0) {
      for (const cb of pipelineDoneCallbacks) cb();
      pipelineDoneCallbacks.length = 0;
    }
  }

  function subscribe(userId: string): void {
    if (active.has(userId)) return;

    // Disk guard: bail out if free space is below threshold
    try {
      const stat = fs.statfsSync(session.dir);
      const freeMb = (stat.bavail * stat.bsize) / (1024 * 1024);
      if (freeMb < config.diskGuardMb) {
        console.warn(`[recorder] disk guard: ${freeMb.toFixed(0)} MB free — skipping ${userId}`);
        return;
      }
    } catch { /* statfs unavailable — skip guard */ }

    const startedAt = Date.now();
    const filePath = path.join(session.dir, `${startedAt}-${userId}.ogg`);

    const opusStream = receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: config.silenceDurationMs },
    });

    const maxTimer = setTimeout(() => opusStream.destroy(), config.maxUtteranceDurationMs);

    active.set(userId, { filePath, startedAt, maxTimer, opusStream });
    openPipelines++;

    pipeline(opusStream, new OggOpusWriter(config.audioLeadingSilenceMs), fs.createWriteStream(filePath), (err) => {
      clearTimeout(maxTimer);
      active.delete(userId);

      if (err) {
        const code = (err as NodeJS.ErrnoException).code ?? '';
        if (code !== 'ERR_STREAM_DESTROYED' && code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          console.error(`[recorder] pipeline error for ${userId}:`, err);
        }
      }

      const durationMs = Date.now() - startedAt;

      if (durationMs < config.minUtteranceDurationMs) {
        fs.unlink(filePath, () => {});
        pipelineClosed();
        return;
      }

      const displayName = guild.members.cache.get(userId)?.displayName ?? userId;

      const entry: ManifestEntry = {
        file: filePath,
        userId,
        displayName,
        startedAt,
        durationMs,
        status: 'pending',
      };

      session.addEntry(entry);
      onUtteranceReady(entry);
      pipelineClosed();
    });
  }

  receiver.speaking.on('start', subscribe);

  return function stop(): Promise<void> {
    receiver.speaking.removeListener('start', subscribe);
    for (const { maxTimer, opusStream } of active.values()) {
      clearTimeout(maxTimer);
      opusStream.destroy();
    }
    // Resolve once every in-flight pipeline has flushed its file and called onUtteranceReady
    if (openPipelines === 0) return Promise.resolve();
    return new Promise((resolve) => pipelineDoneCallbacks.push(resolve));
  };
}
