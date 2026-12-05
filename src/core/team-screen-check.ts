import { spawn } from "node:child_process";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";

export interface ScreenCheckInput {
  commit: string;
  dataFolder: string;
}
export type ScreenCheck = (
  input: ScreenCheckInput,
) => Promise<{ screenshot: string }>;

export function screenCheckPath(input: ScreenCheckInput): string {
  if (!/^[a-f0-9]{7,64}$/i.test(input.commit))
    throw new Error("Invalid screen-check commit");
  return resolve(input.dataFolder, "screens", `${input.commit}.png`);
}

/** Launch only the rebuilt desktop entry point, using its isolated smoke profile. */
export function createScreenCheck(options: {
  executable: string;
  appRoot: string;
  timeoutMs?: number;
}): ScreenCheck {
  return async (input) => {
    const screenshot = screenCheckPath(input);
    await mkdir(resolve(input.dataFolder, "screens"), { recursive: true });
    await rm(screenshot, { force: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      COBBLE_SMOKE_TEST: "1",
      COBBLE_SCREEN_CHECK_COMMIT: input.commit,
      COBBLE_SCREEN_CHECK_DATA_FOLDER: resolve(input.dataFolder),
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.COBBLE_RENDERER_URL;
    delete env.COBBLE_COMPANION_SMOKE_TEST;
    delete env.COBBLE_SHUTDOWN_SMOKE_TEST;
    try {
      await new Promise<void>((accept, reject) => {
        // package.json points at dist/main/main.cjs. Launch the package root so
        // Electron keeps app.getAppPath() correct for assets and worker paths.
        const child = spawn(options.executable, [resolve(options.appRoot)], {
          cwd: options.appRoot,
          env,
          windowsHide: true,
          stdio: ["ignore", "ignore", "pipe"],
        });
        let diagnostic = "";
        child.stderr?.on("data", (chunk: Buffer) => {
          diagnostic = (diagnostic + chunk.toString()).slice(-2000);
        });
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          // Wait for close before removing output: the child cannot write a
          // screenshot after the caller has received a timeout failure.
          child.kill("SIGKILL");
        }, options.timeoutMs ?? 45_000);
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once("close", (code, signal) => {
          clearTimeout(timer);
          if (timedOut) reject(new Error("Desktop screen check timed out"));
          else if (code === 0) accept();
          else
            reject(
              new Error(
                `Desktop screen check exited ${code ?? signal}: ${diagnostic}`,
              ),
            );
        });
      });
      const png = await readFile(screenshot);
      if (
        !png
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
        (await stat(screenshot)).size <= 8
      )
        throw new Error("Desktop screen check did not save a PNG");
      return { screenshot };
    } catch (error) {
      await rm(screenshot, { force: true });
      throw error;
    }
  };
}
