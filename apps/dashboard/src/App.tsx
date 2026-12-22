import { useEffect, type ReactNode } from "react";
import { NavLink, Navigate, Route, Routes } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@heroui/react";
import { AlarmClock, ArrowLeftRight, Bot, BookOpen, Cpu, Globe, GraduationCap, Laptop, LayoutDashboard, Mic, LogOut, Mail, MessagesSquare, Monitor, Moon, Plug, ScrollText, Settings as SettingsIcon, Sun, Users } from "lucide-react";
import { api, type AuthState } from "./api.ts";
import { BrandMark, Loading } from "./ui.tsx";
import { LoginPage, SetupPage } from "./pages/Auth.tsx";
import { OverviewPage } from "./pages/Overview.tsx";
import { LlmPage } from "./pages/Llm.tsx";
import { SpeechPage } from "./pages/Speech.tsx";
import { InternetPage } from "./pages/Internet.tsx";
import { ChannelsPage } from "./pages/Channels.tsx";
import { AgentsPage } from "./pages/Agents.tsx";
import { KnowledgePage } from "./pages/Knowledge.tsx";
import { UsersPage } from "./pages/Users.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import { RunsPage } from "./pages/Runs.tsx";
import { ToolsPage } from "./pages/Tools.tsx";
import { SkillsPage } from "./pages/Skills.tsx";
import { ComputersPage } from "./pages/Computers.tsx";
import { RemindersPage } from "./pages/Reminders.tsx";
import { EmailsPage } from "./pages/Emails.tsx";
import { AgentRequestsPage } from "./pages/AgentRequests.tsx";
import { useUpdateStatus } from "./pages/Updates.tsx";
import { THEME_LABELS, THEME_ORDER, useTheme } from "./theme.ts";

export function useAuth() {
  return useQuery({ queryKey: ["auth"], queryFn: () => api.get<AuthState>("/auth/state"), staleTime: 60_000 });
}

export function App() {
  const auth = useAuth();
  const qc = useQueryClient();

  // Abgelaufene Session → zurück zum Login
  useEffect(() => {
    const onUnauthorized = () => void qc.invalidateQueries({ queryKey: ["auth"] });
    window.addEventListener("zorma:unauthorized", onUnauthorized);
    return () => window.removeEventListener("zorma:unauthorized", onUnauthorized);
  }, [qc]);

  if (auth.isPending) return <Centered><Loading /></Centered>;
  if (auth.isError)
    return (
      <Centered>
        <p className="text-sm text-danger">Der Server ist gerade nicht erreichbar. Bitte in einem Moment neu laden.</p>
      </Centered>
    );
  if (auth.data.setupRequired) return <SetupPage />;
  if (!auth.data.user) return <LoginPage m365Login={auth.data.m365Login} />;
  return <Shell user={auth.data.user.displayName} />;
}

function Centered({ children }: { children: ReactNode }) {
  return <div className="flex min-h-full items-center justify-center p-6">{children}</div>;
}

type NavItem = { to: string; label: string; icon: typeof Bot; end?: boolean };
const NAV_GROUPS: { label?: string; items: NavItem[] }[] = [
  {
    items: [
      { to: "/", label: "Übersicht", icon: LayoutDashboard, end: true },
      { to: "/agenten", label: "Agenten", icon: Bot },
      { to: "/wissen", label: "Wissen", icon: BookOpen },
      { to: "/skills", label: "Skills", icon: GraduationCap },
      { to: "/tools", label: "Tools (MCP)", icon: Plug },
      { to: "/computer", label: "Computer", icon: Laptop },
      { to: "/erinnerungen", label: "Erinnerungen", icon: AlarmClock },
      { to: "/emails", label: "E-Mails", icon: Mail },
      { to: "/agent-anfragen", label: "Agent-Anfragen", icon: ArrowLeftRight },
    ],
  },
  {
    label: "Zugang",
    items: [
      { to: "/kanaele", label: "Kanäle", icon: MessagesSquare },
      { to: "/nutzer", label: "Nutzer & Gruppen", icon: Users },
      { to: "/ki", label: "KI-Modelle", icon: Cpu },
      { to: "/sprache", label: "Sprache & App", icon: Mic },
      { to: "/internet", label: "Internet", icon: Globe },
    ],
  },
  {
    label: "System",
    items: [
      { to: "/einstellungen", label: "Einstellungen", icon: SettingsIcon },
      { to: "/protokoll", label: "Protokoll", icon: ScrollText },
    ],
  },
];

function Shell({ user }: { user: string }) {
  const qc = useQueryClient();
  const update = useUpdateStatus();
  const [theme, setTheme] = useTheme();
  const nextTheme = THEME_ORDER[(THEME_ORDER.indexOf(theme) + 1) % THEME_ORDER.length]!;
  const ThemeIcon = { system: Monitor, light: Sun, dark: Moon }[theme];
  const logout = async () => {
    await api.post("/auth/logout").catch(() => {});
    qc.clear();
    await qc.invalidateQueries({ queryKey: ["auth"] });
  };

  return (
    <div className="flex min-h-full">
      <aside className="sticky top-0 flex h-screen w-60 shrink-0 flex-col border-r border-border bg-sidebar px-3 py-4">
        <div className="flex h-9 items-center gap-2.5 px-2">
          <BrandMark />
          <span className="text-[16px] leading-none font-medium text-foreground">AgentHelper</span>
          <span className="text-xs text-muted">by Zorma</span>
        </div>
        <nav className="mt-4 flex flex-1 flex-col overflow-y-auto" aria-label="Hauptnavigation">
          {NAV_GROUPS.map((group, gi) => (
            <div key={gi} className={gi === 0 ? "" : "mt-6"}>
              {group.label && <div className="mb-2 px-2 text-xs text-muted">{group.label}</div>}
              <div className="flex flex-col gap-0.5">
                {group.items.map(({ to, label, icon: Icon, end }) => (
                  <NavLink
                    key={to}
                    to={to}
                    end={end}
                    className={({ isActive }) =>
                      `flex h-9 items-center gap-2.5 rounded-lg px-2 text-sm transition-colors duration-150 ${
                        isActive
                          ? "bg-surface-secondary font-medium text-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                          : "text-muted hover:bg-surface-secondary/70 hover:text-foreground"
                      }`
                    }
                  >
                    <Icon className="size-4 shrink-0" strokeWidth={1.5} aria-hidden />
                    {label}
                    {to === "/einstellungen" && update.data?.available && (
                      <span className="ml-auto size-2 rounded-full bg-warning" title={`Update auf ${update.data.latest} verfügbar`} role="img" aria-label="Update verfügbar" />
                    )}
                  </NavLink>
                ))}
              </div>
            </div>
          ))}
        </nav>
        <div className="mt-4 flex items-center gap-2 border-t border-border px-2 pt-4">
          <div className="min-w-0 flex-1 truncate text-sm text-foreground" title={user}>
            {user}
          </div>
          <Button size="sm" variant="ghost" isIconOnly aria-label={`Darstellung: ${THEME_LABELS[theme]} – wechseln zu ${THEME_LABELS[nextTheme]}`} onPress={() => setTheme(nextTheme)}>
            <ThemeIcon className="size-4" strokeWidth={1.5} />
          </Button>
          <Button size="sm" variant="ghost" isIconOnly aria-label="Abmelden" onPress={logout}>
            <LogOut className="size-4" strokeWidth={1.5} />
          </Button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 px-8 py-8">
        <div className="mx-auto max-w-[1440px]">
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/agenten" element={<AgentsPage />} />
            <Route path="/wissen" element={<KnowledgePage />} />
            <Route path="/skills" element={<SkillsPage />} />
            <Route path="/tools" element={<ToolsPage />} />
            <Route path="/computer" element={<ComputersPage />} />
            <Route path="/erinnerungen" element={<RemindersPage />} />
            <Route path="/emails" element={<EmailsPage />} />
            <Route path="/agent-anfragen" element={<AgentRequestsPage />} />
            <Route path="/kanaele" element={<ChannelsPage />} />
            <Route path="/nutzer" element={<UsersPage />} />
            <Route path="/ki" element={<LlmPage />} />
            <Route path="/sprache" element={<SpeechPage />} />
            <Route path="/internet" element={<InternetPage />} />
            <Route path="/einstellungen" element={<SettingsPage />} />
            <Route path="/protokoll" element={<RunsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </div>
      </main>
    </div>
  );
}
