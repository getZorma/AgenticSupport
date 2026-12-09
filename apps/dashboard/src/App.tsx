import { useEffect, type ReactNode } from "react";
import { NavLink, Navigate, Route, Routes } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@heroui/react";
import { AlarmClock, Bot, BookOpen, Cpu, LayoutDashboard, LogOut, Mail, MessagesSquare, Plug, ScrollText, Settings as SettingsIcon, Users } from "lucide-react";
import { api, type AuthState } from "./api.ts";
import { Loading } from "./ui.tsx";
import { LoginPage, SetupPage } from "./pages/Auth.tsx";
import { OverviewPage } from "./pages/Overview.tsx";
import { LlmPage } from "./pages/Llm.tsx";
import { ChannelsPage } from "./pages/Channels.tsx";
import { AgentsPage } from "./pages/Agents.tsx";
import { KnowledgePage } from "./pages/Knowledge.tsx";
import { UsersPage } from "./pages/Users.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import { RunsPage } from "./pages/Runs.tsx";
import { ToolsPage } from "./pages/Tools.tsx";
import { RemindersPage } from "./pages/Reminders.tsx";
import { EmailsPage } from "./pages/Emails.tsx";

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

const NAV = [
  { to: "/", label: "Übersicht", icon: LayoutDashboard, end: true },
  { to: "/agenten", label: "Agenten", icon: Bot },
  { to: "/wissen", label: "Wissen", icon: BookOpen },
  { to: "/tools", label: "Tools (MCP)", icon: Plug },
  { to: "/erinnerungen", label: "Erinnerungen", icon: AlarmClock },
  { to: "/emails", label: "E-Mails", icon: Mail },
  { to: "/kanaele", label: "Kanäle", icon: MessagesSquare },
  { to: "/nutzer", label: "Nutzer & Gruppen", icon: Users },
  { to: "/ki", label: "KI-Modelle", icon: Cpu },
  { to: "/einstellungen", label: "Einstellungen", icon: SettingsIcon },
  { to: "/protokoll", label: "Protokoll", icon: ScrollText },
];

function Shell({ user }: { user: string }) {
  const qc = useQueryClient();
  const logout = async () => {
    await api.post("/auth/logout").catch(() => {});
    qc.clear();
    await qc.invalidateQueries({ queryKey: ["auth"] });
  };

  return (
    <div className="flex min-h-full">
      <aside className="sticky top-0 flex h-screen w-60 shrink-0 flex-col border-r border-border bg-surface px-3 py-5">
        <div className="mb-6 flex items-center gap-2 px-3">
          <div className="flex size-8 items-center justify-center rounded-lg bg-accent text-sm font-bold text-accent-foreground">A</div>
          <div className="leading-tight">
            <div className="font-semibold text-foreground">AgentHelper</div>
            <div className="text-xs text-muted">by Zorma · Verwaltung</div>
          </div>
        </div>
        <nav className="flex flex-1 flex-col gap-0.5">
          {NAV.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors ${
                  isActive ? "bg-accent/10 font-medium text-accent" : "text-muted hover:bg-surface-secondary hover:text-foreground"
                }`
              }
            >
              <Icon className="size-4" aria-hidden />
              {label}
            </NavLink>
          ))}
        </nav>
        <div className="mt-4 border-t border-border px-3 pt-4">
          <div className="mb-2 truncate text-sm text-foreground" title={user}>
            {user}
          </div>
          <Button size="sm" variant="ghost" onPress={logout}>
            <LogOut className="size-4" /> Abmelden
          </Button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 px-8 py-8">
        <div className="mx-auto max-w-6xl">
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/agenten" element={<AgentsPage />} />
            <Route path="/wissen" element={<KnowledgePage />} />
            <Route path="/tools" element={<ToolsPage />} />
            <Route path="/erinnerungen" element={<RemindersPage />} />
            <Route path="/emails" element={<EmailsPage />} />
            <Route path="/kanaele" element={<ChannelsPage />} />
            <Route path="/nutzer" element={<UsersPage />} />
            <Route path="/ki" element={<LlmPage />} />
            <Route path="/einstellungen" element={<SettingsPage />} />
            <Route path="/protokoll" element={<RunsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </div>
      </main>
    </div>
  );
}
