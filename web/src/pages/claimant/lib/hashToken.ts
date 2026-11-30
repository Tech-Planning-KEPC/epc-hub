// Tokens arrive in the URL fragment (#t=...) and are removed from the address bar right after reading (10.3).
import { useEffect, useState } from "react";

function readHashToken(): string | null {
  const m = /(?:^#|&)t=([^&]+)/.exec(window.location.hash);
  return m ? decodeURIComponent(m[1]) : null;
}

export function useHashToken(): string | null {
  // Read without side effects (StrictMode may run initializers twice), strip in an effect.
  const [token] = useState(readHashToken);
  useEffect(() => {
    if (window.location.hash) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
  }, []);
  return token;
}

export const tokenHref = (path: string, token: string) => `${path}#t=${encodeURIComponent(token)}`;
