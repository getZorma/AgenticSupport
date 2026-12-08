import { useState, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Card } from "@heroui/react";
import { api, errorMessage, type Me } from "../api.ts";
import { ErrorBox, Field } from "../ui.tsx";

function AuthCard({ title, description, children }: { title: string; description: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-full items-center justify-center bg-background p-6">
      <Card className="w-full max-w-md">
        <Card.Header>
          <div className="mb-3 flex size-10 items-center justify-center rounded-xl bg-accent font-bold text-accent-foreground">Z</div>
          <Card.Title className="text-xl">{title}</Card.Title>
          <Card.Description>{description}</Card.Description>
        </Card.Header>
        <Card.Content>{children}</Card.Content>
      </Card>
    </div>
  );
}

export function LoginPage() {
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.post<Me>("/auth/login", { email: email.trim(), password });
      await qc.invalidateQueries({ queryKey: ["auth"] });
    } catch (err) {
      setError((err as { status?: number }).status === 401 ? new Error("E-Mail oder Passwort stimmt nicht.") : err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthCard title="Anmelden" description="Melde dich mit deinem Admin-Konto an.">
      <form className="flex flex-col gap-4" onSubmit={submit}>
        <Field label="E-Mail" type="email" value={email} onChange={setEmail} isRequired autoFocus autoComplete="username" />
        <Field label="Passwort" type="password" value={password} onChange={setPassword} isRequired autoComplete="current-password" />
        {error !== undefined && <ErrorBox error={error} />}
        <Button type="submit" variant="primary" isPending={busy} fullWidth>
          Anmelden
        </Button>
      </form>
    </AuthCard>
  );
}

export function SetupPage() {
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const [setupCode, setSetupCode] = useState(params.get("code") ?? "");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const pwError = password && password.length < 10 ? "Mindestens 10 Zeichen" : undefined;
  const pw2Error = password2 && password2 !== password ? "Passwörter stimmen nicht überein" : undefined;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pwError || pw2Error || !password) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.post<Me>("/auth/setup", { setupCode: setupCode.trim(), displayName: displayName.trim(), email: email.trim(), password });
      window.history.replaceState(null, "", "/");
      await qc.invalidateQueries({ queryKey: ["auth"] });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthCard
      title="Willkommen bei Zorma"
      description="Lege das erste Admin-Konto an. Den Einrichtungs-Code zeigt das Installationsskript am Ende an (oder: docker compose logs server)."
    >
      <form className="flex flex-col gap-4" onSubmit={submit}>
        <Field label="Einrichtungs-Code" value={setupCode} onChange={setSetupCode} isRequired autoFocus={!setupCode} />
        <Field label="Dein Name" value={displayName} onChange={setDisplayName} isRequired autoFocus={!!setupCode} placeholder="z. B. Alex Schmidt" />
        <Field label="E-Mail" type="email" value={email} onChange={setEmail} isRequired autoComplete="username" />
        <Field label="Passwort" type="password" value={password} onChange={setPassword} isRequired error={pwError} autoComplete="new-password" />
        <Field label="Passwort wiederholen" type="password" value={password2} onChange={setPassword2} isRequired error={pw2Error} autoComplete="new-password" />
        {error && <ErrorBox error={error} />}
        <Button type="submit" variant="primary" isPending={busy} fullWidth>
          Konto anlegen und loslegen
        </Button>
      </form>
    </AuthCard>
  );
}
