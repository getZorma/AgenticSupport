import { App } from "@microsoft/teams.apps";
import { FRIENDLY_ERROR, confirmationText, deliverReply, type AdapterContext, type RunningAdapter } from "@zorma/channel-sdk";

export type TeamsConfig = { clientId: string; clientSecret: string; tenantId: string; socketMode: boolean; port: number };

/**
 * Startet den Teams-Bot. Ohne Socket Mode lauscht er auf `port` unter /api/messages
 * (per Reverse Proxy öffentlich über HTTPS erreichbar machen).
 */
export async function startTeams(config: TeamsConfig, ctx: AdapterContext): Promise<RunningAdapter> {
  if (!config.clientId || !config.clientSecret || !config.tenantId) {
    throw new Error("Microsoft 365 ist nicht eingerichtet – bitte unter Einstellungen › Microsoft 365 App-ID, Secret und Tenant-ID eintragen");
  }
  const app = new App({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    tenantId: config.tenantId,
    activity: { mentions: { stripText: true } },
    ...(config.socketMode ? { socketMode: true } : {}),
  });

  app.on("message", async ({ activity, send }) => {
    const text = (activity.text ?? "").trim();
    if (!text) return;
    const conversationType = activity.conversation.conversationType === "personal" ? "direct" : "group";
    const typing = () => send({ type: "typing" });

    await typing().catch(() => {});
    // Die Agent-Antwort kann länger dauern als das Zeitfenster der Teams-HTTP-Anfrage.
    // Deshalb nicht blockieren: Antwort wird asynchron über die Bot-API gesendet.
    void (async () => {
      // Teams blendet "schreibt…" nach einigen Sekunden aus – solange das Modell denkt, erneuern
      const keepTyping = setInterval(() => typing().catch(() => {}), 3000);
      try {
        const reply = await ctx.zorma.handleMessage({
          channel: "teams",
          // Entra-Object-ID ist über alle Teams-Kontexte stabil
          channelUserId: activity.from.aadObjectId ?? activity.from.id,
          channelUserName: activity.from.name,
          conversationId: activity.conversation.id,
          conversationType,
          ...(activity.conversation.name ? { conversationName: activity.conversation.name } : {}),
          text,
          // Regionaler Bot-Framework-Endpunkt dieses Chats – nötig, um später von selbst schreiben zu können
          ...(activity.serviceUrl ? { delivery: { serviceUrl: activity.serviceUrl } } : {}),
        });
        clearInterval(keepTyping);
        await deliverReply(
          reply,
          { typing, send: (part) => send({ type: "message", text: part, textFormat: "markdown" }) },
          { maxLength: 25_000, humanTyping: ctx.humanTyping() },
        );
        // Teams: Bestätigung per Antwort „ja“ oder „nein“ (die Buttons gibt es hier noch nicht)
        for (const c of reply.confirmations ?? []) await send({ type: "message", text: confirmationText(c), textFormat: "markdown" });
      } catch (err) {
        console.error("[teams]", err);
        await send(FRIENDLY_ERROR).catch(() => {});
      } finally {
        clearInterval(keepTyping);
      }
    })();
  });

  await app.start(config.port);
  return {
    account: config.clientId,
    send: async ({ conversationId, delivery, reply }) => {
      const serviceUrl = delivery?.serviceUrl;
      // Ohne gespeicherte serviceUrl (Chat vor diesem Update) über den globalen Endpunkt des SDK
      const post = (activity: { type: "message"; text: string; textFormat: "markdown" } | { type: "typing" }) => {
        if (!serviceUrl) return app.send(conversationId, activity);
        // Absender wie beim SDK-eigenen Versand (ActivitySender) mitschicken
        const withSender = { ...activity, from: { id: app.id ?? config.clientId, role: "bot" } };
        return app.api.clone({ serviceUrl }).conversations.createActivity(conversationId, withSender);
      };
      await deliverReply(
        reply,
        { typing: () => post({ type: "typing" }), send: (part) => post({ type: "message", text: part, textFormat: "markdown" }) },
        { maxLength: 25_000, humanTyping: ctx.humanTyping() },
      );
      for (const c of reply.confirmations ?? []) await post({ type: "message", text: confirmationText(c), textFormat: "markdown" });
    },
    detail: config.socketMode ? "Socket Mode (experimentell)" : `Wartet auf Nachrichten unter /api/messages (Port ${config.port})`,
    stop: () => app.stop(),
  };
}
