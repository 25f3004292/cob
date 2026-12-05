/**
 * CobbleService methods: the live preview of the project (its own dev server,
 * shown in the app). The desktop app shows the page and takes screenshots.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CobbleService } from "./service";
import { PreviewServer, previewCommand, type PreviewStatus } from "./preview";

const servers = new WeakMap<CobbleService, PreviewServer>();

export interface PreviewMethods {
  previewServer(this: CobbleService): PreviewServer;
  /** Starts the project's dev server for the preview and returns its address. */
  startPreview(this: CobbleService, teamId?: string): Promise<PreviewStatus>;
  stopPreview(this: CobbleService): PreviewStatus;
  previewStatus(this: CobbleService): PreviewStatus;
  /** The user's saved preview command for the project ("" to use dev/start). */
  savePreviewCommand(this: CobbleService, command: string, teamId?: string): string;
  /** A picture of the preview, saved under the data folder (agents can ask for one). */
  previewScreenshot(this: CobbleService): Promise<string>;
}

export const previewMethods: PreviewMethods = {
  previewServer(this: CobbleService): PreviewServer {
    let server = servers.get(this);
    if (!server) {
      server = new PreviewServer();
      servers.set(this, server);
    }
    return server;
  },

  async startPreview(this: CobbleService, teamId: string = this.teamId()): Promise<PreviewStatus> {
    const workspace = this.workspaceOf(teamId);
    const saved = this.store.setting<string | null>(`teamPreviewCommand:${teamId}`, null);
    const found = previewCommand(workspace, saved);
    if (!found) throw new Error("No way to preview this project was found. Add a dev or start script, or save a preview command.");
    await this.previewServer().start(workspace, found.command);
    this.emit("preview", this.previewServer().status());
    return this.previewServer().status();
  },

  stopPreview(this: CobbleService): PreviewStatus {
    this.previewServer().stop();
    this.emit("preview", this.previewServer().status());
    return this.previewServer().status();
  },

  previewStatus(this: CobbleService): PreviewStatus {
    return this.previewServer().status();
  },

  savePreviewCommand(this: CobbleService, command: string, teamId: string = this.teamId()): string {
    const clean = String(command ?? "").trim().slice(0, 300);
    if (/[\r\n\0]/.test(clean)) throw new Error("The preview command is one line.");
    this.store.set(`teamPreviewCommand:${teamId}`, clean || null);
    return clean;
  },

  async previewScreenshot(this: CobbleService): Promise<string> {
    if (!this.previewCapture) throw new Error("Screenshots of the preview are taken in the desktop app.");
    const dir = join(dirname(this.databaseFile || "."), "preview");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `preview-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
    await this.previewCapture(file);
    return file;
  },
};
