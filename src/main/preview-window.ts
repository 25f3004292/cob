/**
 * The live preview's side view: the project's own dev server page, in a
 * sandboxed view with no Node access that may only show the project on this
 * PC (see window-safety.ts). Reload, open in the browser, expand, resize,
 * close (which stops the dev server); screenshots for agents.
 */
import { writeFile } from "node:fs/promises";
import { BrowserWindow, WebContentsView, shell } from "electron";
import { guardContents, windowPreferences, type GuardedContents } from "./window-safety";

export interface PreviewPanelState {
  open: boolean;
  expanded: boolean;
  width: number;
  url?: string;
}

export const PREVIEW_HEADER = 40;

export class PreviewWindow {
  private view: WebContentsView | null = null;
  private port?: number;
  state: PreviewPanelState = { open: false, expanded: false, width: 560 };

  constructor(
    private readonly window: BrowserWindow,
    private readonly notify: (state: PreviewPanelState) => void,
    private readonly onClose: () => void,
  ) {
    window.on("resize", () => this.layout());
  }

  open(url: string): void {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(parsed.hostname)) throw new Error("Only the project on this PC can be previewed.");
    this.port = Number(parsed.port);
    if (!this.view) {
      this.view = new WebContentsView({ webPreferences: windowPreferences("preview") });
      guardContents(this.view.webContents as unknown as GuardedContents, "preview", () => ({ ...(this.port ? { port: this.port } : {}) }), (u) => void shell.openExternal(u));
      this.window.contentView.addChildView(this.view);
    }
    this.state = { ...this.state, open: true, url };
    void this.view.webContents.loadURL(url);
    this.layout();
    this.notify(this.state);
  }

  act(action: { kind: "close" | "expand" | "restore" | "reload" | "browser" } | { kind: "resize"; width: number }): PreviewPanelState {
    if (action.kind === "reload") this.view?.webContents.reload();
    else if (action.kind === "browser") {
      if (this.state.url) void shell.openExternal(this.state.url);
    } else if (action.kind === "expand") this.state = { ...this.state, expanded: true };
    else if (action.kind === "restore") this.state = { ...this.state, expanded: false };
    else if (action.kind === "resize") this.state = { ...this.state, expanded: false, width: Math.max(360, Math.round(action.width)) };
    else if (action.kind === "close") {
      if (this.view) {
        this.window.contentView.removeChildView(this.view);
        this.view.webContents.close();
        this.view = null;
      }
      this.state = { open: false, expanded: false, width: this.state.width };
      this.onClose();
    }
    this.layout();
    this.notify(this.state);
    return this.state;
  }

  /** Saves a picture of the preview. */
  async capture(file: string): Promise<void> {
    if (!this.view) throw new Error("The preview is not open.");
    await writeFile(file, (await this.view.webContents.capturePage()).toPNG());
  }

  private layout(): void {
    if (!this.view || this.window.isDestroyed()) return;
    const [width, height] = this.window.getContentSize();
    const w = this.state.expanded ? width! : Math.max(360, Math.min(this.state.width, width! - 240));
    this.view.setBounds({ x: width! - w, y: PREVIEW_HEADER, width: w, height: Math.max(0, height! - PREVIEW_HEADER) });
  }
}
