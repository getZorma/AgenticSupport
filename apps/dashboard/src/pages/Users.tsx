import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Chip, Table, Tabs } from "@heroui/react";
import { KeyRound, LogOut, Pencil, Plus, Smartphone, Trash2, Unlink, UserPlus } from "lucide-react";
import { api, CHANNEL_LABELS, type AppSession, type AuthState, type Group, type GroupMember, type User } from "../api.ts";
import {
  ConfirmButton,
  CopyButton,
  Dialog,
  EmptyHint,
  ErrorBox,
  Field,
  Loading,
  PageHeader,
  Section,
  SelectField,
  SLUG_RE,
  SwitchField,
  formatDate,
  formatRelative,
  slugify,
  tryToast,
  withToast,
} from "../ui.tsx";

const useUsers = () => useQuery({ queryKey: ["users"], queryFn: () => api.get<User[]>("/users") });
const useGroups = () => useQuery({ queryKey: ["groups"], queryFn: () => api.get<Group[]>("/groups") });

export function UsersPage() {
  return (
    <>
      <PageHeader
        title="Nutzer & Gruppen"
        description="Wer mit den Agenten schreiben darf. Nutzer verknüpfen ihren Teams-, Discord- oder Telegram-Account einmalig über einen Code. Für die Mobile App bekommen sie hier ein Passwort und melden sich mit ihrer E-Mail-Adresse an. Gruppen steuern, wer welches Wissen sieht."
      />
      <Tabs>
        <Tabs.ListContainer>
          <Tabs.List aria-label="Nutzer und Gruppen">
            <Tabs.Tab id="nutzer">
              Nutzer
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="gruppen">
              Gruppen
              <Tabs.Indicator />
            </Tabs.Tab>
          </Tabs.List>
        </Tabs.ListContainer>
        <Tabs.Panel id="nutzer" className="pt-6">
          <UsersTab />
        </Tabs.Panel>
        <Tabs.Panel id="gruppen" className="pt-6">
          <GroupsTab />
        </Tabs.Panel>
      </Tabs>
    </>
  );
}

// ---- Nutzer -------------------------------------------------------------------------------

function UsersTab() {
  const qc = useQueryClient();
  const users = useUsers();
  const authState = qc.getQueryData<AuthState>(["auth"]);
  const me = authState?.user;
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<User>();
  const [linkCode, setLinkCode] = useState<{ user: User; code: string; expiresAt: string }>();

  const makeCode = async (user: User) => {
    const res = await withToast(() => api.post<{ code: string; expiresAt: string }>(`/users/${user.id}/link-codes`));
    if (res) setLinkCode({ user, ...res });
  };

  return (
    <Section
      title="Nutzer"
      actions={
        <Button size="sm" variant="primary" onPress={() => setCreating(true)}>
          <UserPlus className="size-4" /> Nutzer anlegen
        </Button>
      }
    >
      {users.isPending ? (
        <Loading />
      ) : users.isError ? (
        <ErrorBox error={users.error} />
      ) : users.data.length === 0 ? (
        <EmptyHint title="Noch keine Nutzer" action={<Button onPress={() => setCreating(true)}>Ersten Nutzer anlegen</Button>}>
          Lege Nutzer an und schick ihnen ihren Verknüpfungs-Code – danach können sie im Chat loslegen.
        </EmptyHint>
      ) : (
        <Table variant="secondary">
          <Table.ScrollContainer>
            <Table.Content aria-label="Nutzer">
              <Table.Header>
                <Table.Column isRowHeader>Name</Table.Column>
                <Table.Column>Verknüpfte Chats</Table.Column>
                <Table.Column>Gruppen</Table.Column>
                <Table.Column>Rolle</Table.Column>
                <Table.Column>
                  <span className="sr-only">Aktionen</span>
                </Table.Column>
              </Table.Header>
              <Table.Body>
                {users.data.map((u) => (
                  <Table.Row key={u.id} id={u.id}>
                    <Table.Cell>
                      <div className="font-medium">{u.displayName}</div>
                      <div className="text-xs text-muted">{u.email ?? "keine E-Mail"}</div>
                    </Table.Cell>
                    <Table.Cell>
                      {u.identities.length === 0 ? (
                        <span className="text-sm text-muted">noch nicht verknüpft</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {u.identities.map((i) => (
                            <Chip key={i.channel} size="sm" variant="soft" color="success">
                              {CHANNEL_LABELS[i.channel] ?? i.channel}
                            </Chip>
                          ))}
                        </div>
                      )}
                    </Table.Cell>
                    <Table.Cell className="text-sm">{u.groups.length ? u.groups.map((g) => g.name).join(", ") : <span className="text-muted">–</span>}</Table.Cell>
                    <Table.Cell>
                      {u.role === "admin" ? (
                        <div className="flex flex-wrap gap-1">
                          <Chip size="sm" variant="soft" color="accent">
                            Admin
                          </Chip>
                          {u.m365Linked && (
                            <Chip size="sm" variant="soft">
                              Microsoft
                            </Chip>
                          )}
                        </div>
                      ) : (
                        <span className="text-sm text-muted">Nutzer</span>
                      )}
                    </Table.Cell>
                    <Table.Cell>
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="secondary" onPress={() => makeCode(u)}>
                          <KeyRound className="size-4" /> Code
                        </Button>
                        <Button size="sm" variant="ghost" isIconOnly aria-label="Bearbeiten" onPress={() => setEditing(u)}>
                          <Pencil className="size-4" />
                        </Button>
                        {u.id !== me?.id && (
                          <ConfirmButton
                            isIconOnly
                            ariaLabel={`${u.displayName} löschen`}
                            title={`${u.displayName} löschen?`}
                            body="Die Person kann danach nicht mehr mit den Agenten schreiben. Persönliche Agenten und der Gesprächsverlauf werden gelöscht."
                            onConfirm={async () => {
                              await api.del(`/users/${u.id}`);
                              await qc.invalidateQueries({ queryKey: ["users"] });
                            }}
                          >
                            <Trash2 className="size-4" />
                          </ConfirmButton>
                        )}
                      </div>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
        </Table>
      )}

      {creating && (
        <CreateUserDialog
          onClose={async (user) => {
            setCreating(false);
            if (user) await makeCode(user);
          }}
        />
      )}
      {editing && <EditUserDialog user={editing} isMe={editing.id === me?.id} m365Login={!!authState?.m365Login} onClose={() => setEditing(undefined)} />}
      {linkCode && (
        <Dialog
          isOpen
          onOpenChange={(o) => !o && setLinkCode(undefined)}
          title={`Verknüpfungs-Code für ${linkCode.user.displayName}`}
          footer={
            <Button variant="primary" onPress={() => setLinkCode(undefined)}>
              Fertig
            </Button>
          }
        >
          <p className="text-sm text-muted">Schick {linkCode.user.displayName} diesen Code. Er oder sie schreibt ihn dem Bot einfach als Nachricht – in Teams, Discord oder Telegram.</p>
          <div className="flex flex-col items-center gap-3 rounded-xl bg-surface-secondary px-6 py-6">
            <code className="font-mono text-4xl font-semibold tracking-[0.3em] text-foreground">{linkCode.code}</code>
            <CopyButton text={linkCode.code} label="Code kopieren" />
          </div>
          <p className="text-xs text-muted">
            Gültig bis {formatDate(linkCode.expiresAt)}. Der Code funktioniert einmal pro Plattform; für weitere Plattformen einfach einen neuen erzeugen.
          </p>
        </Dialog>
      )}
    </Section>
  );
}

function CreateUserDialog({ onClose }: { onClose: (user?: User) => void }) {
  const qc = useQueryClient();
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const emailError = email && !/^\S+@\S+\.\S+$/.test(email) ? "Ungültige E-Mail-Adresse" : undefined;

  const save = async () => {
    setBusy(true);
    const user = await withToast(() => api.post<User>("/users", { displayName: displayName.trim(), ...(email.trim() ? { email: email.trim() } : {}) }), "Nutzer angelegt");
    setBusy(false);
    if (user) {
      await qc.invalidateQueries({ queryKey: ["users"] });
      onClose(user);
    }
  };

  return (
    <Dialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title="Nutzer anlegen"
      footer={
        <>
          <Button variant="tertiary" onPress={() => onClose()}>
            Abbrechen
          </Button>
          <Button variant="primary" isPending={busy} isDisabled={!displayName.trim() || !!emailError} onPress={save}>
            Anlegen und Code erzeugen
          </Button>
        </>
      }
    >
      <Field label="Name" value={displayName} onChange={setDisplayName} placeholder="z. B. Alex Schmidt" isRequired autoFocus description="Der Vorname wird im Chat für die Ansprache genutzt." />
      <Field label="E-Mail (optional)" type="email" value={email} onChange={setEmail} error={emailError} />
    </Dialog>
  );
}

function EditUserDialog({ user, isMe, m365Login, onClose }: { user: User; isMe: boolean; m365Login: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [displayName, setDisplayName] = useState(user.displayName);
  const [email, setEmail] = useState(user.email ?? "");
  const [admin, setAdmin] = useState(user.role === "admin");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const emailError = email && !/^\S+@\S+\.\S+$/.test(email) ? "Ungültige E-Mail-Adresse" : admin && !email ? "Admins brauchen eine E-Mail zum Anmelden" : undefined;
  const pwError = password && password.length < 10 ? "Mindestens 10 Zeichen" : admin && !user.hasPassword && !password && !m365Login ? "Für die Anmeldung im Dashboard ein Passwort vergeben" : undefined;
  const pwHint = user.hasPassword
    ? "Leer lassen, um das bisherige Passwort zu behalten."
    : admin && m365Login
      ? "Optional – die Anmeldung mit Microsoft funktioniert auch ohne Passwort. Für die App wird es trotzdem gebraucht."
      : admin
        ? "Mindestens 10 Zeichen."
        : "Mindestens 10 Zeichen. Damit meldet sich die Person in der App an. Ins Dashboard kommen nur Admins.";

  const save = async () => {
    setBusy(true);
    const ok = await tryToast(
      () =>
        api.patch(`/users/${user.id}`, {
          displayName: displayName.trim(),
          ...(email.trim() ? { email: email.trim() } : {}),
          role: admin ? "admin" : "user",
          ...(password ? { password } : {}),
        }),
      "Gespeichert",
    );
    setBusy(false);
    if (ok) {
      await qc.invalidateQueries({ queryKey: ["users"] });
      onClose();
    }
  };

  const unlink = async (channel: string) => {
    if (await tryToast(() => api.del(`/users/${user.id}/identities/${channel}`), "Verknüpfung gelöst")) await qc.invalidateQueries({ queryKey: ["users"] });
  };

  return (
    <Dialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={`${user.displayName} bearbeiten`}
      footer={
        <>
          <Button variant="tertiary" onPress={onClose}>
            Abbrechen
          </Button>
          <Button variant="primary" isPending={busy} isDisabled={!displayName.trim() || !!emailError || !!pwError} onPress={save}>
            Speichern
          </Button>
        </>
      }
    >
      <Field label="Name" value={displayName} onChange={setDisplayName} isRequired />
      <Field label="E-Mail" type="email" value={email} onChange={setEmail} error={emailError} />
      <SwitchField label="Admin" description="Darf sich im Dashboard anmelden und alles verwalten." isSelected={admin} onChange={setAdmin} isDisabled={isMe} />
      <Field
        label={user.hasPassword ? "Neues Passwort für App und Dashboard (optional)" : "Passwort für App und Dashboard"}
        type="password"
        value={password}
        onChange={setPassword}
        error={pwError}
        autoComplete="new-password"
        description={pwHint}
      />
      {!email.trim() && (password || user.hasPassword) && !admin && <p className="-mt-2 text-xs text-warning">Ohne E-Mail-Adresse kann sich die Person nicht in der App anmelden – sie ist der Benutzername.</p>}
      {admin && user.m365Linked && (
        <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-sm">
          <span>Microsoft-Konto verknüpft</span>
          <ConfirmButton
            title="Microsoft-Verknüpfung lösen?"
            body={`${user.displayName} wird abgemeldet. Bei der nächsten Anmeldung mit Microsoft wird das Konto wieder über die E-Mail-Adresse zugeordnet.`}
            confirmLabel="Lösen"
            onConfirm={async () => {
              await api.del(`/users/${user.id}/m365`);
              await qc.invalidateQueries({ queryKey: ["users"] });
            }}
          >
            <Unlink className="size-4" /> Lösen
          </ConfirmButton>
        </div>
      )}
      <AppSessions user={user} />
      <div>
        <div className="mb-2 text-sm font-medium">Verknüpfte Chats</div>
        {user.identities.length === 0 ? (
          <p className="text-sm text-muted">Noch keine – erzeuge einen Code, um einen Chat zu verknüpfen.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {user.identities.map((i) => (
              <li key={i.channel} className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-sm">
                <span>
                  {CHANNEL_LABELS[i.channel] ?? i.channel} <span className="text-xs text-muted">({i.externalId})</span>
                  {i.linkedAt && <span className="block text-xs text-muted">verknüpft {formatDate(i.linkedAt)}</span>}
                  {i.noticeUndelivered && (
                    <span className="block text-xs text-danger">Hinweis an die bisherigen Chats konnte nicht zugestellt werden – bitte prüfen, ob die Verknüpfung gewollt war.</span>
                  )}
                </span>
                <ConfirmButton
                  title="Verknüpfung lösen?"
                  body={`${user.displayName} kann über ${CHANNEL_LABELS[i.channel] ?? i.channel} erst wieder schreiben, wenn ein neuer Code eingelöst wurde.`}
                  confirmLabel="Lösen"
                  onConfirm={() => unlink(i.channel)}
                >
                  <Unlink className="size-4" /> Lösen
                </ConfirmButton>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}

/** Geräte, auf denen die Person in der App angemeldet ist. */
function AppSessions({ user }: { user: User }) {
  const qc = useQueryClient();
  const key = ["users", user.id, "app-sessions"];
  const sessions = useQuery({ queryKey: key, queryFn: () => api.get<AppSession[]>(`/users/${user.id}/app-sessions`) });
  const logout = async (s: AppSession) => {
    if (await tryToast(() => api.del(`/users/${user.id}/app-sessions/${s.id}`), "Gerät abgemeldet")) await qc.invalidateQueries({ queryKey: key });
  };

  return (
    <div>
      <div className="mb-2 text-sm font-medium">Angemeldete Geräte (App)</div>
      {sessions.isPending ? (
        <Loading />
      ) : sessions.isError ? (
        <ErrorBox error={sessions.error} />
      ) : sessions.data.length === 0 ? (
        <p className="text-sm text-muted">{user.hasPassword ? "Auf keinem Gerät angemeldet." : "Ohne Passwort kann sich die Person nicht in der App anmelden."}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {sessions.data.map((s) => (
            <li key={s.id} className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2 text-sm">
              <span className="flex min-w-0 items-start gap-2">
                <Smartphone className="mt-0.5 size-4 shrink-0 text-muted" strokeWidth={1.5} aria-hidden />
                <span className="min-w-0">
                  <span className="block truncate font-medium">{s.deviceName || "Unbekanntes Gerät"}</span>
                  <span className="block text-xs text-muted">
                    {PLATFORM_LABELS[s.platform] ?? s.platform} · angemeldet {formatDate(s.createdAt)} · zuletzt aktiv {formatRelative(s.lastSeenAt)}
                  </span>
                </span>
              </span>
              <ConfirmButton
                title="Gerät abmelden?"
                body={`„${s.deviceName || "Dieses Gerät"}“ wird abgemeldet. ${user.displayName} muss sich in der App neu anmelden.`}
                confirmLabel="Abmelden"
                onConfirm={() => logout(s)}
              >
                <LogOut className="size-4" /> Abmelden
              </ConfirmButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const PLATFORM_LABELS: Record<string, string> = { ios: "iOS", android: "Android", web: "Web" };

// ---- Gruppen ------------------------------------------------------------------------------

function GroupsTab() {
  const qc = useQueryClient();
  const groups = useGroups();
  const [creating, setCreating] = useState(false);
  const [members, setMembers] = useState<Group>();
  const [renaming, setRenaming] = useState<Group>();

  return (
    <Section
      title="Gruppen"
      description="z. B. Abteilungen oder Teams. Wissensbereiche und Agenten lassen sich für Gruppen freigeben."
      actions={
        <Button size="sm" variant="primary" onPress={() => setCreating(true)}>
          <Plus className="size-4" /> Gruppe anlegen
        </Button>
      }
    >
      {groups.isPending ? (
        <Loading />
      ) : groups.isError ? (
        <ErrorBox error={groups.error} />
      ) : groups.data.length === 0 ? (
        <EmptyHint title="Noch keine Gruppen">Lege z. B. „IT“, „Personal“ oder „Vertrieb“ an.</EmptyHint>
      ) : (
        <Table variant="secondary">
          <Table.ScrollContainer>
            <Table.Content aria-label="Gruppen">
              <Table.Header>
                <Table.Column isRowHeader>Name</Table.Column>
                <Table.Column>Mitglieder</Table.Column>
                <Table.Column>
                  <span className="sr-only">Aktionen</span>
                </Table.Column>
              </Table.Header>
              <Table.Body>
                {groups.data.map((g) => (
                  <Table.Row key={g.id} id={g.id}>
                    <Table.Cell>
                      <div className="font-medium">{g.name}</div>
                      <div className="text-xs text-muted">{g.slug}</div>
                    </Table.Cell>
                    <Table.Cell className="tabular-nums">{g.members}</Table.Cell>
                    <Table.Cell>
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="secondary" onPress={() => setMembers(g)}>
                          Mitglieder
                        </Button>
                        <Button size="sm" variant="ghost" isIconOnly aria-label="Umbenennen" onPress={() => setRenaming(g)}>
                          <Pencil className="size-4" />
                        </Button>
                        <ConfirmButton
                          isIconOnly
                          ariaLabel={`${g.name} löschen`}
                          title={`Gruppe „${g.name}“ löschen?`}
                          body="Mitglieder verlieren den Zugriff auf Wissen und Agenten, die nur für diese Gruppe freigegeben sind."
                          onConfirm={async () => {
                            await api.del(`/groups/${g.id}`);
                            await qc.invalidateQueries({ queryKey: ["groups"] });
                            void qc.invalidateQueries({ queryKey: ["users"] });
                          }}
                        >
                          <Trash2 className="size-4" />
                        </ConfirmButton>
                      </div>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
        </Table>
      )}
      {creating && <GroupDialog existing={(groups.data ?? []).map((g) => g.slug)} onClose={() => setCreating(false)} />}
      {renaming && <GroupDialog group={renaming} existing={[]} onClose={() => setRenaming(undefined)} />}
      {members && <MembersDialog group={members} onClose={() => setMembers(undefined)} />}
    </Section>
  );
}

function GroupDialog({ group, existing, onClose }: { group?: Group; existing: string[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(group?.name ?? "");
  const slug = group?.slug ?? slugify(name);
  const slugError = !group && slug && (!SLUG_RE.test(slug) ? "Ungültiger Name" : existing.includes(slug) ? "Diese Gruppe gibt es schon" : undefined);
  const save = async () => {
    const ok = await tryToast(() => (group ? api.patch(`/groups/${group.id}`, { name: name.trim() }) : api.post("/groups", { slug, name: name.trim() })), group ? "Gespeichert" : "Gruppe angelegt");
    if (ok) {
      await qc.invalidateQueries({ queryKey: ["groups"] });
      onClose();
    }
  };
  return (
    <Dialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={group ? "Gruppe umbenennen" : "Gruppe anlegen"}
      footer={
        <>
          <Button variant="tertiary" onPress={onClose}>
            Abbrechen
          </Button>
          <Button variant="primary" isDisabled={!name.trim() || !!slugError} onPress={save}>
            {group ? "Speichern" : "Anlegen"}
          </Button>
        </>
      }
    >
      <Field label="Name" value={name} onChange={setName} placeholder="z. B. IT" isRequired autoFocus error={slugError || undefined} />
    </Dialog>
  );
}

function MembersDialog({ group, onClose }: { group: Group; onClose: () => void }) {
  const qc = useQueryClient();
  const users = useUsers();
  const members = useQuery({ queryKey: ["groups", group.id, "members"], queryFn: () => api.get<GroupMember[]>(`/groups/${group.id}/members`) });
  const [adding, setAdding] = useState<string | null>(null);
  const memberIds = new Set((members.data ?? []).map((m) => m.id));
  const candidates = (users.data ?? []).filter((u) => !memberIds.has(u.id));

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["groups"] });
    void qc.invalidateQueries({ queryKey: ["users"] });
  };
  const add = async () => {
    if (!adding) return;
    if (await tryToast(() => api.post(`/groups/${group.id}/members`, { userId: adding }))) {
      setAdding(null);
      await refresh();
    }
  };
  const remove = async (userId: string) => {
    if (await tryToast(() => api.del(`/groups/${group.id}/members/${userId}`))) await refresh();
  };

  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} title={`Mitglieder von „${group.name}“`}>
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <SelectField
            label="Person hinzufügen"
            value={adding}
            onChange={setAdding}
            options={candidates.map((u) => ({ id: u.id, label: u.displayName, description: u.email ?? undefined }))}
            placeholder={candidates.length ? "Person wählen" : "Alle sind schon Mitglied"}
            isDisabled={!candidates.length}
          />
        </div>
        <Button variant="primary" onPress={add} isDisabled={!adding}>
          Hinzufügen
        </Button>
      </div>
      {members.isPending ? (
        <Loading />
      ) : members.isError ? (
        <ErrorBox error={members.error} />
      ) : members.data.length === 0 ? (
        <p className="text-sm text-muted">Noch keine Mitglieder.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border rounded-xl border border-border">
          {members.data.map((m) => (
            <li key={m.id} className="flex items-center justify-between px-3 py-2 text-sm">
              <span>
                {m.displayName} {m.email && <span className="text-xs text-muted">{m.email}</span>}
              </span>
              <Button size="sm" variant="ghost" onPress={() => remove(m.id)}>
                Entfernen
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
