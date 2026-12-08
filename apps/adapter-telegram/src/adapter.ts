import { Bot, GrammyError } from "grammy";
import { FRIENDLY_ERROR, deliverReply, type AdapterContext, type RunningAdapter } from "@zorma/channel-sdk";
import { markdownToTelegramHtml } from "./format.ts";

export type TelegramConfig = { botToken: string };

/** Startet den Telegram-Bot (Long Polling, kein öffentlicher Endpunkt nötig). Wirft bei ungültigem Token. */
export async function startTelegram(config: TelegramConfig, ctx: AdapterContext): Promise<RunningAdapter> {
  if (!config.botToken) throw new Error("Bot-Token fehlt");
  const bot = new Bot(config.botToken);

  bot.on("message:text", async (tg) => {
    const isPrivate = tg.chat.type === "private";
    const username = tg.me.username;
    let text = tg.message.text;

    if (!isPrivate) {
      // In Gruppen nur reagieren, wenn der Bot gemeint ist: @Erwähnung, Antwort auf seine Nachricht oder Befehl
      const mentioned = text.includes(`@${username}`);
      const replyToBot = tg.message.reply_to_message?.from?.id === tg.me.id;
      if (!text.startsWith("/") && !mentioned && !replyToBot) return;
      text = text.replaceAll(`@${username}`, "").trim();
    }

    const typing = () => tg.replyWithChatAction("typing");
    await typing().catch(() => {});
    const keepTyping = setInterval(() => typing().catch(() => {}), 4500);
    try {
      const reply = await ctx.zorma.handleMessage({
        channel: "telegram",
        channelUserId: String(tg.from.id),
        channelUserName: [tg.from.first_name, tg.from.last_name].filter(Boolean).join(" "),
        conversationId: String(tg.chat.id),
        conversationType: isPrivate ? "direct" : "group",
        ...("title" in tg.chat && tg.chat.title ? { conversationName: tg.chat.title } : {}),
        text,
      });
      clearInterval(keepTyping);
      await deliverReply(
        reply,
        {
          typing,
          send: (part, i) =>
            tg
              .reply(markdownToTelegramHtml(part), {
                parse_mode: "HTML",
                // Wie ein Mensch: im Einzelchat kein Zitat, in Gruppen nur die erste Nachricht als Antwort markieren
                ...(!isPrivate && i === 0 ? { reply_parameters: { message_id: tg.message.message_id } } : {}),
              })
              .catch((err) => (err instanceof GrammyError ? tg.reply(part) : Promise.reject(err))),
        },
        { maxLength: 4000, humanTyping: ctx.humanTyping() },
      );
    } catch (err) {
      console.error("[telegram]", err);
      await tg.reply(FRIENDLY_ERROR).catch(() => {});
    } finally {
      clearInterval(keepTyping);
    }
  });

  bot.catch((err) => console.error("[telegram]", err.error));

  try {
    await bot.init(); // prüft den Token (getMe)
  } catch (err) {
    if (err instanceof GrammyError && err.error_code === 401) throw new Error("Telegram lehnt den Bot-Token ab – bitte bei @BotFather prüfen");
    throw err;
  }

  // Transparenz (EU-KI-Verordnung Art. 50): im Bot-Profil ist erkennbar, dass es ein KI-Assistent ist.
  await bot.api.setMyShortDescription("KI-Assistent mit Zugriff auf euer internes Wissen.").catch(() => {});
  await bot.api
    .setMyDescription("Ich bin ein KI-Assistent eures Unternehmens. Schreib mir einfach, was du wissen willst – wie einer Kollegin oder einem Kollegen.")
    .catch(() => {});
  await bot.api
    .setMyCommands([
      { command: "agents", description: "Wer ist alles da?" },
      { command: "agent", description: "Assistenten wechseln, z. B. /agent it-support" },
      { command: "help", description: "Hilfe" },
    ])
    .catch(() => {});

  // start() läuft, bis stop() aufgerufen wird; Fehler (z. B. zweite Instanz mit demselben Token) ans Gateway melden
  let stopping = false;
  bot.start({ drop_pending_updates: false }).catch((err) => {
    if (!stopping) ctx.onError(err instanceof GrammyError && err.error_code === 409 ? new Error("Der Bot-Token wird gerade von einer anderen Instanz verwendet") : err);
  });

  return {
    account: `@${bot.botInfo.username}`,
    send: async ({ conversationId, reply }) => {
      await deliverReply(
        reply,
        {
          typing: () => bot.api.sendChatAction(conversationId, "typing"),
          send: (part) =>
            bot.api
              .sendMessage(conversationId, markdownToTelegramHtml(part), { parse_mode: "HTML" })
              // HTML abgelehnt (z. B. kaputtes Markup) → als Klartext
              .catch((err) => (err instanceof GrammyError && err.error_code === 400 ? bot.api.sendMessage(conversationId, part) : Promise.reject(err))),
        },
        { maxLength: 4000, humanTyping: ctx.humanTyping() },
      );
    },
    stop: async () => {
      stopping = true;
      await bot.stop();
    },
  };
}
