import { type Runtime, loadRuntime } from "../runtime/createRuntime.js";

/**
 * Run one command against the runtime and release it afterwards. Closing is
 * what turns this process's open log segment into a closed one that other
 * machines can read, so it happens even when the command fails.
 */
export async function withRuntime<T>(run: (runtime: Runtime) => Promise<T>): Promise<T> {
  const runtime = await loadRuntime();
  try {
    return await run(runtime);
  } finally {
    await runtime.close();
  }
}
