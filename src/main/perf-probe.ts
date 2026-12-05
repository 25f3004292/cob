export interface PerfProbeDependencies {
  settle(milliseconds: number): Promise<void>;
  workingSets(): number[];
  launchedAt: number;
  output(line: string): void;
}

/** Opt-in only. Working set is the sum of Electron app processes, in bytes. */
export async function finishPerfProbe(
  readyAt: number,
  dependencies?: PerfProbeDependencies,
): Promise<void> {
  if (!dependencies) {
    const { app } = await import("electron");
    dependencies = {
      settle: (milliseconds) =>
        new Promise((resolve) => setTimeout(resolve, milliseconds)),
      workingSets: () =>
        app.getAppMetrics().map((process) => process.memory.workingSetSize),
      launchedAt: Number(process.env.COBBLE_PERF_LAUNCHED_AT),
      output: console.log,
    };
  }
  await dependencies.settle(5000);
  const workingSets = dependencies.workingSets();
  if (
    !workingSets.length ||
    workingSets.some((size) => !Number.isFinite(size) || size < 0)
  )
    throw new Error("Desktop memory is unavailable");
  const workingSetBytes = workingSets.reduce(
    (total, size) => total + size * 1024,
    0,
  );
  const launchedAt = dependencies.launchedAt;
  if (
    !Number.isFinite(launchedAt) ||
    launchedAt <= 0 ||
    readyAt < launchedAt ||
    workingSetBytes <= 0
  )
    throw new Error("Desktop measurement is unavailable");
  dependencies.output(
    "COBBLE_DESKTOP_PERF " +
      JSON.stringify({ launchedAt, readyAt, workingSetBytes }),
  );
}
