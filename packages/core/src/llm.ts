import OpenAI from "openai";
import { fetchFor, type NetOptions } from "./net.ts";
import type { LlmSettings, SettingsStore } from "./settings.ts";

export type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
export type ChatTool = OpenAI.Chat.Completions.ChatCompletionTool;
export type ChatCompletion = OpenAI.Chat.Completions.ChatCompletion;

export type ChatRequest = {
  model: string;
  messages: ChatMessage[];
  tools?: ChatTool[];
  temperature?: number | null;
};

/** Schnittstelle zum OpenAI-kompatiblen Endpunkt des Kunden. Austauschbar für Tests. */
export interface Llm {
  embed(texts: string[]): Promise<number[][]>;
  chat(request: ChatRequest): Promise<ChatCompletion>;
  listModels(): Promise<string[]>;
}

export class LlmNotConfiguredError extends Error {
  constructor(what = "Der KI-Endpunkt") {
    super(`${what} ist noch nicht eingerichtet (Dashboard › KI-Modelle).`);
  }
}

type Connection = Pick<LlmSettings, "baseUrl" | "apiKey"> & NetOptions;

export function openaiClient(conn: Connection, timeout = 120_000): OpenAI {
  if (!conn.baseUrl) throw new LlmNotConfiguredError();
  return new OpenAI({ baseURL: conn.baseUrl, apiKey: conn.apiKey || "not-needed", maxRetries: 2, timeout, fetch: fetchFor(conn.baseUrl, conn) });
}

/** LLM-Client, der immer die aktuellen Einstellungen aus dem Dashboard verwendet. */
export function createLlm(store: SettingsStore): Llm {
  let cached: { key: string; client: OpenAI } | undefined;
  const client = () => {
    const { llm } = store.get();
    const key = `${llm.baseUrl}\n${llm.apiKey}\n${llm.hostIp}\n${llm.ignoreTlsErrors}`;
    if (cached?.key !== key) cached = { key, client: openaiClient(llm) };
    return cached.client;
  };

  return {
    async embed(texts) {
      const { llm, index } = store.get();
      if (!llm.embeddingModel || !index) throw new LlmNotConfiguredError("Das Embedding-Modell");
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += llm.embeddingBatchSize) {
        const batch = texts.slice(i, i + llm.embeddingBatchSize);
        const res = await client().embeddings.create({ model: llm.embeddingModel, input: batch, encoding_format: "float" });
        for (const item of [...res.data].sort((a, b) => a.index - b.index)) {
          if (item.embedding.length !== index.dimensions) {
            throw new Error(`Embedding-Modell liefert ${item.embedding.length} Dimensionen, der Suchindex erwartet ${index.dimensions}`);
          }
          out.push(item.embedding);
        }
      }
      return out;
    },

    async chat({ model, messages, tools, temperature }) {
      if (!model) throw new LlmNotConfiguredError("Das Chat-Modell");
      return client().chat.completions.create({
        model,
        messages,
        ...(tools && tools.length > 0 ? { tools } : {}),
        ...(temperature != null ? { temperature } : {}),
      });
    },

    listModels: () => listModels(store.get().llm),
  };
}

export async function listModels(conn: Connection): Promise<string[]> {
  const ids: string[] = [];
  for await (const model of openaiClient(conn, 15_000).models.list()) ids.push(model.id);
  return ids.sort((a, b) => a.localeCompare(b));
}

/** Ermittelt die Dimension eines Embedding-Modells durch einen Probeaufruf. */
export async function probeEmbedding(conn: Connection, model: string): Promise<number> {
  const res = await openaiClient(conn, 30_000).embeddings.create({ model, input: ["Verbindungstest"], encoding_format: "float" });
  const dims = res.data[0]?.embedding.length;
  if (!dims) throw new Error("Das Embedding-Modell hat keinen Vektor geliefert");
  return dims;
}

export async function probeChat(conn: Connection, model: string): Promise<void> {
  await openaiClient(conn, 60_000).chat.completions.create({ model, messages: [{ role: "user", content: "Antworte nur mit: ok" }], max_tokens: 5 });
}

/** Fehlertext für das Dashboard – ohne Stacktraces, möglichst verständlich. */
export function describeLlmError(err: unknown): string {
  if (err instanceof LlmNotConfiguredError) return err.message;
  if (err instanceof OpenAI.APIConnectionError) return "Der Endpunkt ist nicht erreichbar. Stimmt die URL, und kann der Server sie erreichen?";
  if (err instanceof OpenAI.AuthenticationError) return "Der API-Key wurde abgelehnt.";
  if (err instanceof OpenAI.NotFoundError) return "Nicht gefunden – stimmt der Modellname bzw. endet die URL auf /v1?";
  if (err instanceof OpenAI.APIError) return `Der Endpunkt meldet einen Fehler (${err.status ?? "?"}): ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}
