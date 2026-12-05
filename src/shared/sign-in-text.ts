/** Shared by the app's screen and the core: no Node imports here. */
/** Which agent a chat line says needs a sign-in, if any. */
export function signInAgentIn(text: string): "claude" | "codex" | "gemini" | undefined {
  if (!/sign(?:ed)?[ -]?(?:in|out)|log(?:ged)?[ -]?in|authenticat|auth login|not logged/i.test(text)) return undefined;
  if (!/needs? (?:you )?to sign in|signed out|not (?:signed|logged) in|sign in again|authentication (?:required|failed)|auth login|please (?:sign|log) in/i.test(text))
    return undefined;
  const m = text.match(/\b(Claude|Codex|Gemini)\b/i);
  return m ? (m[1]!.toLowerCase() as "claude" | "codex" | "gemini") : undefined;
}

