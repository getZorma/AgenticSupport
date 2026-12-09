import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Chip } from "@heroui/react";
import { CheckCircle2, CircleAlert, LogIn, PlugZap, XCircle } from "lucide-react";
import { api, SECRET_MASK, type M365Input, type M365LoginTest, type M365Settings, type M365TestResult } from "../api.ts";
import { CopyButton, ErrorBox, Field, Hint, Loading, SecretField, Section, SwitchField, withToast } from "../ui.tsx";

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Delegierte Berechtigungen, die die Anmeldung braucht. */
const LOGIN_SCOPES = ["openid", "profile", "email", "User.Read"];

const toInput = (m: M365Settings): M365Input => ({
  tenantId: m.tenantId,
  clientId: m.clientId,
  clientSecret: m.clientSecret,
  loginEnabled: m.loginEnabled,
  dashboardUrl: m.dashboardUrl,
});

export function M365Section() {
  const q = useQuery({ queryKey: ["m365"], queryFn: () => api.get<M365Settings>("/settings/m365") });
  if (q.isPending) return <Loading />;
  if (q.isError) return <ErrorBox error={q.error} />;
  return <M365Form key={JSON.stringify(toInput(q.data))} data={q.data} />;
}

function M365Form({ data }: { data: M365Settings }) {
  const qc = useQueryClient();
  const ref = useRef<HTMLDivElement>(null);
  const [form, setForm] = useState<M365Input>(toInput(data));
  const [busy, setBusy] = useState<"save" | "test">();
  const [test, setTest] = useState<M365TestResult>();
  const [loginTest, setLoginTest] = useState<M365LoginTest>();
  const [params, setParams] = useSearchParams();
  const set = (patch: Partial<M365Input>) => setForm({ ...form, ...patch });

  // Rücksprung von der Test-Anmeldung: Ergebnis abholen und die Sektion zeigen
  const testId = params.get("m365test");
  useEffect(() => {
    if (!testId) return;
    const message = params.get("message");
    setParams({}, { replace: true });
    ref.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    if (testId === "error") {
      setLoginTest({ ok: false, error: message ?? "Unbekannter Fehler" });
      return;
    }
    api
      .get<M365LoginTest>(`/settings/m365/login-test/${encodeURIComponent(testId)}`)
      .then(setLoginTest)
      .catch((err: unknown) => setLoginTest({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  }, [testId, params, setParams]);

  const dashboardUrl = form.dashboardUrl.trim().replace(/\/+$/, "");
  const errors = {
    tenantId: form.tenantId.trim() && !GUID_RE.test(form.tenantId.trim()) ? "Erwartet wird eine GUID (xxxxxxxx-xxxx-…)" : undefined,
    clientId: form.clientId.trim() && !GUID_RE.test(form.clientId.trim()) ? "Erwartet wird eine GUID (xxxxxxxx-xxxx-…)" : undefined,
    dashboardUrl: dashboardUrl && !/^https?:\/\/[^/\s]+$/.test(dashboardUrl) ? "Nur Schema und Host, z. B. https://agenthelper.firma.de" : undefined,
  };
  const complete = Boolean(form.tenantId.trim() && form.clientId.trim() && form.clientSecret);
  const invalid = Object.values(errors).some(Boolean) || (form.loginEnabled && !complete);
  const dirty = JSON.stringify(form) !== JSON.stringify(toInput(data));
  const redirectUri = dashboardUrl && !errors.dashboardUrl ? `${dashboardUrl}/api/v1/auth/m365/callback` : data.dashboardUrl ? data.redirectUri : `${window.location.origin}/api/v1/auth/m365/callback`;
  const payload = { ...form, tenantId: form.tenantId.trim(), clientId: form.clientId.trim(), dashboardUrl };

  const save = async () => {
    setBusy("save");
    const res = await withToast(() => api.put<M365Settings>("/settings/m365", payload), "Microsoft 365 gespeichert");
    setBusy(undefined);
    if (res) {
      qc.setQueryData(["m365"], res);
      void qc.invalidateQueries({ queryKey: ["auth"] });
      void qc.invalidateQueries({ queryKey: ["channels"] });
    }
  };

  const runTest = async () => {
    setBusy("test");
    setTest(undefined);
    const res = await withToast(() => api.post<M365TestResult>("/settings/m365/test", { tenantId: payload.tenantId, clientId: payload.clientId, clientSecret: payload.clientSecret }));
    setBusy(undefined);
    if (res) setTest(res);
  };

  return (
    <div ref={ref} className="scroll-mt-6">
      <Section
        title="Microsoft 365"
        description="Eine App-Registrierung in Entra ID für den Teams-Kanal und die Anmeldung am Dashboard. Beides lässt sich unabhängig voneinander ein- und ausschalten."
        actions={
          <Chip size="sm" variant="soft" color={data.configured ? "success" : "default"}>
            {data.configured ? "Eingerichtet" : "Nicht eingerichtet"}
          </Chip>
        }
      >
        <div className="grid gap-4 md:grid-cols-3">
          <Field label="Verzeichnis-ID (Tenant-ID)" value={form.tenantId} onChange={(tenantId) => set({ tenantId })} error={errors.tenantId} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
          <Field label="Anwendungs-ID (Client-ID)" value={form.clientId} onChange={(clientId) => set({ clientId })} error={errors.clientId} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
          <SecretField label="Client-Secret (Wert)" mask={SECRET_MASK} value={form.clientSecret} onChange={(clientSecret) => set({ clientSecret })} />
        </div>

        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <Field
            label="Adresse des Dashboards (optional)"
            value={form.dashboardUrl}
            onChange={(v) => set({ dashboardUrl: v })}
            placeholder={window.location.origin}
            error={errors.dashboardUrl}
            description="Unter dieser Adresse öffnen Admins das Dashboard. Leer = die Adresse, über die es gerade aufgerufen wird."
          />
          <div className="flex flex-col gap-1">
            <span className="text-sm font-medium text-foreground">Redirect-URI für die App-Registrierung</span>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-lg bg-surface-secondary px-3 py-2 text-sm">{redirectUri}</code>
              <CopyButton text={redirectUri} />
            </div>
            <span className="text-xs text-muted">Unter Authentifizierung › Plattform „Web“ eintragen. Nur für die Anmeldung nötig.</span>
          </div>
        </div>

        <div className="mt-6 border-t border-border pt-4">
          <h3 className="mb-3 text-sm font-medium text-foreground">Verwendung</h3>
          <div className="flex flex-col gap-4">
            <SwitchField
              label="Anmeldung mit Microsoft"
              description={
                <>
                  Admins melden sich mit ihrem Microsoft-Konto am Dashboard an. Zugeordnet wird über die E-Mail-Adresse des Admin-Kontos (unter Nutzer &amp; Gruppen), danach fest über die
                  Microsoft-Objekt-ID. Die Anmeldung mit Passwort bleibt als Notzugang erhalten.
                  {data.linkedAdmins > 0 && ` Bisher verknüpft: ${data.linkedAdmins} Admin${data.linkedAdmins === 1 ? "" : "s"}.`}
                </>
              }
              isSelected={form.loginEnabled}
              onChange={(loginEnabled) => set({ loginEnabled })}
            />
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border px-4 py-3">
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">Teams-Kanal</div>
                <div className="text-sm text-muted">Der Bot nutzt diese App-Registrierung. Ein- und ausschalten unter Kanäle.</div>
              </div>
              <div className="flex items-center gap-2">
                <Chip size="sm" variant="soft" color={data.teamsEnabled ? "success" : "default"}>
                  {data.teamsEnabled ? "Aktiv" : "Aus"}
                </Chip>
                <Link className="text-sm text-accent" to="/kanaele">
                  Zu den Kanälen
                </Link>
              </div>
            </div>
          </div>
          {form.loginEnabled && !complete && <div className="mt-3"><Hint tone="warning">Für die Anmeldung bitte Tenant-ID, Client-ID und Secret eintragen.</Hint></div>}
          {form.loginEnabled && !data.loginActive && complete && !dirty && <div className="mt-3"><Hint tone="warning">Die Anmeldung ist noch nicht aktiv.</Hint></div>}
        </div>

        <details className="mt-6 rounded-xl border border-border bg-surface-secondary px-4 py-3 text-sm">
          <summary className="cursor-pointer font-medium text-foreground">Schritt für Schritt einrichten</summary>
          <ol className="mt-3 list-decimal space-y-2 pl-5 text-muted">
            <li>
              <strong>Entra ID › App-Registrierungen › Neue Registrierung:</strong> Kontotyp „Nur Konten in diesem Organisationsverzeichnis“ (Single Tenant). Als Redirect-URI Plattform „Web“ und die Adresse oben eintragen.
            </li>
            <li>Anwendungs-ID und Verzeichnis-ID aus der Übersicht hier eintragen.</li>
            <li>
              <strong>Zertifikate &amp; Geheimnisse › Neuer geheimer Clientschlüssel:</strong> den <em>Wert</em> kopieren (nicht die Secret-ID) und hier einfügen. Ablaufdatum notieren – danach funktionieren Teams und Anmeldung nicht mehr.
            </li>
            <li>
              <strong>API-Berechtigungen:</strong> Microsoft Graph › Delegiert: <code>openid</code>, <code>profile</code>, <code>email</code>, <code>User.Read</code>. Danach „Administratorzustimmung erteilen“, damit niemand einzeln zustimmen muss.
            </li>
            <li>Speichern, „Verbindung testen“ und – vor dem Einschalten der Anmeldung – „Anmeldung testen“.</li>
            <li>Für Teams zusätzlich einen Azure Bot mit dieser App-ID anlegen (siehe Kanäle › Microsoft Teams).</li>
          </ol>
        </details>

        {test && <TestResult result={test} />}
        {loginTest && <LoginTestResult result={loginTest} />}

        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onPress={runTest} isPending={busy === "test"} isDisabled={!complete || !!errors.tenantId || !!errors.clientId}>
            <PlugZap className="size-4" /> Verbindung testen
          </Button>
          <Button
            variant="secondary"
            isDisabled={!data.configured || dirty}
            onPress={() => window.location.assign("/api/v1/auth/m365/start?mode=test")}
          >
            <LogIn className="size-4" /> Anmeldung testen
          </Button>
          <Button variant="primary" onPress={save} isPending={busy === "save"} isDisabled={invalid}>
            Speichern
          </Button>
        </div>
        {dirty && data.configured && <p className="mt-2 text-right text-xs text-muted">„Anmeldung testen“ nutzt die gespeicherten Werte – erst speichern.</p>}
      </Section>
    </div>
  );
}

function CheckRow({ ok, warn, title, children }: { ok: boolean; warn?: boolean; title: string; children?: ReactNode }) {
  const Icon = ok ? CheckCircle2 : warn ? CircleAlert : XCircle;
  const color = ok ? "text-success" : warn ? "text-warning" : "text-danger";
  return (
    <li className="flex gap-3">
      <Icon className={`mt-0.5 size-4 shrink-0 ${color}`} aria-hidden />
      <div className="min-w-0">
        <div className="text-sm font-medium text-foreground">{title}</div>
        {children && <div className="text-sm text-muted">{children}</div>}
      </div>
    </li>
  );
}

function PermissionChips({ items, required = [] }: { items: string[]; required?: string[] }) {
  const missing = required.filter((r) => !items.some((i) => i.toLowerCase() === r.toLowerCase()));
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {items.map((p) => (
        <Chip key={p} size="sm" variant="soft" color={required.some((r) => r.toLowerCase() === p.toLowerCase()) ? "success" : "default"}>
          {p}
        </Chip>
      ))}
      {missing.map((p) => (
        <Chip key={p} size="sm" variant="soft" color="danger">
          {p} fehlt
        </Chip>
      ))}
    </div>
  );
}

function TestResult({ result }: { result: M365TestResult }) {
  return (
    <div className="mt-6 rounded-xl border border-border px-4 py-3">
      <h3 className="mb-3 text-sm font-medium text-foreground">Ergebnis: Verbindung</h3>
      <ul className="flex flex-col gap-3">
        <CheckRow ok={result.credentials.ok} title="Tenant, App-ID und Secret">
          {result.credentials.ok ? `Microsoft hat ein Token ausgestellt${result.credentials.appName ? ` für „${result.credentials.appName}“` : ""}.` : result.credentials.error}
        </CheckRow>
        <CheckRow ok={result.botFramework.ok} title="Bot Framework (für Teams)">
          {result.botFramework.ok ? "Token für den Bot Framework erhalten. Ob der Azure Bot existiert, zeigt der Status unter Kanäle." : result.botFramework.error}
        </CheckRow>
        {result.credentials.ok && (
          <CheckRow ok title="Anwendungsberechtigungen (Microsoft Graph)">
            {result.applicationPermissions.length === 0 ? (
              "Keine erteilt – für Teams und die Anmeldung auch nicht nötig."
            ) : (
              <>
                Mit Administratorzustimmung erteilt:
                <PermissionChips items={result.applicationPermissions} />
              </>
            )}
          </CheckRow>
        )}
      </ul>
      <p className="mt-3 text-xs text-muted">Delegierte Berechtigungen für die Anmeldung lassen sich nur mit einem echten Konto prüfen – dafür „Anmeldung testen“.</p>
    </div>
  );
}

function LoginTestResult({ result }: { result: M365LoginTest }) {
  if (!result.ok) {
    return (
      <div className="mt-6 rounded-xl border border-border px-4 py-3">
        <h3 className="mb-3 text-sm font-medium text-foreground">Ergebnis: Test-Anmeldung</h3>
        <ul className="flex flex-col gap-3">
          <CheckRow ok={false} title="Anmeldung fehlgeschlagen">{result.error}</CheckRow>
        </ul>
      </div>
    );
  }
  const scopes = result.delegatedPermissions ?? [];
  const missing = LOGIN_SCOPES.filter((r) => !scopes.some((s) => s.toLowerCase() === r.toLowerCase()));
  return (
    <div className="mt-6 rounded-xl border border-border px-4 py-3">
      <h3 className="mb-3 text-sm font-medium text-foreground">Ergebnis: Test-Anmeldung</h3>
      <ul className="flex flex-col gap-3">
        <CheckRow ok title="Anmeldung und ID-Token">
          Angemeldet als {result.name ?? "unbekannt"}
          {result.emails?.length ? ` (${result.emails.join(", ")})` : ""}. Signatur, Tenant und App geprüft.
        </CheckRow>
        <CheckRow ok={missing.length === 0} warn={scopes.length > 0 && missing.length > 0} title="Delegierte Berechtigungen">
          {scopes.length === 0 ? "Das Zugriffstoken enthält keine lesbaren Berechtigungen." : <PermissionChips items={scopes} required={LOGIN_SCOPES} />}
        </CheckRow>
        <CheckRow ok={!!result.graphMe?.ok} title="Microsoft Graph (/me)">
          {result.graphMe?.ok ? `Profil gelesen: ${result.graphMe.userPrincipalName ?? ""}${result.graphMe.mail ? ` · ${result.graphMe.mail}` : ""}` : result.graphMe?.error}
        </CheckRow>
        <CheckRow ok={!!result.matchedAccount} warn={!result.matchedAccount} title="Admin-Konto">
          {result.matchedAccount
            ? `Wird als ${result.matchedAccount.displayName}${result.matchedAccount.email ? ` (${result.matchedAccount.email})` : ""} angemeldet.`
            : "Kein passendes Admin-Konto – die Anmeldung würde abgelehnt. Unter Nutzer & Gruppen ein Admin-Konto mit dieser E-Mail-Adresse anlegen."}
        </CheckRow>
      </ul>
    </div>
  );
}
