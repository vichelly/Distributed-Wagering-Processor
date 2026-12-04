import type { Subprocess } from 'bun';
import { join } from 'node:path';
import { waitFor } from './app';
import type { TestEnvironment } from './environment';

const MAIN = join(import.meta.dir, '..', '..', 'src', 'main.ts');

export interface ServiceProcess {
  readonly baseUrl: string;
  readonly process: Subprocess;
  /** SIGTERM and wait for exit (graceful shutdown). */
  stop(): Promise<number | null>;
  /** SIGKILL: the process dies without any cleanup (crash). */
  kill(): Promise<void>;
}

let nextPort = 4100 + Math.floor(Math.random() * 500);

/** Starts the service as a separate OS process (real multi-instance behaviour). */
export async function spawnService(env: TestEnvironment, overrides: Record<string, string> = {}): Promise<ServiceProcess> {
  const port = nextPort++;
  const child = Bun.spawn(['bun', MAIN], {
    env: env.processEnv({ PORT: String(port), ...overrides }),
    stdout: process.env.TEST_LOG_LEVEL ? 'inherit' : 'ignore',
    stderr: 'inherit',
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    if (child.exitCode !== null) {
      throw new Error(`service exited with ${child.exitCode}`);
    }
    const response = await fetch(`${baseUrl}/health/ready`).catch(() => undefined);
    return response?.status === 200;
  }, 30_000, 100);
  return {
    baseUrl,
    process: child,
    async stop() {
      child.kill('SIGTERM');
      return child.exited;
    },
    async kill() {
      child.kill('SIGKILL');
      await child.exited;
    },
  };
}
