/**
 * The stage's browser: an offscreen, sandboxed Electron window with no Node
 * access that may only show the project on this PC (see window-safety.ts).
 * It reports each page's status, load time, console errors and links, and
 * can click, type and take screenshots for scenarios.
 */
import { writeFile } from "node:fs/promises";
import { BrowserWindow } from "electron";
import type { PageDriver, PageVisit } from "../core/stage/driver";
import { guardContents, windowPreferences, type GuardedContents } from "./window-safety";

export class ElectronStageDriver implements PageDriver {
  private win: BrowserWindow | null = null;
  private errors: string[] = [];
  private status = 0;

  private window(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      webPreferences: { ...windowPreferences("stage"), offscreen: true, backgroundThrottling: false },
    });
    guardContents(win.webContents as unknown as GuardedContents, "stage", () => ({}));
    win.webContents.on("console-message", (...args: unknown[]) => {
      // Newer Electron passes one event object; older ones (event, level, message).
      const first = args[0] as { level?: unknown; message?: unknown };
      const level = typeof first?.level === "string" ? first.level : args[1];
      const message = typeof first?.message === "string" ? first.message : args[2];
      if (level === "error" || level === 3) this.errors.push(String(message).slice(0, 300));
    });
    win.webContents.on("did-navigate", (_event, _url, code) => {
      this.status = typeof code === "number" && code > 0 ? code : this.status;
    });
    this.win = win;
    return win;
  }

  private run<T>(script: string): Promise<T> {
    return this.window().webContents.executeJavaScript(script, true) as Promise<T>;
  }

  async open(url: string): Promise<PageVisit> {
    const win = this.window();
    this.errors = [];
    this.status = 0;
    const started = Date.now();
    await Promise.race([
      win.loadURL(url),
      new Promise((_, reject) => setTimeout(() => reject(new Error("the page took more than 30 s to load")), 30_000)),
    ]);
    const loadMs = Date.now() - started;
    const [links, html] = await Promise.all([
      this.run<string[]>("[...document.querySelectorAll('a[href]')].map(a => a.href).slice(0, 500)").catch(() => []),
      this.run<string>("document.documentElement.outerHTML.slice(0, 500000)").catch(() => ""),
    ]);
    return { url, status: this.status || 200, loadMs, consoleErrors: [...this.errors], links, html };
  }

  text(): Promise<string> {
    return this.run<string>("document.body ? document.body.innerText : ''");
  }

  async click(selector: string): Promise<void> {
    const found = await this.run<boolean>(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
    if (!found) throw new Error(`nothing matches ${selector}`);
    await new Promise((r) => setTimeout(r, 150));
  }

  async type(selector: string, text: string): Promise<void> {
    const found = await this.run<boolean>(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`,
    );
    if (!found) throw new Error(`nothing matches ${selector}`);
  }

  async screenshot(file: string): Promise<boolean> {
    if (!this.win || this.win.isDestroyed()) return false;
    const image = await this.win.webContents.capturePage();
    await writeFile(file, image.toPNG());
    return true;
  }

  async close(): Promise<void> {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}
