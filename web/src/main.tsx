import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";
import { installFocusReveal } from "./ui/focusReveal";

installFocusReveal(); // design 8.3.6 ⑤: fixed bars never cover the focused field

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
