import dotenv from 'dotenv';
dotenv.config();

function required(key: string): string {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required env var: ${key}`);
  return val;
}

export const config = {
  discordToken: required('DISCORD_TOKEN'),
  mistralApiKey: process.env.MISTRAL_API_KEY ?? '',
  guildId: process.env.GUILD_ID ?? '',
  recordingsDir: process.env.RECORDINGS_DIR ?? './recordings',
  maxUtteranceDurationMs: Number(process.env.MAX_UTTERANCE_MS ?? 600_000),
  minUtteranceDurationMs: Number(process.env.MIN_UTTERANCE_MS ?? 300),
  silenceDurationMs: Number(process.env.SILENCE_DURATION_MS ?? 2_500),
  audioLeadingSilenceMs: Number(process.env.AUDIO_LEADING_SILENCE_MS ?? 500),
  transcriptionConcurrency: Number(process.env.TRANSCRIPTION_CONCURRENCY ?? 2),
  diskGuardMb: Number(process.env.DISK_GUARD_MB ?? 500),
} as const;
