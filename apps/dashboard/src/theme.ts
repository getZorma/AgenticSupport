import { useEffect, useState } from "react";

/** Darstellung: folgt dem System oder ist fest hell bzw. dunkel. Die Wahl liegt im Browser (localStorage). */
export type ThemeChoice = "system" | "light" | "dark";
export const THEME_ORDER: ThemeChoice[] = ["system", "light", "dark"];
export const THEME_LABELS: Record<ThemeChoice, string> = { system: "System", light: "Hell", dark: "Dunkel" };

const KEY = "zorma-theme";
const query = () => window.matchMedia("(prefers-color-scheme: dark)");

export function readTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

export function applyTheme(choice: ThemeChoice): void {
  const dark = choice === "dark" || (choice === "system" && query().matches);
  document.documentElement.classList.toggle("dark", dark);
}

export function useTheme(): [ThemeChoice, (choice: ThemeChoice) => void] {
  const [choice, setChoice] = useState<ThemeChoice>(readTheme);

  // Bei „System“ dem Wechsel des Betriebssystems folgen
  useEffect(() => {
    applyTheme(choice);
    if (choice !== "system") return;
    const mq = query();
    const onChange = () => applyTheme("system");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [choice]);

  const set = (next: ThemeChoice) => {
    try {
      if (next === "system") localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, next);
    } catch {
      /* Speicher gesperrt: gilt dann nur für diese Sitzung */
    }
    setChoice(next);
  };
  return [choice, set];
}
