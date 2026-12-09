/**
 * Gemeinsames Nachrichtenformat zwischen Kanal-Adaptern und dem AgentHelper-Server.
 * Adapter sind bewusst "dumm": Sie übersetzen nur Plattform-Events in dieses Format
 * und geben die Antwort des Servers wieder aus.
 */

export type Channel = "teams" | "discord" | "telegram" | "web";

export type InboundMessage = {
  channel: Channel;
  /** Plattform-ID des Absenders (Entra-Object-ID, Discord-User-ID, Telegram-User-ID). */
  channelUserId: string;
  /** Anzeigename laut Plattform – nur informativ. */
  channelUserName?: string;
  /** Chat/Kanal/Thread auf der Plattform. */
  conversationId: string;
  conversationType: "direct" | "group";
  /** Name der Gruppe/des Kanals (für die Auswahl im Dashboard), z. B. "IT-Team › #support". */
  conversationName?: string;
  /** Nachrichtentext ohne Bot-Erwähnung. */
  text: string;
  /** Plattformspezifische Zustelldaten für spätere, vom Bot ausgehende Nachrichten (z. B. Teams-serviceUrl). */
  delivery?: Record<string, string>;
};

export type SourceRef = {
  title: string;
  uri: string | null;
  space: string;
};

export type OutboundReply = {
  /** Gesamte Antwort (für Protokoll und API). */
  text: string;
  /** Antwort aufgeteilt in einzelne Chat-Nachrichten – so werden sie verschickt. */
  messages: string[];
  agent?: { slug: string; name: string };
  sources: SourceRef[];
};

export type ZormaClientOptions = {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
};

/** HTTP-Client, mit dem Adapter Nachrichten an den AgentHelper-Server übergeben. */
export class ZormaClient {
  readonly #opts: Required<ZormaClientOptions>;

  constructor(opts: ZormaClientOptions) {
    this.#opts = { timeoutMs: 180_000, ...opts };
  }

  async handleMessage(message: InboundMessage): Promise<OutboundReply> {
    const res = await fetch(new URL("/internal/v1/messages", this.#opts.baseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.#opts.token}`,
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(this.#opts.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`AgentHelper-Server antwortete mit ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as OutboundReply;
  }
}

export type DeliveryOptions = {
  /** Plattform-Limit pro Nachricht (Discord 2000, Telegram 4096). */
  maxLength: number;
  /** Tipp-Pausen zwischen den Nachrichten simulieren (Standard: an; Dashboard › Einstellungen › Chat). */
  humanTyping?: boolean;
  sleep?: (ms: number) => Promise<void>;
};

/** Wie lange ein Mensch ungefähr für diese Nachricht tippen würde – gedeckelt, damit niemand warten muss. */
export function typingDelayMs(text: string): number {
  return Math.min(600 + text.length * 25, 3500);
}

/**
 * Verschickt eine Antwort wie ein Mensch: mehrere kurze Nachrichten nacheinander,
 * dazwischen "schreibt…"-Anzeige und eine zur Länge passende Pause.
 * Die erste Nachricht geht sofort raus – die Denkzeit des Modells war bereits die Tipp-Pause.
 */
export async function deliverReply(
  reply: OutboundReply,
  io: { send: (text: string, index: number) => Promise<unknown>; typing: () => Promise<unknown> },
  opts: DeliveryOptions,
): Promise<void> {
  const humanTyping = opts.humanTyping ?? true;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const parts = (reply.messages.length ? reply.messages : [reply.text]).flatMap((m) => splitMessage(m, opts.maxLength));
  for (const [i, part] of parts.entries()) {
    if (i > 0 && humanTyping) {
      await io.typing().catch(() => {});
      await sleep(typingDelayMs(part));
    }
    await io.send(part, i);
  }
}

/** Was das Gateway jedem Kanal-Adapter mitgibt. */
export type AdapterContext = {
  zorma: ZormaClient;
  /** Aktueller Wert der Dashboard-Einstellung „Tipp-Pausen“. */
  humanTyping: () => boolean;
  /** Fehler nach dem Start (z. B. Verbindung verloren) – das Gateway zeigt ihn im Dashboard an. */
  onError: (err: unknown) => void;
};

/** Eine Nachricht, die der Bot von sich aus schickt (z. B. eine fällige Erinnerung). */
export type ProactiveMessage = {
  /** Chat/Kanal/Thread auf der Plattform – wie `InboundMessage.conversationId`. */
  conversationId: string;
  conversationType: "direct" | "group";
  /** Beim letzten Eingang gespeicherte `InboundMessage.delivery`. */
  delivery: Record<string, string> | null;
  reply: OutboundReply;
};

/** Ein laufender Kanal-Adapter. `account` ist der angezeigte Bot-Name, z. B. "@AgentHelperBot". */
export type RunningAdapter = {
  account: string | null;
  detail?: string;
  stop: () => Promise<void>;
  /** Schickt eine Nachricht von sich aus. Wirft, wenn sie nicht zugestellt werden konnte. */
  send: (message: ProactiveMessage) => Promise<void>;
};

/** Fehlertext, der nicht nach Maschine klingt. */
export const FRIENDLY_ERROR = "Sorry, bei mir hakt es gerade. Magst du es in ein paar Minuten nochmal versuchen?";

/** Teilt lange Texte für Plattformen mit Längenlimit (Discord 2000, Telegram 4096). */
export function splitMessage(text: string, maxLength: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxLength) {
    let cut = rest.lastIndexOf("\n", maxLength);
    if (cut < maxLength / 2) cut = rest.lastIndexOf(" ", maxLength);
    if (cut < maxLength / 2) cut = maxLength;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Umgebungsvariable ${name} fehlt`);
  return value;
}
