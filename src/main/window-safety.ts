/**
 * Safe windows: one policy for every window or view Cobble opens.
 *
 * - No window ever gets Node access: no Node integration, context isolation
 *   on, sandboxed, no <webview> tags. Only Cobble's own screens get the preload.
 * - Each kind has a content security policy: Cobble's own screens use the
 *   strict app policy; pages Cobble does not own (a provider's sign-in, the
 *   user's project in a preview or stage) get extra rules added to theirs
 *   (no plugins, no framing by others, no base-URL tricks).
 * - Navigation stays on the kind's allowed hosts; anything else is refused
 *   (https links open in the user's browser). Pop-ups, permissions such as
 *   camera or location, and downloads are refused.
 */
import { hostAllowed, type SignInAgent } from "../core/sign-in";

export type WindowKind = "app" | "chat" | "companion" | "sign-in" | "preview" | "stage";
export const WINDOW_KINDS: readonly WindowKind[] = ["app", "chat", "companion", "sign-in", "preview", "stage"];

/** Cobble's own screens (kept equal to the policy in src/renderer/index.html). */
export const APP_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: file:; media-src 'self' blob:; connect-src 'self' ws://127.0.0.1:5173; object-src 'none'; base-uri 'none'";
/** Added to pages Cobble does not own. */
export const EXTERNAL_CSP = "object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

export interface WindowContext {
  agent?: SignInAgent;
  /** The local port of the project for preview and stage windows. */
  port?: number;
  /** Cobble's own page, for the app kinds. */
  appUrl?: string;
}

export function isAppKind(kind: WindowKind): boolean {
  return kind === "app" || kind === "chat" || kind === "companion";
}

export function windowPreferences(kind: WindowKind, preload?: string) {
  return {
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    contextIsolation: true,
    sandbox: true,
    webviewTag: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    ...(isAppKind(kind) && preload ? { preload } : {}),
    ...(isAppKind(kind) ? {} : { partition: `persist:cobble-${kind}` }),
  };
}

export function windowCsp(kind: WindowKind): string {
  return isAppKind(kind) ? APP_CSP : EXTERNAL_CSP;
}

/** Whether a window of this kind may show a URL. */
export function navigationAllowed(kind: WindowKind, url: string, ctx: WindowContext = {}): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (isAppKind(kind)) return !!ctx.appUrl && url.split("#")[0] === ctx.appUrl.split("#")[0];
  if (kind === "sign-in") return !!ctx.agent && hostAllowed(ctx.agent, url);
  // preview and stage: only the user's project on this PC, on its own port.
  return (
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
    (ctx.port === undefined || Number(parsed.port) === ctx.port)
  );
}

/** Adds a kind's policy to a page's response headers. */
export function withCsp(kind: WindowKind, headers: Record<string, string[] | string | undefined>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let existing: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const list = Array.isArray(v) ? v : [v];
    if (k.toLowerCase() === "content-security-policy") existing = list;
    else out[k] = list;
  }
  out["Content-Security-Policy"] = isAppKind(kind) ? [APP_CSP] : [...existing, EXTERNAL_CSP];
  return out;
}

/** The parts of Electron's WebContents this needs (so it can be tested without Electron). */
export interface GuardedContents {
  on(event: "will-navigate" | "will-redirect" | "will-attach-webview", listener: (event: { preventDefault(): void }, url: string) => void): unknown;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
  loadURL?(url: string): Promise<void>;
  session?: {
    setPermissionRequestHandler(handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void): void;
    setPermissionCheckHandler?(handler: () => boolean): void;
    on?(event: "will-download", listener: (event: { preventDefault(): void }) => void): unknown;
    webRequest?: {
      onHeadersReceived(listener: (details: { responseHeaders?: Record<string, string[]> }, callback: (response: { responseHeaders: Record<string, string[]> }) => void) => void): void;
    };
  };
}

/**
 * Applies a kind's guards to a window's contents. `ctx` is read on every
 * navigation, so a sign-in window can move to another provider.
 */
export function guardContents(
  contents: GuardedContents,
  kind: WindowKind,
  ctx: () => WindowContext,
  openExternal: (url: string) => void = () => undefined,
): void {
  const allowed = (url: string) => navigationAllowed(kind, url, ctx());
  const outside = (url: string) => {
    if (/^https:\/\//i.test(url)) openExternal(url);
  };
  contents.on("will-navigate", (event, url) => {
    if (allowed(url)) return;
    event.preventDefault();
    outside(url);
  });
  contents.on("will-redirect", (event, url) => {
    if (!allowed(url)) event.preventDefault();
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    // A provider's sign-in may open its next step in a pop-up: it stays in this window.
    if (!isAppKind(kind) && allowed(url)) void contents.loadURL?.(url);
    else outside(url);
    return { action: "deny" };
  });
  const session = contents.session;
  if (!session) return;
  session.setPermissionRequestHandler((_c, _permission, callback) => callback(false));
  session.setPermissionCheckHandler?.(() => false);
  session.on?.("will-download", (event) => event.preventDefault());
  if (!isAppKind(kind))
    session.webRequest?.onHeadersReceived((details, callback) => callback({ responseHeaders: withCsp(kind, details.responseHeaders ?? {}) }));
}
