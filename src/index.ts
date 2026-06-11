import { Client, GatewayIntentBits, Interaction, REST, Routes } from 'discord.js';
import { config } from './config';
import {
  commandBuilders,
  handleJoin,
  handleLeave,
  handleRecord,
  handleStatus,
  handleStop,
} from './commands';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMembers,  // privileged — must be enabled in the Discord dev portal
  ],
});

client.once('ready', async () => {
  console.log(`Logged in as ${client.user!.tag}`);

  try {
    const rest = new REST().setToken(config.discordToken);
    const body = commandBuilders.map((c) => c.toJSON());

    if (config.guildId) {
      await rest.put(Routes.applicationGuildCommands(client.user!.id, config.guildId), { body });
      console.log(`Registered ${body.length} guild commands (guild ${config.guildId})`);
    } else {
      await rest.put(Routes.applicationCommands(client.user!.id), { body });
      console.log(`Registered ${body.length} global commands (may take up to 1 hour to propagate)`);
    }
  } catch (err) {
    console.error('Failed to register commands:', err);
    process.exit(1);
  }
});

client.on('interactionCreate', async (interaction: Interaction) => {
  if (!interaction.isChatInputCommand()) return;

  try {
    switch (interaction.commandName) {
      case 'join':   await handleJoin(interaction);   break;
      case 'leave':  await handleLeave(interaction);  break;
      case 'record': await handleRecord(interaction); break;
      case 'stop':   await handleStop(interaction);   break;
      case 'status': await handleStatus(interaction); break;
    }
  } catch (err) {
    console.error('Command error:', err);
    const msg = { content: 'Something went wrong.', ephemeral: true };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(msg);
    } else {
      await interaction.reply(msg);
    }
  }
});

function shutdown() {
  console.log('Shutting down...');
  client.destroy();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

client.login(config.discordToken);
