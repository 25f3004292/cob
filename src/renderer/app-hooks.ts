/** App-wide hooks: the theme, and the screen coming back where you were. */
import React, { useEffect, useState } from "react";
import type { AppState, Tab } from "../shared/types";

const TABS: readonly Tab[] = ["Agents", "Home", "Chats", "Teams", "Invites"];

/** Light or dark, kept between starts and in step across Cobble's windows. */
export function useTheme(): { theme: "light" | "dark"; setTheme: (theme: "light" | "dark") => void; toggleTheme: () => void } {
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try {
      const saved = localStorage.getItem("cobble-theme");
      if (saved === "dark" || saved === "light") return saved;
      return "light";
    } catch {
      return "light";
    }
  });
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("cobble-theme", theme);
    } catch {}
  }, [theme]);
  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key === "cobble-theme" && (e.newValue === "light" || e.newValue === "dark")) setTheme(e.newValue);
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);
  return { theme, setTheme, toggleTheme: () => setTheme((prev) => (prev === "dark" ? "light" : "dark")) };
}

/**
 * The tab comes back after a restart or a crash; background work starts once
 * the first screen is up; the command palette can open a tab or a panel.
 */
export function useScreen(state: AppState | null, tab: Tab, setTab: (tab: Tab) => void): void {
  const restored = React.useRef(false);
  useEffect(() => {
    void window.cobble?.uiState?.().then(
      (saved) => {
        if (!restored.current && saved?.tab && (TABS as readonly string[]).includes(saved.tab)) setTab(saved.tab as Tab);
        restored.current = true;
      },
      () => (restored.current = true),
    );
  }, []);
  useEffect(() => {
    if (restored.current) void window.cobble?.setUiState?.({ tab }).catch(() => undefined);
  }, [tab]);
  const firstScreen = React.useRef(false);
  useEffect(() => {
    if (!state || firstScreen.current) return;
    firstScreen.current = true;
    requestAnimationFrame(() => void window.cobble?.firstScreen?.().catch(() => undefined));
  }, [state]);
  useEffect(() => {
    const go = (e: Event) => {
      const target = String((e as CustomEvent).detail ?? "");
      if (target.startsWith("tab:")) {
        const next = target.slice(4);
        if ((TABS as readonly string[]).includes(next)) setTab(next as Tab);
      } else if (target.startsWith("panel:")) {
        setTab("Agents");
        setTimeout(() => window.dispatchEvent(new CustomEvent("cobble:open-panel", { detail: target.slice(6) })), 0);
      }
    };
    window.addEventListener("cobble:navigate", go);
    return () => window.removeEventListener("cobble:navigate", go);
  }, []);
}
