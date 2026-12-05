/**
 * The sign-in side window: the provider's own sign-in page, shown on the
 * right of the app in a separate, sandboxed view with no Node access. It can
 * be resized, expanded to full size or closed, and only the provider's own
 * sign-in hosts can load in it; anything else opens in the user's browser.
 */
import { BrowserWindow, WebContentsView, shell } from "electron";
import { guardContents, windowPreferences, type GuardedContents } from "./window-safety";
import {
  signInPanelAction,
  signInPanelBounds,
  type SignInAgent,
  type SignInPanelState,
} from "../core/sign-in";

/** Height of the panel's header, drawn by the app's own screen. */
export const SIGN_IN_HEADER = 40;

export class SignInWindow {
  private view: WebContentsView | null = null;
  state: SignInPanelState = { open: false, expanded: false, width: 480 };

  constructor(
    private readonly window: BrowserWindow,
    private readonly notify: (state: SignInPanelState) => void,
  ) {
    window.on("resize", () => this.layout());
  }

  open(agent: SignInAgent, url: string): void {
    this.state = signInPanelAction(this.state, { kind: "open", agent, url });
    if (!this.view) {
      this.view = new WebContentsView({ webPreferences: windowPreferences("sign-in") });
      const contents = this.view.webContents;
      // Some providers refuse embedded browsers; present as plain Chrome.
      contents.setUserAgent(contents.getUserAgent().replace(/\s(?:Electron|cobble)\/\S+/gi, ""));
      guardContents(contents as unknown as GuardedContents, "sign-in", () => ({ ...(this.state.agent ? { agent: this.state.agent } : {}) }), (url) => void shell.openExternal(url));
      this.window.contentView.addChildView(this.view);
    }
    void this.view.webContents.loadURL(url);
    this.layout();
    this.notify(this.state);
  }

  act(action: { kind: "close" } | { kind: "expand" } | { kind: "restore" } | { kind: "resize"; width: number } | { kind: "browser" }): SignInPanelState {
    if (action.kind === "browser") {
      if (this.state.url) void shell.openExternal(this.state.url);
      return this.state;
    }
    this.state = signInPanelAction(this.state, action);
    if (!this.state.open && this.view) {
      this.window.contentView.removeChildView(this.view);
      this.view.webContents.close();
      this.view = null;
    }
    this.layout();
    this.notify(this.state);
    return this.state;
  }

  /** The agent finished signing in: the window closes by itself. */
  signedIn(agent: SignInAgent): void {
    if (this.state.open && this.state.agent === agent) this.act({ kind: "close" });
  }

  private layout(): void {
    if (!this.view || this.window.isDestroyed()) return;
    const [width, height] = this.window.getContentSize();
    const bounds = signInPanelBounds(this.state, { width: width!, height: height! }, SIGN_IN_HEADER);
    if (bounds) this.view.setBounds(bounds);
  }
}
