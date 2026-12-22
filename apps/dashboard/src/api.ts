// Typen und Client gemäß docs/dashboard-api.md

export const SECRET_MASK = "••••••••";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: "same-origin", headers: {} };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)["content-type"] = "application/json";
  } else if (method !== "GET") {
    // CSRF-Schutz: schreibende Requests immer mit JSON-Content-Type
    init.body = "{}";
    (init.headers as Record<string, string>)["content-type"] = "application/json";
  }
  const res = await fetch(`/api/v1${path}`, init);
  if (res.status === 401 && !path.startsWith("/auth/")) {
    window.dispatchEvent(new Event("zorma:unauthorized"));
  }
  if (!res.ok) {
    let message = `Fehler ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) message = data.error;
    } catch {
      /* kein JSON */
    }
    throw new ApiError(res.status, message);
  }
  if (res.status === 204 || res.status === 202) {
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
  return (await res.json()) as T;
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T = void>(path: string, body?: unknown) => request<T>("POST", path, body),
  put: <T = void>(path: string, body?: unknown) => request<T>("PUT", path, body),
  patch: <T = void>(path: string, body?: unknown) => request<T>("PATCH", path, body),
  del: <T = void>(path: string, body?: unknown) => request<T>("DELETE", path, body),
};

export const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

// ---- Typen -------------------------------------------------------------------

export type Me = { id: string; displayName: string; email: string };
export type AuthState = { setupRequired: boolean; user: Me | null; m365Login: boolean };

export type ChannelName = "telegram" | "discord" | "teams";
/** Kanäle, in denen Unterhaltungen stattfinden – „app“ und „web“ haben keinen Gateway-Status. */
export type ConversationChannel = ChannelName | "app" | "web";
export type ChannelState = "off" | "starting" | "running" | "error";
export type ChannelStatus = {
  channel: ChannelName;
  enabled: boolean;
  state: ChannelState;
  detail: string;
  account: string | null;
  updatedAt: string | null;
};

export type Run = {
  id: string;
  createdAt: string;
  agentSlug: string | null;
  userName: string | null;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number | null;
  toolCalls: number | null;
  tools: ToolCallLog[] | null;
  sources: { title: string; uri: string | null; space: string }[] | null;
  error: string | null;
};

export type Overview = {
  checklist: { llm: boolean; knowledge: boolean; channels: boolean; users: boolean };
  llm: { configured: boolean; chatModel: string; embeddingModel: string; dimensions: number | null };
  channels: ChannelStatus[];
  counts: {
    users: number;
    linkedUsers: number;
    agents: number;
    spaces: number;
    documents: number;
    documentsPending: number;
    documentsFailed: number;
    runs24h: number;
    errors24h: number;
  };
  recentRuns: Run[];
};

export type LlmSettings = { baseUrl: string; apiKey: string; chatModel: string; embeddingModel: string; embeddingBatchSize: number; hostIp: string; ignoreTlsErrors: boolean };
export type KnowledgeSettings = { textSearchConfig: string; chunkSize: number; chunkOverlap: number; maxUploadMb: number; syncCron: string };
export type ChatSettings = { defaultAgent: string; historyMessages: number; humanTyping: boolean; timezone: string };
export type MailSettings = {
  senderDomain: string; // leer = Adresse der Agenten frei wählbar
  allowedRecipientDomains: string[]; // leer = alle Domains erlaubt
  maxRecipients: number;
  maxPerAgentPerHour: number;
  maxPerAgentPerDay: number;
  footer: string; // {name} = Agentenname, leer = keine Fußzeile
};
export type AssistSettings = { model: string }; // leer = Standard-Chat-Modell
export type SpeechSettings = {
  appEnabled: boolean;
  sttModel: string; // leer = Spracherkennung aus
  sttLanguage: string; // ISO-639-1, leer = automatisch
  ttsModel: string; // leer = Sprachausgabe aus
  ttsVoice: string;
  ttsSpeed: number; // 0.5–2
  maxAudioMinutes: number;
  // optionaler eigener Endpunkt; leer = KI-Endpunkt aus „KI-Modelle“
  baseUrl: string;
  apiKey: string; // maskiert
  hostIp: string;
  ignoreTlsErrors: boolean;
};
export type SpeechModels = { stt: string[]; tts: string[]; voices: Record<string, string[]>; error?: string };

export type SpeechTestResult = {
  stt: { ok: boolean; error?: string; sample?: string } | null;
  tts: { ok: boolean; error?: string; bytes?: number } | null;
};
/** Internet-Zugriff der Agenten (Seite „Internet“); apiKey ist maskiert */
export type WebSettings = {
  /** searxng-builtin = das mitinstallierte SearXNG (./setup.sh --searxng) */
  provider: "" | "brave" | "tavily" | "searxng" | "searxng-builtin";
  apiKey: string;
  baseUrl: string;
  hostIp: string;
  ignoreTlsErrors: boolean;
  maxResults: number; // 1–20
  language: string; // ISO-639-1, leer = egal
  safeSearch: "off" | "moderate" | "strict";
  fetchEnabled: boolean;
  fetchTimeoutSeconds: number; // 1–60
  fetchMaxKb: number; // 16–20480
  fetchMaxChars: number; // 1000–100000
  allowPrivateNetworks: boolean;
  allowedDomains: string[];
  blockedDomains: string[];
  allowedPorts: number[]; // leer = alle
  blockedNetworks: string[]; // CIDR oder IP
  proxyUrl: string; // leer = direkt
  proxyUsername: string;
  proxyPassword: string; // maskiert
  userAgent: string;
};
export type WebSearchHit = { title: string; url: string; snippet: string; published?: string };
export type WebSearchTestResult = { ok: boolean; results?: WebSearchHit[]; error?: string };
export type WebFetchTestResult = { ok: boolean; status?: number; title?: string; finalUrl?: string; chars?: number; excerpt?: string; error?: string };
/** Gemeldete Antwort aus der Mobile App (Kopie von Antwort und Frage zum Zeitpunkt der Meldung). */
export type MessageReport = {
  id: string;
  createdAt: string;
  messageId: string | null;
  channel: string;
  userId: string;
  userName: string;
  userEmail: string | null;
  agentId: string | null;
  agentName: string | null;
  content: string;
  question: string | null;
  reason: string;
};
export type AppSession = { id: string; deviceName: string; platform: string; createdAt: string; lastSeenAt: string | null; expiresAt: string };
export type Settings = {
  llm: LlmSettings;
  knowledge: KnowledgeSettings;
  chat: ChatSettings;
  mail: MailSettings;
  assist: AssistSettings;
  speech: SpeechSettings;
  web: WebSettings;
  /** Websuche eingerichtet (Anbieter samt nötiger Angaben) */
  webSearchConfigured: boolean;
  /** Das inkludierte SearXNG ist auf diesem Server installiert (./setup.sh --searxng) */
  searxngBuiltin?: boolean;
  index: { model: string; dimensions: number; textSearch: string } | null;
};
export type LlmTestResult = {
  models: string[];
  modelsError?: string;
  chat?: { ok: boolean; ms: number; error?: string };
  embedding?: { ok: boolean; dimensions?: number; error?: string };
};

export type TelegramConfig = { enabled: boolean; botToken: string };
export type DiscordConfig = { enabled: boolean; botToken: string };
// Zugangsdaten kommen aus Einstellungen › Microsoft 365
export type TeamsConfig = { enabled: boolean; socketMode: boolean; publicUrl: string };
export type Channels = {
  telegram: TelegramConfig & { status: ChannelStatus };
  discord: DiscordConfig & { status: ChannelStatus };
  teams: TeamsConfig & { status: ChannelStatus; m365: { configured: boolean; clientId: string } };
};

export type M365Input = {
  tenantId: string;
  clientId: string;
  clientSecret: string; // maskiert
  loginEnabled: boolean;
  dashboardUrl: string; // leer = Adresse der Anfrage
};
export type M365Settings = M365Input & {
  redirectUri: string;
  configured: boolean;
  loginActive: boolean;
  teamsEnabled: boolean;
  linkedAdmins: number;
};
/** Persönliche Integrationen: Nutzer verbinden ihr eigenes Microsoft-365-Konto mit ihrem persönlichen Agenten. */
export type PersonalM365Areas = { calendarRead: boolean; calendarWrite: boolean; mailRead: boolean; mailSend: boolean; mailDraft: boolean };
export type PersonalM365Input = PersonalM365Areas & { enabled: boolean };
export type PersonalM365Connection = {
  id: string;
  userId: string;
  userName: string;
  userEmail: string | null;
  accountEmail: string | null;
  accountName: string | null;
  accountDisplayName: string | null;
  scopes: string[];
  status: "active" | "invalid";
  lastError: string | null;
  connectedAt: string;
  lastUsedAt: string | null;
};
export type PersonalM365View = PersonalM365Input & {
  configured: boolean;
  dashboardUrl: string;
  ready: boolean;
  redirectUri: string | null;
  permissions: string[];
  connections: PersonalM365Connection[];
};
export type M365Check = { ok: boolean; error?: string };
export type M365TestResult = {
  credentials: M365Check & { appName?: string };
  applicationPermissions: string[];
  botFramework: M365Check;
};
export type M365LoginTest = {
  ok: boolean;
  error?: string;
  name?: string | null;
  emails?: string[];
  delegatedPermissions?: string[];
  graphMe?: M365Check & { userPrincipalName?: string; mail?: string | null };
  matchedAccount?: { displayName: string; email: string | null } | null;
};

export type Conversation = {
  id: string;
  channel: ConversationChannel;
  externalId: string;
  type: "direct" | "group";
  title: string | null;
  lastMessageAt: string | null;
  binding: { agentId: string; agentName: string; allowedSpaceIds: string[] } | null;
};

export type User = {
  id: string;
  displayName: string;
  email: string | null;
  role: "admin" | "user";
  hasPassword: boolean;
  m365Linked: boolean;
  defaultAgentId: string | null;
  /** `noticeUndelivered`: Neue Verknüpfung, deren Sicherheitshinweis keinen bisherigen Chat erreicht hat. */
  identities: { channel: string; externalId: string; linkedAt?: string; noticeUndelivered?: boolean }[];
  groups: { id: string; name: string }[];
  createdAt: string;
};
export type Group = { id: string; slug: string; name: string; members: number };
export type GroupMember = { id: string; displayName: string; email: string | null };

export type Access = { principalType: "everyone" | "group" | "user"; principalId: string | null; permission: "read" | "write" };
export type Space = { id: string; slug: string; name: string; description: string; documents: number; access: Access[] };
export type Document = {
  id: string;
  title: string;
  uri: string | null;
  mimeType: string | null;
  status: "pending" | "indexed" | "failed";
  error: string | null;
  indexedAt: string | null;
  updatedAt: string;
  sourceType: "upload" | "wikijs";
  sourceName: string;
  chunks: number;
};
export type Source = {
  id: string;
  spaceId: string;
  type: "upload" | "wikijs";
  name: string;
  config: { baseUrl?: string; apiKey?: string; pathPrefix?: string; locale?: string; hostIp?: string; ignoreTlsErrors?: boolean };
  documents: number;
  lastSyncAt: string | null;
  lastError: string | null;
};

export type Agent = {
  id: string;
  slug: string;
  name: string;
  description: string;
  visibility: "global" | "group" | "personal";
  ownerUserId: string | null;
  ownerGroupId: string | null;
  model: string | null;
  instructions: string;
  retrievalMode: "always" | "tool" | "off";
  topK: number;
  temperature: number | null;
  enabled: boolean;
  addressForm: "du" | "sie";
  persona: string;
  remindersEnabled: boolean;
  /** Internetzugriff: Websuche (web_search) und Seitenabruf (web_fetch) */
  webSearchEnabled: boolean;
  webFetchEnabled: boolean;
  email: string | null;
  /** Absendername der Mails; null = Name des Agenten */
  emailSenderName: string | null;
  spaceIds: string[];
  mcpServerIds: string[];
  skillIds: string[];
  /** Darf selbst Skills schreiben (skill_save) */
  skillsWriteEnabled: boolean;
  /** Zugewiesener Computer (Computer-Use); ein Computer gehört höchstens einem Agenten */
  computerId: string | null;
  /** Agent-Kommunikation: darf andere Agenten anfragen */
  requestsOutbound: boolean;
  /** Agent-Kommunikation: für andere Agenten erreichbar – aus, alle oder nur `requestAgentIds`/`requestGroupIds` */
  requestsInbound: "off" | "all" | "selected";
  requestAgentIds: string[];
  requestGroupIds: string[];
};
export type AgentInput = Omit<Agent, "id">;

/** Anleitung, die ein Agent bei Bedarf lädt (skill_load) */
export type Skill = {
  id: string;
  slug: string;
  name: string;
  /** Wann der Skill passt – daran entscheidet das Modell */
  description: string;
  instructions: string;
  enabled: boolean;
  /** Von einem Agenten vorgeschlagen, noch nicht aktiviert */
  draft: boolean;
  /** Gesetzt, wenn ein Agent den Skill im Gespräch mit dieser Person geschrieben hat */
  createdByAgentName: string | null;
  createdByUserName: string | null;
  createdAt: string;
  updatedAt: string;
  agentIds: string[];
};
export type SkillInput = Pick<Skill, "slug" | "name" | "description" | "instructions" | "enabled">;

export type AgentRequestStatus = "open" | "working" | "answered" | "declined" | "expired" | "failed";
/** Anfrage von Agent zu Agent (Protokoll). Der Wortlaut (`text`, `answer`) kommt nur im Einzelabruf. */
export type AgentRequest = {
  id: string;
  /** Vorgang: ID der ersten Anfrage */
  threadId: string;
  parentId: string | null;
  /** 1 = aus einem Chat, jede automatische Weiterleitung +1 */
  depth: number;
  /** auto = Fachagent antwortet selbst, owner = wird der Besitzerin bzw. dem Besitzer vorgelegt */
  mode: "auto" | "owner";
  status: AgentRequestStatus;
  error: string | null;
  note: string | null;
  createdAt: string;
  notifiedAt: string | null;
  answeredAt: string | null;
  resultDeliveredAt: string | null;
  expiresAt: string;
  fromAgentId: string;
  fromAgentName: string;
  fromAgentSlug: string;
  fromUserId: string;
  fromUserName: string;
  toAgentId: string;
  toAgentName: string;
  toAgentSlug: string;
  toUserId: string | null;
  toUserName: string | null;
};
export type AgentRequestDetail = AgentRequest & { text: string; answer: string | null };
export type PromptAssistResult = { instructions: string; model: string };

export type Reminder = {
  id: string;
  text: string;
  cron: string | null; // null = einmalig
  timezone: string;
  nextRunAt: string | null; // null = erledigt
  lastRunAt: string | null;
  lastError: string | null;
  runCount: number;
  active: boolean;
  createdAt: string;
  userId: string;
  userName: string;
  agentId: string;
  agentName: string;
  channel: ConversationChannel;
  conversationType: "direct" | "group";
  conversationTitle: string | null;
};

export type MailStatus = {
  smtp: string;
  hostname: string | null;
  reachable: boolean;
  error: string | null;
  /** Zustellstatus aus dem Log des Mail-Dienstes: enabled=false → abgeschaltet, error → Log nicht abrufbar */
  delivery: { enabled: boolean; lastSyncAt: string | null; error: string | null };
};
export type DeliveryState = "pending" | "delivered" | "deferred" | "bounced";
export type MailDelivery = {
  state: DeliveryState;
  recipients: {
    recipient: string;
    status: "delivered" | "deferred" | "bounced";
    dsn: string | null;
    /** Antwort des Empfänger-Servers bzw. Fehlertext aus dem Mail-Log */
    detail: string | null;
    relay: string | null;
    updatedAt: string;
    /** Verständliche Erklärung und Abhilfe, falls die Ursache bekannt ist */
    hint: string | null;
  }[];
};
export type EmailLog = {
  id: string;
  createdAt: string;
  direction: "outbound" | "inbound";
  status: "queued" | "failed" | "blocked";
  error: string | null;
  agentId: string | null;
  agentName: string | null;
  userId: string | null;
  userName: string | null;
  reminderId: string | null;
  fromAddress: string;
  toAddresses: string[];
  ccAddresses: string[];
  replyTo: string | null;
  subject: string;
  bodyText: string;
  messageId: string | null;
  /** Nur für übergebene (queued) Mails; null bei Fehler/Blockiert */
  delivery: MailDelivery | null;
};

export type SearchHit = { title: string; uri: string | null; space: string; heading: string | null; content: string; score: number };
export type PlaygroundReply = { text: string; messages: string[]; sources: { title: string; uri: string | null; space: string }[]; tools: ToolCallLog[] };

// server: Kurzname des MCP-Servers, „email“ für das eingebaute Tool email_send oder „computer“ für die Tools computer_*
// confirm: Aufruf wartete auf die Bestätigung per Button („pending“) bzw. wurde nicht ausgeführt, weil niemand bestätigen konnte („blocked“)
export type ToolCallLog = { name: string; server: string; ok: boolean; ms: number; confirm?: "pending" | "blocked"; /** Web-Tools: Suchanfrage bzw. aufgerufene Adresse; Agent-Tools: Zielagent. */ detail?: string };

export type McpTransport = "auto" | "streamable-http" | "sse";
export type McpHeader = { name: string; value: string };
export type McpTool = { name: string; title?: string; description: string; inputSchema: Record<string, unknown>; readOnly?: boolean; destructive?: boolean };
export type McpConfirmMode = "none" | "mutating" | "all";
export type McpServerInfo = { name: string; version: string; title?: string; transport?: Exclude<McpTransport, "auto"> };
export type McpServer = {
  id: string;
  slug: string;
  name: string;
  description: string;
  url: string;
  transport: McpTransport;
  headers: McpHeader[]; // Werte maskiert
  hostIp: string; // leer = normale Namensauflösung
  ignoreTlsErrors: boolean;
  enabled: boolean;
  enabledTools: string[] | null; // null = alle
  confirmMode: McpConfirmMode; // welche Tools vor der Ausführung per Button bestätigt werden
  confirmOverrides: Record<string, boolean>; // pro Toolname: true = immer, false = nie bestätigen
  tools: McpTool[];
  serverInfo: McpServerInfo | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  agentIds: string[];
};
/** „Immer erlauben“: Person hat ein Tool dieses Servers für sich dauerhaft freigegeben. */
export type McpToolApproval = { userId: string; displayName: string; toolName: string; createdAt: string };
export type McpServerInput = Pick<McpServer, "slug" | "name" | "description" | "url" | "transport" | "headers" | "hostIp" | "ignoreTlsErrors" | "enabled" | "enabledTools" | "confirmMode" | "confirmOverrides">;
export type McpTestResult =
  | { ok: true; ms: number; serverInfo: McpServerInfo; transport: Exclude<McpTransport, "auto">; tools: McpTool[] }
  | { ok: false; ms: number; error: string };

// ---- Computer (Computer-Use, docs/computer-use.md §8) ------------------------

export const COMPUTER_RESOLUTIONS = ["1024x768", "1280x720", "1280x800", "1366x768", "1440x900", "1920x1080"] as const;
export type ComputerResolution = (typeof COMPUTER_RESOLUTIONS)[number];
/** Laut Manager; „unknown“: Computer-Dienst nicht erreichbar oder nicht konfiguriert. */
export type ComputerState = "absent" | "stopped" | "running" | "unknown";
export type Computer = {
  id: string;
  slug: string;
  name: string;
  description: string;
  enabled: boolean;
  resolution: ComputerResolution;
  cpuLimit: number;
  memoryMb: number;
  allowShell: boolean;
  requireConfirmation: boolean;
  maxSteps: number;
  idleTimeoutMinutes: number;
  lastError: string | null;
  lastStartedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
  agentId: string | null;
  agentName: string | null;
  state: ComputerState;
  /** Gerade von einem Agentenlauf belegt */
  busy: boolean;
  /** Zuletzt gemeldeter Grund, warum der Container nicht läuft */
  stateError: string | null;
};
export type ComputerInput = Pick<Computer, "slug" | "name" | "description" | "enabled" | "resolution" | "cpuLimit" | "memoryMb" | "allowShell" | "requireConfirmation" | "maxSteps" | "idleTimeoutMinutes">;
export type ComputerManagerStatus = {
  reachable: boolean;
  error: string | null;
  image: string | null;
  limits: { max: number; maxCpus: number; maxMemoryMb: number } | null;
};

export const UPLOAD_EXTENSIONS = [".md", ".markdown", ".txt", ".csv", ".json", ".yaml", ".yml", ".html", ".htm", ".pdf", ".docx"];

export const CHANNEL_LABELS: Record<string, string> = { telegram: "Telegram", discord: "Discord", teams: "Microsoft Teams", app: "App", web: "Web" };

// ---- Updates ------------------------------------------------------------------

export type UpdaterState = "idle" | "running" | "succeeded" | "failed";
export type UpdateStatus = {
  current: string;
  latest: string | null;
  available: boolean;
  notes: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  checkedAt: string | null;
  error: string | null;
  updater: {
    reachable: boolean;
    error: string | null;
    status: { state: UpdaterState; startedAt: string | null; finishedAt: string | null; log: string } | null;
  };
};
