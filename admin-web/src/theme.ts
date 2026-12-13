import { useState } from "react";

export type ThemeChoice = "system" | "light" | "dark";
const KEY = "veilbird-console-theme";

function read(): ThemeChoice {
  try {
    const value = window.localStorage.getItem(KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch { return "system"; }
}

const system = window.matchMedia("(prefers-color-scheme: dark)");

function syncColors() {
  const root = document.documentElement;
  root.dataset.theme = current === "system" ? (system.matches ? "dark" : "light") : current;
  const background = getComputedStyle(root).getPropertyValue("--bg").trim();
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", background);
}

let current = read();
system.addEventListener("change", () => {
  if (current === "system") syncColors();
});

export function applyTheme(choice: ThemeChoice = current) {
  current = choice;
  syncColors();
}

export function useTheme(): [ThemeChoice, (choice: ThemeChoice) => void] {
  const [choice, setChoice] = useState<ThemeChoice>(current);
  return [choice, (next) => {
    try { if (next === "system") window.localStorage.removeItem(KEY); else window.localStorage.setItem(KEY, next); } catch { /* storage blocked: keep for this tab only */ }
    applyTheme(next); setChoice(next);
  }];
}
