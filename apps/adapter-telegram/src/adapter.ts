import { Api, Bot, GrammyError, InlineKeyboard } from "grammy";
import { FRIENDLY_ERROR, confirmationData, deliverReply, parseConfirmationData, type AdapterContext, type ConfirmationRequest, type OutboundReply, type RunningAdapter } from "@zorma/channel-sdk";
import { markdownToTelegramHtml } from "./format.ts";

/** Telegram ruft Links für die Vorschau selbst ab – nach Webinhalten und bei Bestätigungen abschalten. */
const NO_PREVIEW = { link_preview_options: { is_disabled: true } } as const;
const previewOptions = (reply: OutboundReply) => (reply.noLinkPreviews ? NO_PREVIEW : {});

/** Nachricht mit den Buttons „Bestätigen“ und „Abbrechen“ (ggf. „Immer erlauben“). HTML abgelehnt → als Klartext. */
export async function sendConfirmation(api: Pick<Api, "sendMessage">, chatId: number | string, c: ConfirmationRequest, extra: { replyTo?: number } = {}): Promise<void> {
  const keyboard = new InlineKeyboard().text(`✅ ${c.approveLabel}`, confirmationData(c.id, "approve")).text(`✖️ ${c.denyLabel}`, confirmationData(c.id, "deny"));
  // „Immer erlauben“ in eigener Zeile, damit es nicht versehentlich statt „Bestätigen“ getippt wird
  if (c.alwaysLabel) keyboard.row().text(`♾️ ${c.alwaysLabel}`, confirmationData(c.id, "always"));
  const options = { reply_markup: keyboard, ...NO_PREVIEW, ...(extra.replyTo ? { reply_parameters: { message_id: extra.replyTo } } : {}) };
  await api
    .sendMessage(chatId, markdownToTelegramHtml(c.text), { ...options, parse_mode: "HTML" })
    .catch((err) => (err instanceof GrammyError && err.error_code === 400 ? api.sendMessage(chatId, c.text, options) : Promise.reject(err)));
}

/** Antwort auf eine Entscheidung (Ergebnis des Tools) ohne Bezug auf eine Nachricht des Nutzers. */
async function sendReply(api: Api, chatId: number, reply: OutboundReply, humanTyping: boolean, replyTo?: number): Promise<void> {
  await deliverReply(
    reply,
    {
      typing: () => api.sendChatAction(chatId, "typing"),
      send: (part, i) =>
        api
          .sendMessage(chatId, markdownToTelegramHtml(part), { parse_mode: "HTML", ...previewOptions(reply), ...(replyTo && i === 0 ? { reply_parameters: { message_id: replyTo } } : {}) })
          .catch((err) => (err instanceof GrammyError && err.error_code === 400 ? api.sendMessage(chatId, part, previewOptions(reply)) : Promise.reject(err))),
    },
    { maxLength: 4000, humanTyping },
  );
  for (const c of reply.confirmations ?? []) await sendConfirmation(api, chatId, c);
}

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
                ...previewOptions(reply),
                // Wie ein Mensch: im Einzelchat kein Zitat, in Gruppen nur die erste Nachricht als Antwort markieren
                ...(!isPrivate && i === 0 ? { reply_parameters: { message_id: tg.message.message_id } } : {}),
              })
              .catch((err) => (err instanceof GrammyError ? tg.reply(part, previewOptions(reply)) : Promise.reject(err))),
        },
        { maxLength: 4000, humanTyping: ctx.humanTyping() },
      );
      for (const c of reply.confirmations ?? []) await sendConfirmation(tg.api, tg.chat.id, c, !isPrivate ? { replyTo: tg.message.message_id } : {});
    } catch (err) {
      console.error("[telegram]", err);
      await tg.reply(FRIENDLY_ERROR).catch(() => {});
    } finally {
      clearInterval(keepTyping);
    }
  });

  // Klick auf „Bestätigen“/„Abbrechen“ unter einer Tool-Anfrage. Ob die Person das darf, entscheidet der Server.
  bot.on("callback_query:data", async (tg) => {
    const parsed = parseConfirmationData(tg.callbackQuery.data);
    const message = tg.callbackQuery.message;
    if (!parsed || !message) {
      await tg.answerCallbackQuery().catch(() => {});
      return;
    }
    const chatId = message.chat.id;
    // Telegram erwartet eine schnelle Antwort; dauert die Ausführung länger, kommt zuerst eine Zwischenmeldung
    let answered = false;
    const answer = async (text: string, alert = false) => {
      if (answered) return false;
      answered = true;
      await tg.answerCallbackQuery({ text, show_alert: alert }).catch(() => {});
      return true;
    };
    const slow = setTimeout(() => void answer("Wird ausgeführt …"), 2500);
    const keepTyping = setInterval(() => tg.api.sendChatAction(chatId, "typing").catch(() => {}), 4500);
    try {
      const outcome = await ctx.zorma.decideConfirmation({
        channel: "telegram",
        channelUserId: String(tg.from.id),
        conversationId: String(chatId),
        confirmationId: parsed.id,
        decision: parsed.decision,
      });
      clearTimeout(slow);
      clearInterval(keepTyping);
      const shown = await answer(outcome.notice, !outcome.settled);
      if (!outcome.settled && !shown) await tg.api.sendMessage(chatId, outcome.notice).catch(() => {});
      if (outcome.settled) await tg.api.editMessageReplyMarkup(chatId, message.message_id, { reply_markup: new InlineKeyboard() }).catch(() => {});
      if (outcome.reply) await sendReply(tg.api, chatId, outcome.reply, ctx.humanTyping(), message.chat.type === "private" ? undefined : message.message_id);
    } catch (err) {
      console.error("[telegram]", err);
      await answer("Das hat nicht geklappt.", true);
      await tg.api.sendMessage(chatId, FRIENDLY_ERROR).catch(() => {});
    } finally {
      clearTimeout(slow);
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
              .sendMessage(conversationId, markdownToTelegramHtml(part), { parse_mode: "HTML", ...previewOptions(reply) })
              // HTML abgelehnt (z. B. kaputtes Markup) → als Klartext
              .catch((err) => (err instanceof GrammyError && err.error_code === 400 ? bot.api.sendMessage(conversationId, part, previewOptions(reply)) : Promise.reject(err))),
        },
        { maxLength: 4000, humanTyping: ctx.humanTyping() },
      );
      for (const c of reply.confirmations ?? []) await sendConfirmation(bot.api, conversationId, c);
    },
    stop: async () => {
      stopping = true;
      await bot.stop();
    },
  };
}
