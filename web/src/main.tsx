import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";
import { installFocusReveal } from "./ui/focusReveal";
import { holdTabLock } from "./lib/remember/tabLock";

installFocusReveal(); // design 8.3.6 ⑤: fixed bars never cover the focused field
holdTabLock(); // 9.10.2 E: every page takes epc-tab-<tabId> first and holds it while alive

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
