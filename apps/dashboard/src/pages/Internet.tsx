import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, toast } from "@heroui/react";
import { ExternalLink, Globe, Search } from "lucide-react";
import { api, errorMessage, SECRET_MASK, type Settings, type WebFetchTestResult, type WebSearchTestResult, type WebSettings } from "../api.ts";
import { ConnectionOptions, ErrorBox, Field, Hint, hostIpError, Loading, NumberInput, PageHeader, SecretField, Section, SelectField, SwitchField, TextAreaField } from "../ui.tsx";

const EMPTY: WebSettings = {
  provider: "",
  apiKey: "",
  baseUrl: "",
  hostIp: "",
  ignoreTlsErrors: false,
  maxResults: 5,
  language: "de",
  safeSearch: "moderate",
  fetchEnabled: true,
  fetchTimeoutSeconds: 15,
  fetchMaxKb: 3072,
  fetchMaxChars: 15000,
  allowPrivateNetworks: false,
  allowedDomains: [],
  blockedDomains: [],
  allowedPorts: [80, 443, 8080, 8443],
  blockedNetworks: [],
  proxyUrl: "",
  proxyUsername: "",
  proxyPassword: "",
  userAgent: "Mozilla/5.0 (compatible; ZormaAgent/1.0; KI-Assistent)",
};

const BUILTIN = { id: "searxng-builtin", label: "Inkludiertes SearXNG", description: "Auf diesem Server mitinstalliert, keine Einrichtung nötig" };
const BUILTIN_MISSING = { ...BUILTIN, description: "Nicht installiert – auf dem Server ./setup.sh --searxng ausführen" };
const PROVIDERS = [
  { id: "", label: "Aus", description: "Agenten können nicht im Internet suchen" },
  { id: "brave", label: "Brave Search", description: "API-Schlüssel von brave.com/search/api" },
  { id: "tavily", label: "Tavily", description: "API-Schlüssel von tavily.com" },
  { id: "searxng", label: "SearXNG (selbst gehostet)", description: "Eigene Instanz, kein Schlüssel nötig" },
];

const SAFE_SEARCH = [
  { id: "off", label: "Aus" },
  { id: "moderate", label: "Moderat" },
  { id: "strict", label: "Streng" },
];

/** Domain (auch interne Namen ohne Punkt), IPv4 oder IPv6 – wie webSettingsSchema auf dem Server. */
const DOMAIN_RE = /^(?:(\*\.)?(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[?[0-9a-f.]*:[0-9a-f:.]*\]?)$/;

/** Eine Domain pro Zeile (auch Komma/Leerzeichen als Trenner), klein geschrieben, ohne Duplikate. */
const parseDomains = (text: string): string[] => [...new Set(text.split(/[\s,;]+/).map((d) => d.trim().toLowerCase()).filter(Boolean))];
const domainsError = (text: string): string | undefined => {
  const bad = parseDomains(text).filter((d) => !DOMAIN_RE.test(d));
  if (bad.length) return `Ungültige Domain: ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? " …" : ""}`;
  return parseDomains(text).length > 500 ? "Höchstens 500 Einträge" : undefined;
};
/** Ports durch Komma/Leerzeichen getrennt; leer = alle. */
const parsePorts = (text: string): string[] => [...new Set(text.split(/[\s,;]+/).map((p) => p.trim()).filter(Boolean))];
const portsError = (text: string): string | undefined => {
  const bad = parsePorts(text).filter((p) => !/^\d{1,5}$/.test(p) || Number(p) < 1 || Number(p) > 65535);
  if (bad.length) return `Ungültiger Port: ${bad.slice(0, 3).join(", ")}`;
  return parsePorts(text).length > 50 ? "Höchstens 50 Ports" : undefined;
};
/** IPv4/IPv6 mit optionalem Präfix; die genaue Prüfung macht der Server. */
const NETWORK_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?|[0-9a-f:.]*:[0-9a-f:.]*(?:\/\d{1,3})?)$/;
const networksError = (text: string): string | undefined => {
  const bad = parseDomains(text).filter((n) => !NETWORK_RE.test(n));
  if (bad.length) return `Ungültiges Netz: ${bad.slice(0, 3).join(", ")}`;
  return parseDomains(text).length > 200 ? "Höchstens 200 Einträge" : undefined;
};
const proxyUrlError = (v: string): string | undefined =>
  v.trim() === "" || /^https?:\/\/[^/?#@\s]+\/?$/i.test(v.trim()) ? undefined : "Bitte eine Adresse wie http://proxy:3128 angeben (ohne Pfad und ohne Zugangsdaten)";
const isHttpUrl = (v: string) => /^https?:\/\/\S+$/.test(v.trim());

export function InternetPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["settings"], queryFn: () => api.get<Settings>("/settings") });
  const [form, setForm] = useState<WebSettings>();
  // Domainlisten als Text (eine pro Zeile), damit Zeilenumbrüche beim Tippen erhalten bleiben
  const [allowedText, setAllowedText] = useState("");
  const [blockedText, setBlockedText] = useState("");
  const [portsText, setPortsText] = useState("");
  const [networksText, setNetworksText] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();

  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [search, setSearch] = useState<WebSearchTestResult>();
  const [searchError, setSearchError] = useState<string>();

  const [testUrl, setTestUrl] = useState("");
  const [fetching, setFetching] = useState(false);
  const [fetched, setFetched] = useState<WebFetchTestResult>();
  const [fetchError, setFetchError] = useState<string>();

  const load = (s: WebSettings) => {
    const next = { ...EMPTY, ...s };
    setForm(next);
    setAllowedText(next.allowedDomains.join("\n"));
    setBlockedText(next.blockedDomains.join("\n"));
    setPortsText(next.allowedPorts.join(", "));
    setNetworksText(next.blockedNetworks.join("\n"));
  };

  useEffect(() => {
    if (q.data && !form) load(q.data.web);
  }, [q.data, form]);

  if (q.isPending || (!form && !q.isError)) return <Loading />;
  if (q.isError) return <ErrorBox error={q.error} />;
  const f = form!;
  const set = (patch: Partial<WebSettings>) => setForm({ ...f, ...patch });

  // Das inkludierte SearXNG nur anbieten, wenn es installiert ist (oder noch gewählt ist, dann mit Hinweis)
  const builtinAvailable = q.data?.searxngBuiltin === true;
  const isBuiltin = f.provider === "searxng-builtin";
  const builtinMissing = isBuiltin && !builtinAvailable;
  const providers = builtinAvailable ? [PROVIDERS[0]!, BUILTIN, ...PROVIDERS.slice(1)] : isBuiltin ? [...PROVIDERS, BUILTIN_MISSING] : PROVIDERS;
  const needsKey = f.provider === "brave" || f.provider === "tavily";
  const isSearx = f.provider === "searxng";
  const keyMissing = needsKey && f.apiKey.trim() === "";
  const baseUrlError = isSearx ? (f.baseUrl.trim() === "" ? "Bitte die Adresse der SearXNG-Instanz angeben" : !isHttpUrl(f.baseUrl) ? "Bitte eine vollständige URL mit http:// oder https:// angeben" : undefined) : undefined;
  const ipError = isSearx ? hostIpError(f.hostIp) : undefined;
  const langError = f.language.trim() !== "" && !/^[a-z]{2}$/i.test(f.language.trim()) ? "Bitte einen zweistelligen Sprachcode angeben, z. B. de" : undefined;
  const allowedError = domainsError(allowedText);
  const blockedError = domainsError(blockedText);
  const portsErr = portsError(portsText);
  const networksErr = networksError(networksText);
  const proxyErr = proxyUrlError(f.proxyUrl);
  const uaError = f.userAgent.trim() === "" ? "Bitte einen User-Agent angeben" : f.userAgent.length > 300 ? "Höchstens 300 Zeichen" : undefined;
  const numbersInvalid = [
    [f.maxResults, 1, 20],
    [f.fetchTimeoutSeconds, 1, 60],
    [f.fetchMaxKb, 16, 20480],
    [f.fetchMaxChars, 1000, 100000],
  ].some(([v, min, max]) => !Number.isInteger(v) || v! < min! || v! > max!);
  const canSave = !builtinMissing && !keyMissing && !baseUrlError && !ipError && !langError && !allowedError && !blockedError && !portsErr && !networksErr && !proxyErr && !uaError && !numbersInvalid;
  const canSearch = canSave && f.provider !== "" && query.trim() !== "";
  const canFetch = !allowedError && !blockedError && !uaError && !numbersInvalid && isHttpUrl(testUrl);

  const payload = (): WebSettings => ({
    ...f,
    apiKey: f.provider ? f.apiKey : "",
    baseUrl: isSearx ? f.baseUrl.trim() : "",
    hostIp: isSearx ? f.hostIp.trim() : "",
    ignoreTlsErrors: isSearx ? f.ignoreTlsErrors : false,
    language: f.language.trim().toLowerCase(),
    userAgent: f.userAgent.trim(),
    allowedDomains: parseDomains(allowedText),
    blockedDomains: parseDomains(blockedText),
    allowedPorts: parsePorts(portsText).map(Number),
    blockedNetworks: parseDomains(networksText),
    proxyUrl: f.proxyUrl.trim(),
    proxyUsername: f.proxyUrl.trim() ? f.proxyUsername.trim() : "",
    proxyPassword: f.proxyUrl.trim() && f.proxyUsername.trim() ? f.proxyPassword : "",
  });

  const save = async () => {
    setSaving(true);
    setSaveError(undefined);
    try {
      const body = await api.put<{ settings?: Settings } | undefined>("/settings/web", payload());
      if (body?.settings) {
        qc.setQueryData(["settings"], body.settings);
        load(body.settings.web);
      } else {
        await qc.invalidateQueries({ queryKey: ["settings"] });
        setForm(undefined);
      }
      toast.success("Einstellungen gespeichert");
    } catch (err) {
      // Validierungsfehler des Servers (zod) direkt am Formular zeigen
      setSaveError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const runSearch = async () => {
    setSearching(true);
    setSearchError(undefined);
    setSearch(undefined);
    try {
      setSearch(await api.post<WebSearchTestResult>("/settings/web/test", { settings: payload(), query: query.trim() }));
    } catch (err) {
      setSearchError(errorMessage(err));
    } finally {
      setSearching(false);
    }
  };

  const runFetch = async () => {
    setFetching(true);
    setFetchError(undefined);
    setFetched(undefined);
    try {
      // Der Testabruf nutzt die gespeicherten Einstellungen (Zeitlimit, Domainlisten, interne Netze)
      setFetched(await api.post<WebFetchTestResult>("/settings/web/fetch-test", { url: testUrl.trim() }));
    } catch (err) {
      setFetchError(errorMessage(err));
    } finally {
      setFetching(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Internet"
        description="Agenten können im Internet recherchieren (Tool web_search) und Webseiten lesen (Tool web_fetch). Hier richtest du beides für alle Agenten ein. Eingeschaltet wird es pro Agent im Agenten-Formular – standardmäßig hat kein Agent Internetzugriff."
      />

      <Section title="Websuche" description="Ein Suchanbieter liefert die Treffer (Titel, Adresse, Auszug). Ohne Anbieter ist die Websuche für alle Agenten aus.">
        <div className="grid gap-4 md:grid-cols-2">
          <SelectField label="Anbieter" value={f.provider} onChange={(provider) => provider !== f.provider && set({ provider: provider as WebSettings["provider"], apiKey: "", hostIp: "", ignoreTlsErrors: false })} options={providers} />
          {needsKey && (
            <SecretField
              label="API-Schlüssel"
              mask={SECRET_MASK}
              value={f.apiKey}
              onChange={(apiKey) => set({ apiKey })}
              isRequired
              error={keyMissing ? "Für diesen Anbieter ist ein API-Schlüssel nötig" : undefined}
            />
          )}
          {isSearx && (
            <>
              <Field
                label="Adresse der Instanz"
                value={f.baseUrl}
                onChange={(baseUrl) => set({ baseUrl })}
                placeholder="http://searxng:8080"
                isRequired
                error={baseUrlError}
                description={
                  <>
                    Die Instanz muss das JSON-Format erlauben (<code>search.formats</code> in der SearXNG-Konfiguration).
                  </>
                }
              />
              <SecretField label="API-Schlüssel (optional)" mask={SECRET_MASK} value={f.apiKey} onChange={(apiKey) => set({ apiKey })} placeholder="leer lassen, wenn nicht nötig" />
            </>
          )}
        </div>
        {builtinMissing && (
          <div className="mt-4">
            <Hint tone="warning">
              Das inkludierte SearXNG ist auf diesem Server nicht (mehr) installiert. Entweder auf dem Server <code>./setup.sh --searxng</code> ausführen oder einen anderen Anbieter wählen.
            </Hint>
          </div>
        )}

        {f.provider && (
          <>
            {isSearx && (
              <div className="mt-4">
                <ConnectionOptions value={{ hostIp: f.hostIp, ignoreTlsErrors: f.ignoreTlsErrors }} onChange={set} url={f.baseUrl} />
              </div>
            )}
            <div className="mt-4 grid gap-4 md:grid-cols-3">
              <NumberInput label="Treffer pro Suche" value={f.maxResults} onChange={(maxResults) => set({ maxResults })} min={1} max={20} integer description="Der Agent kann pro Suche weniger anfordern." />
              <Field label="Sprache" value={f.language} onChange={(language) => set({ language })} placeholder="de" error={langError} description="Zweibuchstabiger Sprachcode (ISO 639-1). Leer = egal." />
              <SelectField label="SafeSearch" value={f.safeSearch} onChange={(safeSearch) => set({ safeSearch: safeSearch as WebSettings["safeSearch"] })} options={SAFE_SEARCH} description="Filter für anstößige Treffer." />
            </div>

            <div className="mt-6 border-t border-border pt-4">
              <div className="mb-2 text-sm font-medium">Testsuche</div>
              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-64 flex-1">
                  <Field label="Suchbegriff" value={query} onChange={setQuery} placeholder="z. B. Wetter Berlin morgen" />
                </div>
                <Button variant="secondary" onPress={runSearch} isPending={searching} isDisabled={!canSearch}>
                  <Search className="size-4" /> Testsuche
                </Button>
              </div>
              <p className="mt-2 text-xs text-muted">Nutzt die Angaben aus dem Formular, auch ungespeicherte. Es wird nichts gespeichert.</p>
              {searchError && (
                <div className="mt-4">
                  <ErrorBox error={searchError} />
                </div>
              )}
              {search && !search.ok && (
                <div className="mt-4">
                  <Hint tone="warning">{search.error ?? "Die Suche ist fehlgeschlagen."}</Hint>
                </div>
              )}
              {search?.ok && (
                <div className="mt-4">
                  {search.results?.length ? (
                    <ol className="flex flex-col gap-3 text-sm">
                      {search.results.map((r, i) => (
                        <li key={`${r.url}-${i}`} className="rounded-lg border border-border px-4 py-3">
                          <a href={r.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 font-medium text-accent hover:underline">
                            <span className="break-words">{r.title || r.url}</span>
                            <ExternalLink className="size-3.5 shrink-0" aria-hidden />
                          </a>
                          <div className="break-all text-xs text-muted">
                            {r.url}
                            {r.published ? ` · ${r.published}` : ""}
                          </div>
                          {r.snippet && <p className="mt-1 break-words">{r.snippet}</p>}
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <Hint>Die Suche funktioniert, hat aber keine Treffer geliefert. Beachte, dass gesperrte und nicht erlaubte Domains herausgefiltert werden.</Hint>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </Section>

      <Section title="Webseiten abrufen" description="Agenten können Adressen aufrufen, z. B. Treffer der Suche oder Links aus dem Gespräch, und bekommen den lesbaren Text der Seite.">
        <SwitchField
          label="Abruf von Webseiten erlauben"
          description="Aus: Kein Agent bekommt das Tool web_fetch, auch wenn es im Agenten-Formular eingeschaltet ist."
          isSelected={f.fetchEnabled}
          onChange={(fetchEnabled) => set({ fetchEnabled })}
        />

        <div className="mt-4 grid gap-4 md:grid-cols-3">
          <NumberInput label="Zeitlimit (Sekunden)" value={f.fetchTimeoutSeconds} onChange={(fetchTimeoutSeconds) => set({ fetchTimeoutSeconds })} min={1} max={60} integer description="Gilt für den gesamten Abruf." />
          <NumberInput label="Maximale Größe (KB)" value={f.fetchMaxKb} onChange={(fetchMaxKb) => set({ fetchMaxKb })} min={16} max={20480} integer description="Größere Antworten werden abgeschnitten." />
          <NumberInput label="Maximale Zeichen fürs Modell" value={f.fetchMaxChars} onChange={(fetchMaxChars) => set({ fetchMaxChars })} min={1000} max={100000} integer description="Länge des Textes pro Abruf; mehr kostet Kontext." />
        </div>

        <div className="mt-6 flex flex-col gap-3">
          <SwitchField
            label="Interne Netze erlauben"
            description="Erlaubt Abrufe von Adressen im internen Netz (10.x, 192.168.x, localhost, Docker-Netze …). Standard: aus."
            isSelected={f.allowPrivateNetworks}
            onChange={(allowPrivateNetworks) => set({ allowPrivateNetworks })}
          />
          {f.allowPrivateNetworks && (
            <Hint tone="warning">
              <strong>Sicherheitsrisiko (SSRF):</strong> Ein Agent kann dann interne Dienste erreichen – etwa die Datenbank, Verwaltungsoberflächen, andere Container oder Cloud-Metadaten (169.254.169.254) – und deren Inhalte lesen
              oder per Prompt-Injection aus einer Webseite dazu verleitet werden. Aktiviere das nur, wenn du genau weißt, warum, und beschränke die Abrufe mit „Erlaubte Domains“.
            </Hint>
          )}
        </div>

        <div className="mt-6 grid gap-4 md:grid-cols-2">
          <TextAreaField
            label="Erlaubte Domains"
            value={allowedText}
            onChange={setAllowedText}
            rows={5}
            placeholder={"example.com\nwikipedia.org"}
            description="Eine Domain pro Zeile. Leer = alle öffentlichen Seiten. Sonst nur diese – inklusive Subdomains. „*.example.com“ gilt nur für Subdomains. Filtert auch die Suchtreffer."
          />
          <TextAreaField
            label="Gesperrte Domains"
            value={blockedText}
            onChange={setBlockedText}
            rows={5}
            placeholder={"example.org"}
            description="Eine Domain pro Zeile. Diese Domains (inklusive Subdomains) werden nie abgerufen und aus den Suchtreffern entfernt."
          />
        </div>
        {(allowedError || blockedError) && <p className="mt-2 text-sm text-danger">{allowedError ?? blockedError}</p>}

        <div className="mt-6 grid gap-4 md:grid-cols-2">
          <div>
            <Field
              label="Erlaubte Ports"
              value={portsText}
              onChange={setPortsText}
              placeholder="80, 443, 8080, 8443"
              error={portsErr}
              description="Durch Komma getrennt. Leer = alle Ports. Andere Ports (z. B. Verwaltungsoberflächen) werden nie abgerufen."
            />
          </div>
          <TextAreaField
            label="Gesperrte Netze"
            value={networksText}
            onChange={setNetworksText}
            rows={3}
            placeholder={"203.0.113.7\n198.51.100.0/24"}
            description="Eine IP oder ein Netz (CIDR) pro Zeile – immer gesperrt, auch wenn interne Netze erlaubt sind. Trage hier die öffentliche IP dieses Servers und intern genutzte öffentliche Adressbereiche ein."
          />
        </div>
        {networksErr && <p className="mt-2 text-sm text-danger">{networksErr}</p>}

        <div className="mt-4">
          <Field label="User-Agent" value={f.userAgent} onChange={(userAgent) => set({ userAgent })} error={uaError} description="Kennung, mit der sich AgentHelper bei den Webseiten meldet." />
        </div>

        <div className="mt-6 border-t border-border pt-4">
          <div className="mb-2 text-sm font-medium">Testabruf</div>
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-64 flex-1">
              <Field label="Adresse" value={testUrl} onChange={setTestUrl} placeholder="https://de.wikipedia.org/wiki/Berlin" type="url" />
            </div>
            <Button variant="secondary" onPress={runFetch} isPending={fetching} isDisabled={!canFetch}>
              <Globe className="size-4" /> Testabruf
            </Button>
          </div>
          <p className="mt-2 text-xs text-muted">Der Testabruf nutzt die gespeicherten Einstellungen. Speichere Änderungen an Limits, Domains oder internen Netzen also zuerst.</p>
          {fetchError && (
            <div className="mt-4">
              <ErrorBox error={fetchError} />
            </div>
          )}
          {fetched && !fetched.ok && (
            <div className="mt-4">
              <Hint tone="warning">{fetched.error ?? "Der Abruf ist fehlgeschlagen."}</Hint>
            </div>
          )}
          {fetched?.ok && (
            <div className="mt-4 rounded-lg border border-border px-4 py-3 text-sm">
              <div className="font-medium break-words">{fetched.title || "(ohne Titel)"}</div>
              <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
                {fetched.status !== undefined && (
                  <>
                    <dt className="text-muted">Status</dt>
                    <dd>HTTP {fetched.status}</dd>
                  </>
                )}
                {fetched.finalUrl && (
                  <>
                    <dt className="text-muted">Endgültige Adresse</dt>
                    <dd className="break-all">{fetched.finalUrl}</dd>
                  </>
                )}
                {fetched.chars !== undefined && (
                  <>
                    <dt className="text-muted">Text</dt>
                    <dd>{fetched.chars.toLocaleString("de-DE")} Zeichen</dd>
                  </>
                )}
              </dl>
              {fetched.excerpt && (
                <>
                  <div className="mt-3 text-xs text-muted">Auszug</div>
                  <p className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded bg-surface-secondary px-3 py-2">{fetched.excerpt}</p>
                </>
              )}
            </div>
          )}
        </div>
      </Section>

      <Section title="Proxy" description="Nur nötig, wenn der Server nicht direkt ins Internet darf. Gilt für den Abruf von Webseiten und die Suche bei Brave und Tavily (nicht für SearXNG).">
        <div className="grid gap-4 md:grid-cols-3">
          <Field label="Proxy-Adresse" value={f.proxyUrl} onChange={(proxyUrl) => set({ proxyUrl, ...(f.proxyPassword === SECRET_MASK ? { proxyPassword: "" } : {}) })} placeholder="http://proxy.firma.de:3128" error={proxyErr} description="Leer = direkte Verbindung." />
          <Field label="Benutzername (optional)" value={f.proxyUsername} onChange={(proxyUsername) => set({ proxyUsername, ...(f.proxyPassword === SECRET_MASK ? { proxyPassword: "" } : {}) })} />
          <SecretField label="Passwort" mask={SECRET_MASK} value={f.proxyPassword} onChange={(proxyPassword) => set({ proxyPassword })} />
        </div>
        <p className="mt-2 text-xs text-muted">Der Server prüft jede Zieladresse weiterhin selbst und lässt den Proxy nur zur geprüften IP verbinden (CONNECT). Der Proxy muss CONNECT auch für Port 80 erlauben.</p>
      </Section>

      {saveError && (
        <div className="mb-4">
          <ErrorBox error={saveError} />
        </div>
      )}
      <div className="flex justify-end">
        <Button variant="primary" onPress={save} isPending={saving} isDisabled={!canSave}>
          Speichern
        </Button>
      </div>
    </>
  );
}
