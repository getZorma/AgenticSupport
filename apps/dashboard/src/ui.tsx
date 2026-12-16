// Schlanke Wrapper um HeroUI v3, damit die Seiten kompakt bleiben.
import { useState, type ReactNode } from "react";
import {
  AlertDialog,
  Button,
  Card,
  ComboBox,
  Description,
  FieldError,
  Input,
  Label,
  ListBox,
  Modal,
  Select,
  Spinner,
  Switch,
  TextArea,
  TextField,
  toast,
  type Key,
} from "@heroui/react";
import { Check, Copy, Inbox } from "lucide-react";
import { errorMessage, type ChannelState } from "./api.ts";

// ---- Layout --------------------------------------------------------------------

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-[28px] leading-[1.15] font-medium text-foreground">{title}</h1>
        {description && <p className="mt-2 max-w-2xl text-sm text-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Section({ title, description, actions, children }: { title: string; description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <Card className="mb-6">
      <Card.Header className="flex flex-row flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <Card.Title>{title}</Card.Title>
          {description && <Card.Description>{description}</Card.Description>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </Card.Header>
      <Card.Content>{children}</Card.Content>
    </Card>
  );
}

export function EmptyHint({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border px-6 py-10 text-center">
      <Inbox className="size-6 text-muted" strokeWidth={1.5} aria-hidden />
      <p className="font-medium text-foreground">{title}</p>
      {children && <p className="max-w-md text-sm text-muted">{children}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function Loading({ label = "Lädt" }: { label?: string }) {
  return (
    <div className="flex items-center gap-3 py-10 text-sm text-muted">
      <Spinner size="sm" /> {label}
    </div>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  return <div className="rounded-xl border border-danger/30 bg-danger/5 px-4 py-3 text-sm text-danger">{errorMessage(error)}</div>;
}

export function Hint({ children, tone = "default" }: { children: ReactNode; tone?: "default" | "warning" | "success" }) {
  const cls =
    tone === "warning"
      ? "border-warning/30 bg-warning/10 text-foreground"
      : tone === "success"
        ? "border-success/30 bg-success/10 text-foreground"
        : "border-border bg-surface-secondary text-muted";
  return <div className={`rounded-xl border px-4 py-3 text-sm ${cls}`}>{children}</div>;
}

// ---- Formularfelder ------------------------------------------------------------

type FieldProps = {
  label: string;
  value: string;
  onChange: (v: string) => void;
  description?: ReactNode;
  placeholder?: string;
  type?: "text" | "email" | "password" | "url" | "number";
  isRequired?: boolean;
  isDisabled?: boolean;
  error?: string | undefined;
  className?: string;
  autoFocus?: boolean;
  name?: string;
  autoComplete?: string;
  /** Schrittweite bei type="number", z. B. 0.5 */
  step?: number;
};

export function Field({ label, value, onChange, description, placeholder, type = "text", isRequired, isDisabled, error, className, autoFocus, name, autoComplete, step }: FieldProps) {
  return (
    <TextField
      className={className ?? "w-full"}
      value={value}
      onChange={onChange}
      type={type}
      isRequired={isRequired}
      isDisabled={isDisabled}
      isInvalid={!!error}
      name={name}
      autoFocus={autoFocus}
      autoComplete={autoComplete}
    >
      <Label>{label}</Label>
      <Input className="w-full" placeholder={placeholder} step={step} />
      {description && <Description>{description}</Description>}
      <FieldError>{error}</FieldError>
    </TextField>
  );
}

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6_RE = /^[0-9a-f:.]+$/i;
/** Grobe Prüfung im Browser; genau prüft der Server. */
export const hostIpError = (ip: string): string | undefined => {
  const v = ip.trim();
  if (!v || IPV4_RE.test(v) || (v.includes(":") && IPV6_RE.test(v))) return undefined;
  return "Bitte eine IPv4- oder IPv6-Adresse angeben, z. B. 10.0.5.20";
};

/** Hostname einer URL für die Anzeige, falls sie gültig ist. */
const hostOf = (url: string): string | undefined => {
  try {
    return new URL(url.trim()).hostname || undefined;
  } catch {
    return undefined;
  }
};

export type ConnectionOptionsValue = { hostIp: string; ignoreTlsErrors: boolean };

/**
 * Ausklappbare Verbindungsoptionen für Dienste im internen Netz: feste IP-Adresse („interner DNS“) und
 * „SSL-Fehler ignorieren“. Ist schon etwas gesetzt, startet der Bereich aufgeklappt.
 */
export function ConnectionOptions({ value, onChange, url }: { value: ConnectionOptionsValue; onChange: (patch: Partial<ConnectionOptionsValue>) => void; url: string }) {
  const host = hostOf(url);
  const ip = value.hostIp.trim();
  const [open, setOpen] = useState(() => !!ip || value.ignoreTlsErrors);
  const summary = [ip && `IP ${ip}`, value.ignoreTlsErrors && "SSL-Fehler ignoriert"].filter(Boolean).join(" · ");
  return (
    <details className="rounded-xl border border-border bg-surface-secondary px-4 py-3 text-sm" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer font-medium text-foreground">
        Erweiterte Verbindungsoptionen (optional){summary ? <span className="font-normal text-muted">: {summary}</span> : null}
      </summary>
      <div className="mt-3 flex flex-col gap-4">
        <Field
          label="Interne IP-Adresse"
          value={value.hostIp}
          onChange={(hostIp) => onChange({ hostIp })}
          placeholder="z. B. 10.0.5.20"
          error={hostIpError(value.hostIp)}
          description={
            <>
              Nur nötig, wenn AgentHelper den Namen{host ? <> <code>{host}</code></> : " aus der Adresse"} nicht auflösen kann, etwa bei internen DNS-Namen. AgentHelper verbindet sich dann direkt
              mit dieser IP. Der Name bleibt für HTTPS-Zertifikat und Host-Header erhalten.
            </>
          }
        />
        <SwitchField
          label="SSL-Fehler ignorieren"
          description="Für selbstsignierte oder abgelaufene Zertifikate. Die Verbindung bleibt verschlüsselt, ist aber nicht mehr gegen Mithörer im Netz geschützt. Nur im vertrauenswürdigen internen Netz nutzen."
          isSelected={value.ignoreTlsErrors}
          onChange={(ignoreTlsErrors) => onChange({ ignoreTlsErrors })}
        />
        {value.ignoreTlsErrors && <Hint tone="warning">Das Zertifikat dieses Dienstes wird nicht geprüft.</Hint>}
      </div>
    </details>
  );
}

/** Geheimnis-Feld: Der Platzhalter aus der API wird beim ersten Tippen geleert. */
export function SecretField(props: Omit<FieldProps, "type"> & { mask: string }) {
  const { mask, value, onChange, ...rest } = props;
  return (
    <Field
      {...rest}
      type="password"
      value={value}
      autoComplete="new-password"
      // Beim Ändern des Platzhalters zählt nur das neu Getippte
      onChange={(v) => onChange(value === mask ? v.replaceAll("•", "") : v)}
      description={props.description ?? (value === mask ? "Gespeichert. Zum Ändern neuen Wert eingeben." : undefined)}
    />
  );
}

export function NumberInput({ label, value, onChange, description, min, max, step, integer }: { label: string; value: number; onChange: (v: number) => void; description?: ReactNode; min?: number; max?: number; step?: number; integer?: boolean }) {
  const invalid = Number.isNaN(value) || (integer && !Number.isInteger(value)) || (min !== undefined && value < min) || (max !== undefined && value > max);
  return (
    <Field
      label={label}
      type="number"
      value={Number.isNaN(value) ? "" : String(value)}
      onChange={(v) => onChange(v === "" ? Number.NaN : Number(v))}
      description={description}
      step={step}
      error={invalid ? `Bitte eine${integer ? " ganze" : ""} Zahl${min !== undefined ? ` ab ${min}` : ""}${max !== undefined ? ` bis ${max}` : ""} eingeben` : undefined}
    />
  );
}

export function TextAreaField({ label, value, onChange, description, placeholder, rows = 4 }: { label: string; value: string; onChange: (v: string) => void; description?: ReactNode; placeholder?: string; rows?: number }) {
  return (
    <TextField className="w-full" value={value} onChange={onChange}>
      <Label>{label}</Label>
      <TextArea className="w-full" placeholder={placeholder} rows={rows} />
      {description && <Description>{description}</Description>}
    </TextField>
  );
}

export type Option = { id: string; label: string; description?: string; /** ausgegraut, nicht wählbar */ disabled?: boolean };

export function SelectField({ label, value, onChange, options, description, placeholder = "Bitte wählen", isDisabled, className }: { label: string; value: string | null; onChange: (v: string) => void; options: Option[]; description?: ReactNode; placeholder?: string; isDisabled?: boolean; className?: string }) {
  return (
    <Select className={className ?? "w-full"} placeholder={placeholder} value={value} onChange={(k: Key | null) => k != null && onChange(String(k))} isDisabled={isDisabled}>
      <Label>{label}</Label>
      <Select.Trigger>
        <Select.Value>{({ selectedText, isPlaceholder }) => (isPlaceholder ? placeholder : selectedText)}</Select.Value>
        <Select.Indicator />
      </Select.Trigger>
      {description && <Description>{description}</Description>}
      <Select.Popover>
        <ListBox>
          {options.map((o) => (
            <ListBox.Item key={o.id} id={o.id} textValue={o.label} isDisabled={o.disabled}>
              <div className="flex flex-col">
                <span>{o.label}</span>
                {o.description && <span className="text-xs text-muted">{o.description}</span>}
              </div>
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

export function MultiSelectField({ label, value, onChange, options, description, placeholder = "Keine Auswahl" }: { label: string; value: string[]; onChange: (v: string[]) => void; options: Option[]; description?: ReactNode; placeholder?: string }) {
  return (
    <Select className="w-full" placeholder={placeholder} selectionMode="multiple" value={value} onChange={(keys) => onChange(((keys as Key[] | null) ?? []).map(String))}>
      <Label>{label}</Label>
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      {description && <Description>{description}</Description>}
      <Select.Popover>
        <ListBox selectionMode="multiple">
          {options.map((o) => (
            <ListBox.Item key={o.id} id={o.id} textValue={o.label}>
              {o.label}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

/** Auswahl aus einer Liste mit Freitext (z. B. Modellnamen). */
export function ComboField({ label, value, onChange, options, description, placeholder }: { label: string; value: string; onChange: (v: string) => void; options: string[]; description?: ReactNode; placeholder?: string }) {
  return (
    <ComboBox
      className="w-full"
      allowsCustomValue
      inputValue={value}
      onInputChange={onChange}
      onSelectionChange={(k) => k != null && onChange(String(k))}
      menuTrigger="focus"
      defaultFilter={(text, input) => !input || options.includes(input) || text.toLowerCase().includes(input.toLowerCase())}
    >
      <Label>{label}</Label>
      <ComboBox.InputGroup>
        <Input placeholder={placeholder} />
        <ComboBox.Trigger />
      </ComboBox.InputGroup>
      {description && <Description>{description}</Description>}
      <ComboBox.Popover>
        <ListBox>
          {options.map((m) => (
            <ListBox.Item key={m} id={m} textValue={m}>
              {m}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </ComboBox.Popover>
    </ComboBox>
  );
}

export function SwitchField({ label, description, isSelected, onChange, isDisabled }: { label: string; description?: ReactNode; isSelected: boolean; onChange: (v: boolean) => void; isDisabled?: boolean }) {
  return (
    <Switch isSelected={isSelected} onChange={onChange} isDisabled={isDisabled}>
      <Switch.Control>
        <Switch.Thumb />
      </Switch.Control>
      <Switch.Content>
        <Label>{label}</Label>
        {description && <Description>{description}</Description>}
      </Switch.Content>
    </Switch>
  );
}

// ---- Dialoge -------------------------------------------------------------------

export function Dialog({
  isOpen,
  onOpenChange,
  title,
  children,
  footer,
  size = "md",
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
}) {
  return (
    <Modal.Backdrop isOpen={isOpen} onOpenChange={onOpenChange}>
      <Modal.Container size={size} scroll="inside">
        <Modal.Dialog>
          <Modal.CloseTrigger />
          <Modal.Header>
            <Modal.Heading>{title}</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="flex flex-col gap-4">{children}</Modal.Body>
          {footer && <Modal.Footer>{footer}</Modal.Footer>}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}

/** Button mit Bestätigungsdialog für destruktive Aktionen. */
export function ConfirmButton({
  children,
  title,
  body,
  confirmLabel = "Löschen",
  onConfirm,
  size = "sm",
  variant = "ghost",
  isIconOnly,
  ariaLabel,
}: {
  children: ReactNode;
  title: string;
  body: ReactNode;
  confirmLabel?: string;
  onConfirm: () => Promise<unknown> | void;
  size?: "sm" | "md";
  variant?: "ghost" | "danger" | "danger-soft" | "secondary" | "tertiary";
  isIconOnly?: boolean;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <Button size={size} variant={variant} isIconOnly={isIconOnly} aria-label={ariaLabel} onPress={() => setOpen(true)}>
        {children}
      </Button>
      <AlertDialog.Backdrop isOpen={open} onOpenChange={setOpen}>
        <AlertDialog.Container>
          <AlertDialog.Dialog>
            <AlertDialog.Header>
              <AlertDialog.Icon status="danger" />
              <AlertDialog.Heading>{title}</AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body>{body}</AlertDialog.Body>
            <AlertDialog.Footer>
              <Button variant="tertiary" onPress={() => setOpen(false)}>
                Abbrechen
              </Button>
              <Button
                variant="danger"
                isPending={busy}
                onPress={async () => {
                  setBusy(true);
                  try {
                    await onConfirm();
                    setOpen(false);
                  } catch (err) {
                    toast.danger(errorMessage(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {confirmLabel}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </>
  );
}

// ---- Kleinkram -----------------------------------------------------------------

export function CopyButton({ text, label = "Kopieren" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size="sm"
      variant="secondary"
      onPress={async () => {
        await navigator.clipboard.writeText(text).catch(() => toast.warning("Kopieren nicht möglich – bitte manuell markieren."));
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? <Check className="size-4" /> : <Copy className="size-4" />}
      {done ? "Kopiert" : label}
    </Button>
  );
}

type Tone = "neutral" | "success" | "warning" | "danger";
const DOT: Record<Tone, string> = { neutral: "bg-muted/50", success: "bg-success", warning: "bg-warning", danger: "bg-danger" };

/** Kleiner Statuspunkt mit Text, das Erkennungszeichen für Zustände (Kanal, KI, Dokument, Anfrage). */
export function StatusDot({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap text-sm text-foreground">
      <span className={`size-2 shrink-0 rounded-full ${DOT[tone]}`} aria-hidden />
      {children}
    </span>
  );
}

const STATE_DOT: Record<ChannelState, { tone: Tone; label: string }> = {
  off: { tone: "neutral", label: "Aus" },
  starting: { tone: "warning", label: "Verbindet" },
  running: { tone: "success", label: "Verbunden" },
  error: { tone: "danger", label: "Fehler" },
};

export function ChannelStateChip({ state }: { state: ChannelState }) {
  const s = STATE_DOT[state] ?? STATE_DOT.off;
  return <StatusDot tone={s.tone}>{s.label}</StatusDot>;
}

export function DocStatusChip({ status }: { status: "pending" | "indexed" | "failed" }) {
  const map = {
    pending: { tone: "warning" as const, label: "Wird indexiert" },
    indexed: { tone: "success" as const, label: "Bereit" },
    failed: { tone: "danger" as const, label: "Fehlgeschlagen" },
  };
  const s = map[status];
  return <StatusDot tone={s.tone}>{s.label}</StatusDot>;
}

/** App-Icon aus assets/icon.svg (Sprechblase mit Sprachwellen, wie in der AgentHelper-App). */
export function BrandMark({ size = 28 }: { size?: number }) {
  return (
    <svg viewBox="0 0 1024 1024" width={size} height={size} role="img" aria-label="AgentHelper by Zorma" className="shrink-0">
      <defs>
        <linearGradient id="brandmark-bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#6366f1" />
          <stop offset="1" stopColor="#4338ca" />
        </linearGradient>
      </defs>
      <rect width="1024" height="1024" rx="230" fill="url(#brandmark-bg)" />
      <g transform="translate(512 512) scale(1.2) translate(-512 -531)">
        <path d="M360 262 H664 A128 128 0 0 1 792 390 V554 A128 128 0 0 1 664 682 H478 L318 800 C300 813 276 800 280 778 L300 676 A128 128 0 0 1 232 554 V390 A128 128 0 0 1 360 262 Z" fill="#ffffff" />
        <g fill="#4f46e5">
          <rect x="330" y="417" width="44" height="110" rx="22" />
          <rect x="410" y="372" width="44" height="200" rx="22" />
          <rect x="490" y="332" width="44" height="280" rx="22" />
          <rect x="570" y="387" width="44" height="170" rx="22" />
          <rect x="650" y="432" width="44" height="80" rx="22" />
        </g>
      </g>
    </svg>
  );
}

const dateFmt = new Intl.DateTimeFormat("de-DE", { dateStyle: "short", timeStyle: "short" });
export const formatDate = (iso: string | null | undefined) => (iso ? dateFmt.format(new Date(iso)) : "–");

export function formatRelative(iso: string | null | undefined): string {
  if (!iso) return "–";
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return "gerade eben";
  if (diff < 3600) return `vor ${Math.round(diff / 60)} Min.`;
  if (diff < 86400) return `vor ${Math.round(diff / 3600)} Std.`;
  return formatDate(iso);
}

export const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

export const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Führt eine Aktion aus und zeigt Erfolg/Fehler als Toast. */
export async function withToast<T>(fn: () => Promise<T>, success?: string): Promise<T | undefined> {
  try {
    const result = await fn();
    if (success) toast.success(success);
    return result;
  } catch (err) {
    toast.danger(errorMessage(err));
    return undefined;
  }
}

/** Wie withToast, liefert aber nur, ob es geklappt hat (für Aufrufe ohne Rückgabewert). */
export async function tryToast(fn: () => Promise<unknown>, success?: string): Promise<boolean> {
  try {
    await fn();
    if (success) toast.success(success);
    return true;
  } catch (err) {
    toast.danger(errorMessage(err));
    return false;
  }
}
