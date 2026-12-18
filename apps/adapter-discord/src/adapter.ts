import { ActionRowBuilder, ActivityType, ButtonBuilder, ButtonStyle, ChannelType, Client, Events, GatewayIntentBits, MessageFlags, Partials, type SendableChannels } from "discord.js";
import { FRIENDLY_ERROR, confirmationData, deliverReply, parseConfirmationData, splitMessage, type AdapterContext, type ConfirmationRequest, type OutboundReply, type RunningAdapter } from "@zorma/channel-sdk";

const MAX_LENGTH = 1900;

/**
 * Text einer Bestätigung in Nachrichten, die Discord annimmt. Nie gekürzt: Was die Person freigibt, muss sie vollständig
 * sehen. Der Server hält Bestätigungen unter dem Limit; ist eine doch länger, steht der Anfang in eigenen Nachrichten
 * davor und die Buttons hängen an der letzten.
 */
export const confirmationParts = (text: string): string[] => splitMessage(text, MAX_LENGTH);

/** Nachricht mit den Buttons „Bestätigen“ und „Abbrechen“ (ggf. „Immer erlauben“). */
export async function sendConfirmation(channel: Pick<SendableChannels, "send">, c: ConfirmationRequest): Promise<void> {
  const parts = confirmationParts(c.text);
  // Bestätigungen zeigen Tool-Argumente; Discord soll darin enthaltene Links nicht selbst abrufen
  for (const part of parts.slice(0, -1)) await channel.send({ content: part, flags: MessageFlags.SuppressEmbeds });
  await channel.send({
    content: parts.at(-1) ?? "",
    flags: MessageFlags.SuppressEmbeds,
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(confirmationData(c.id, "approve")).setLabel(c.approveLabel).setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(confirmationData(c.id, "deny")).setLabel(c.denyLabel).setStyle(ButtonStyle.Secondary),
        ...(c.alwaysLabel ? [new ButtonBuilder().setCustomId(confirmationData(c.id, "always")).setLabel(c.alwaysLabel).setStyle(ButtonStyle.Primary)] : []),
      ),
    ],
  });
}

const sendConfirmations = async (channel: SendableChannels, reply: OutboundReply) => {
  for (const c of reply.confirmations ?? []) await sendConfirmation(channel, c);
};

/** Nachricht für Discord; nach Webinhalten ohne Link-Vorschau (Discord ruft Links dafür selbst ab). */
const outgoing = (reply: OutboundReply, content: string) => (reply.noLinkPreviews ? { content, flags: MessageFlags.SuppressEmbeds as const } : { content });

export type DiscordConfig = { botToken: string };

/** Startet den Discord-Bot (ausgehende Gateway-Verbindung). Wirft bei ungültigem Token oder fehlendem Intent. */
export async function startDiscord(config: DiscordConfig, ctx: AdapterContext): Promise<RunningAdapter> {
  if (!config.botToken) throw new Error("Bot-Token fehlt");
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      // Privilegierter Intent – im Discord Developer Portal aktivieren
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel], // nötig für Direktnachrichten
  });

  client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot || !client.user) return;
    const isDirect = message.channel.type === ChannelType.DM;
    const mentioned = message.mentions.users.has(client.user.id);
    const replyToBot = message.mentions.repliedUser?.id === client.user.id;
    // In Servern nur reagieren, wenn der Bot gemeint ist: @Erwähnung oder Antwort auf seine Nachricht
    if (!isDirect && !mentioned && !replyToBot) return;
    if (!message.channel.isSendable()) return;
    const channel = message.channel;

    const text = message.content.replace(new RegExp(`<@!?${client.user.id}>`, "g"), "").trim();
    const typing = () => channel.sendTyping();
    await typing().catch(() => {});
    const keepTyping = setInterval(() => typing().catch(() => {}), 8000);
    const channelName = "name" in channel && channel.name ? `#${channel.name}` : undefined;
    try {
      const reply = await ctx.zorma.handleMessage({
        channel: "discord",
        channelUserId: message.author.id,
        channelUserName: message.member?.displayName ?? message.author.globalName ?? message.author.username,
        // Threads haben eigene IDs → eigene Unterhaltung und eigene Bindung möglich
        conversationId: message.channelId,
        conversationType: isDirect ? "direct" : "group",
        ...(channelName ? { conversationName: message.guild ? `${message.guild.name} › ${channelName}` : channelName } : {}),
        text,
      });
      clearInterval(keepTyping);
      await deliverReply(
        reply,
        {
          typing,
          // Im DM ganz normal schreiben; im Kanal die erste Nachricht als Antwort (ohne Ping), damit klar ist, wem sie gilt
          send: (part, i) =>
            !isDirect && i === 0 ? message.reply({ ...outgoing(reply, part), allowedMentions: { repliedUser: false } }) : channel.send(outgoing(reply, part)),
        },
        { maxLength: MAX_LENGTH, humanTyping: ctx.humanTyping() },
      );
      await sendConfirmations(channel, reply);
    } catch (err) {
      console.error("[discord]", err);
      await channel.send(FRIENDLY_ERROR).catch(() => {});
    } finally {
      clearInterval(keepTyping);
    }
  });

  // Klick auf „Bestätigen“/„Abbrechen“ unter einer Tool-Anfrage. Ob die Person das darf, entscheidet der Server.
  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isButton()) return;
    const parsed = parseConfirmationData(interaction.customId);
    if (!parsed) return;
    await interaction.deferUpdate().catch(() => {});
    const channel = interaction.channel;
    const typing = () => (channel?.isSendable() ? channel.sendTyping() : Promise.resolve());
    const keepTyping = setInterval(() => typing().catch(() => {}), 8000);
    try {
      const outcome = await ctx.zorma.decideConfirmation({
        channel: "discord",
        channelUserId: interaction.user.id,
        conversationId: interaction.channelId,
        confirmationId: parsed.id,
        decision: parsed.decision,
      });
      clearInterval(keepTyping);
      if (outcome.settled) await interaction.editReply({ components: [] }).catch(() => {});
      else await interaction.followUp({ content: outcome.notice, flags: MessageFlags.Ephemeral }).catch(() => {});
      if (outcome.reply && channel?.isSendable()) {
        const followUp = outcome.reply;
        await deliverReply(followUp, { typing, send: (part) => channel.send(outgoing(followUp, part)) }, { maxLength: MAX_LENGTH, humanTyping: ctx.humanTyping() });
        await sendConfirmations(channel, outcome.reply);
      }
    } catch (err) {
      console.error("[discord]", err);
      await interaction.followUp({ content: FRIENDLY_ERROR, flags: MessageFlags.Ephemeral }).catch(() => {});
    } finally {
      clearInterval(keepTyping);
    }
  });

  client.on(Events.Error, (err) => ctx.onError(err));
  client.on(Events.ShardDisconnect, (event) => {
    if (event.code === 4014) ctx.onError(new Error("Discord verweigert den „Message Content Intent“ – im Developer Portal unter Bot aktivieren"));
  });

  const ready = new Promise<void>((resolve) => client.once(Events.ClientReady, () => resolve()));
  try {
    await client.login(config.botToken);
    await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error("Discord hat nicht rechtzeitig geantwortet")), 30_000))]);
  } catch (err) {
    await client.destroy().catch(() => {});
    const msg = err instanceof Error ? err.message : String(err);
    if (/token/i.test(msg)) throw new Error("Discord lehnt den Bot-Token ab – bitte im Developer Portal prüfen");
    if (/disallowed intents/i.test(msg)) throw new Error("Im Discord Developer Portal unter Bot den „Message Content Intent“ aktivieren");
    throw err;
  }

  // Transparenz: Status zeigt, dass es ein KI-Assistent ist
  client.user!.setPresence({ activities: [{ name: "Custom Status", state: "KI-Assistent · schreib mir einfach", type: ActivityType.Custom }], status: "online" });

  return {
    account: client.user!.tag,
    detail: `Auf ${client.guilds.cache.size} Server(n)`,
    send: async ({ conversationId, reply }) => {
      const channel = await client.channels.fetch(conversationId);
      if (!channel?.isSendable()) throw new Error(`Discord-Kanal ${conversationId} ist für den Bot nicht erreichbar`);
      await deliverReply(reply, { typing: () => channel.sendTyping(), send: (part) => channel.send(outgoing(reply, part)) }, { maxLength: MAX_LENGTH, humanTyping: ctx.humanTyping() });
      await sendConfirmations(channel, reply);
    },
    stop: () => client.destroy(),
  };
}
