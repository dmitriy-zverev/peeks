import * as React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";

import { TooltipProvider } from "@/components/ui/tooltip";
import "./index.css";

// Each Tauri window loads only the chunk it needs: the main Spotlight window
// never parses the settings dialog and vice versa.
const App = React.lazy(() => import("@/App"));
const SettingsWindow = React.lazy(
  () => import("@/components/SettingsWindow"),
);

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
    <React.Suspense fallback={null}>
      {isSettingsWindow() ? <SettingsWindow /> : <App />}
    </React.Suspense>
  </TooltipProvider>,
);
