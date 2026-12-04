// Tokens arrive in the URL fragment (#t=...) and are removed from the address bar right after reading (10.3).
import { createContext, useContext, useEffect, useState } from "react";
import { useLocation } from "react-router-dom";

interface LinkEntry { key: string; token: string | null }
export const ClaimantLinkToken = createContext<{ entry?: LinkEntry } | null>(null);

function readHashToken(): string | null {
  const m = /(?:^#|&)t=([^&]+)/.exec(window.location.hash);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return null; }
}

export function useHashToken(): string | null {
  const link = useContext(ClaimantLinkToken);
  const { key } = useLocation();
  // Keep the token in route memory when the form remounts after an authentication change.
  const [entry, setEntry] = useState(() => link?.entry?.key === key ? link.entry : { key, token: readHashToken() });
  if (entry.key !== key) setEntry({ key, token: readHashToken() });

  useEffect(() => {
    if (link) link.entry = entry;
    if (window.location.hash) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
  }, [link, entry]);
  return entry.token;
}

export const tokenHref = (path: string, token: string) => `${path}#t=${encodeURIComponent(token)}`;
