import { ChatInputCommandInteraction, GuildMember, SlashCommandBuilder } from 'discord.js';
import {
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
  VoiceConnection,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import { RecordingSession } from './session';
import { startRecording } from './recorder';
import { TranscriptionQueue } from './transcriber';
import { cleanupOggFiles, deliverTranscript, formatTranscript, sweepOldSessions } from './transcript';

export const commandBuilders = [
  new SlashCommandBuilder().setName('join').setDescription('Join your current voice channel'),
  new SlashCommandBuilder().setName('leave').setDescription('Leave the voice channel'),
  new SlashCommandBuilder().setName('record').setDescription('Start recording the voice channel'),
  new SlashCommandBuilder().setName('stop').setDescription('Stop recording and transcribe'),
  new SlashCommandBuilder().setName('status').setDescription('Show session length, utterance count, queue depth'),
];

let activeSession: RecordingSession | null = null;
let stopRecording: (() => Promise<void>) | null = null;
let activeContextBias: string[] = [];
const queue = new TranscriptionQueue();

function cleanupSession(): void {
  stopRecording?.();
  activeSession = null;
  stopRecording = null;
  activeContextBias = [];
}

function attachConnectionListeners(connection: VoiceConnection): void {
  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      // Attempt to reconnect within 5 s — covers brief network blips
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      connection.destroy();
    }
  });

  connection.on(VoiceConnectionStatus.Destroyed, () => {
    // Bot was kicked or connection permanently lost — clean up any active session
    if (activeSession) {
      console.warn('[connection] destroyed while recording — cleaning up session');
      cleanupSession();
    }
  });
}

export async function handleJoin(interaction: ChatInputCommandInteraction): Promise<void> {
  const member = interaction.member as GuildMember;
  const voiceChannel = member.voice.channel;

  if (!voiceChannel) {
    await interaction.reply({ content: 'You must be in a voice channel first.', ephemeral: true });
    return;
  }

  if (getVoiceConnection(interaction.guildId!)) {
    await interaction.reply({ content: 'Already in a voice channel — use /leave first.', ephemeral: true });
    return;
  }

  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId: voiceChannel.guild.id,
    adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: true,
  });

  attachConnectionListeners(connection);

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 10_000);
    await interaction.reply(`Joined **${voiceChannel.name}**.`);
  } catch {
    connection.destroy();
    await interaction.reply({ content: 'Failed to connect — timed out.', ephemeral: true });
  }
}

export async function handleLeave(interaction: ChatInputCommandInteraction): Promise<void> {
  if (activeSession) {
    await interaction.reply({ content: 'Stop the recording first with /stop.', ephemeral: true });
    return;
  }

  const connection = getVoiceConnection(interaction.guildId!);
  if (!connection) {
    await interaction.reply({ content: 'Not in a voice channel.', ephemeral: true });
    return;
  }
  connection.destroy();
  await interaction.reply('Left the voice channel.');
}

export async function handleRecord(interaction: ChatInputCommandInteraction): Promise<void> {
  if (activeSession) {
    await interaction.reply({ content: 'Already recording — use /stop to end the current session.', ephemeral: true });
    return;
  }

  const connection = getVoiceConnection(interaction.guildId!);
  if (!connection) {
    await interaction.reply({ content: "I'm not in a voice channel — use /join first.", ephemeral: true });
    return;
  }

  const guild = interaction.guild!;
  activeContextBias = guild.members.cache.map((m) => m.displayName).slice(0, 100);

  activeSession = RecordingSession.create();
  const sessionRef = activeSession;
  const biasRef = activeContextBias;

  stopRecording = startRecording(connection, sessionRef, guild, (entry) => {
    queue.enqueue(entry, sessionRef, biasRef);
  });

  await interaction.reply(
    '🔴 **Recording started.** By staying in this channel you consent to being recorded.\n' +
      `Session ID: \`${activeSession.sessionId}\``,
  );
}

export async function handleStop(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!activeSession || !stopRecording) {
    await interaction.reply({ content: 'No active recording session.', ephemeral: true });
    return;
  }

  await interaction.deferReply();

  // Capture refs and clear state before awaiting so a second /stop is rejected immediately
  const stopFn = stopRecording;
  const session = activeSession;
  activeSession = null;
  stopRecording = null;
  activeContextBias = [];

  // Wait for every in-flight stream pipeline to finish flushing its file and enqueue
  // its utterance — only then is pendingCount accurate and drain() safe to call
  await stopFn();

  const pending = queue.pendingCount;
  if (pending > 0) {
    await interaction.editReply(`⏳ Transcribing ${pending} utterance${pending !== 1 ? 's' : ''}…`);
  }

  await queue.drain();

  const entries = session.getEntries();
  const totalMs = entries.reduce((sum, e) => sum + e.durationMs, 0);
  const sessionDurationMs = Date.now() - session.startedAt;
  const sessionSec = Math.round(sessionDurationMs / 1000);
  const failed = entries.filter((e) => e.status === 'failed').length;

  const statsLine =
    `⏹ **${sessionSec}s** · ${entries.length} utterances · ${(totalMs / 1000).toFixed(1)}s speech` +
    (failed > 0 ? ` · ⚠ ${failed} failed` : '');

  const transcript = formatTranscript(entries, session.startedAt);
  await deliverTranscript(interaction, statsLine, transcript, session.sessionId, sessionDurationMs);

  cleanupOggFiles(entries);
  sweepOldSessions();
}

export async function handleStatus(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!activeSession) {
    await interaction.reply({ content: 'No active recording session.', ephemeral: true });
    return;
  }

  const entries = activeSession.getEntries();
  const sessionSec = Math.round((Date.now() - activeSession.startedAt) / 1000);

  await interaction.reply(
    `📊 **Session status**\n` +
      `Running: **${sessionSec}s** · Utterances: **${entries.length}** · ` +
      `Transcription queue: **${queue.pendingCount}**`,
  );
}
