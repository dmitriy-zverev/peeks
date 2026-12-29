import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";

import App from "@/App";
import SettingsWindow from "@/components/SettingsWindow";
import { TooltipProvider } from "@/components/ui/tooltip";
import "./index.css";

function isSettingsWindow(): boolean {
  if (new URLSearchParams(window.location.search).has("settings")) return true;
  try {
    return getCurrentWindow().label === "settings";
  } catch {
    return false;
  }
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <TooltipProvider delayDuration={350}>
    {isSettingsWindow() ? <SettingsWindow /> : <App />}
  </TooltipProvider>,
);
