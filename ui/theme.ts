// The page's colour theme, light or dark. The reader's choice is kept in this browser; until they make one, the page
// follows the system setting. app.css holds both palettes; this sets which one applies, and gives the few colours
// that are drawn from code (arrowheads, the canvas dots, the map) in the same values.
import { useSyncExternalStore } from "react";

export type Theme = "light" | "dark";

/** Colours drawn from code, per theme. app.css draws the arrow lines in --edge, --accent and --later: keep them equal. */
export const PALETTE: Record<Theme, { ink: string; accent: string; later: string; dots: string; map: string }> = {
  light: { ink: "#475569", accent: "#2563eb", later: "#7c3aed", dots: "#d5dce6", map: "#cbd5e1" },
  dark: { ink: "#8b95a1", accent: "#60a5fa", later: "#a78bfa", dots: "#2b2f35", map: "#3a3f46" },
};

const KEY = "diagram-workspace.theme";
const system = matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

function chosen(): Theme | null {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : null;
  } catch {
    return null; // storage can be switched off: the system setting still applies
  }
}

const current = (): Theme => chosen() ?? (system.matches ? "dark" : "light");

function apply() {
  document.documentElement.dataset.theme = current();
  for (const f of listeners) f();
}

system.addEventListener("change", apply);
addEventListener("storage", (e) => e.key === KEY && apply()); // another tab of the workspace switched
apply(); // on import, before the first render, so the page is never drawn in the other theme first

export function setTheme(t: Theme) {
  try {
    localStorage.setItem(KEY, t);
  } catch {
    // not kept, but this page still switches
  }
  apply();
  if (chosen() !== t) {
    document.documentElement.dataset.theme = t;
    for (const f of listeners) f();
  }
}

export const useTheme = (): Theme =>
  useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light"),
  );
