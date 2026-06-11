import fs from 'fs';
import path from 'path';
import { AttachmentBuilder, ChatInputCommandInteraction } from 'discord.js';
import { ManifestEntry } from './session';
import { config } from './config';

export function formatTranscript(entries: ManifestEntry[], sessionStartedAt: number): string {
  const lines = entries
    .filter((e) => e.status === 'transcribed' && e.transcription)
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((e) => {
      const offsetSec = Math.floor((e.startedAt - sessionStartedAt) / 1000);
      const mm = String(Math.floor(offsetSec / 60)).padStart(2, '0');
      const ss = String(offsetSec % 60).padStart(2, '0');
      return `[${mm}:${ss}] ${e.displayName}: ${e.transcription}`;
    });

  return lines.length > 0 ? lines.join('\n') : '(no utterances were transcribed)';
}

export async function deliverTranscript(
  interaction: ChatInputCommandInteraction,
  statsLine: string,
  transcript: string,
  sessionId: string,
  sessionDurationMs: number,
): Promise<void> {
  const isLongSession = sessionDurationMs > 10 * 60 * 1000; // >10 min always gets a file
  const inlineBody = `${statsLine}\n\`\`\`\n${transcript}\n\`\`\``;

  if (isLongSession || inlineBody.length > 1900) {
    const file = new AttachmentBuilder(Buffer.from(transcript, 'utf8'), {
      name: `transcript-${sessionId}.txt`,
    });
    await interaction.editReply({ content: statsLine, files: [file] });
  } else {
    await interaction.editReply(inlineBody);
  }
}

// Delete .ogg files for successfully transcribed utterances.
// Keeps failed files so they can be retried or inspected manually.
export function cleanupOggFiles(entries: ManifestEntry[]): void {
  for (const entry of entries) {
    if (entry.status !== 'transcribed') continue;
    fs.unlink(entry.file, (err) => {
      if (err && (err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[cleanup] could not delete ${path.basename(entry.file)}:`, err.message);
      }
    });
  }
}

// Remove session folders whose last-modified time is older than maxAgeDays.
// Runs opportunistically at the end of each /stop — no separate cron needed.
export function sweepOldSessions(maxAgeDays = 7): void {
  const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  const baseDir = path.resolve(config.recordingsDir);

  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return; // recordings dir not created yet
  }

  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const sessionDir = path.join(baseDir, dirent.name);
    try {
      if (fs.statSync(sessionDir).mtimeMs < cutoffMs) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
        console.log(`[cleanup] swept old session: ${dirent.name}`);
      }
    } catch { /* skip — in use or already gone */ }
  }
}
