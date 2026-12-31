import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { FakeMail } from './fake-mail.ts';

export type Reply = Partial<Record<'error' | 'id' | 'state' | 'receipt' | 'decidedBy' | 'lookup' | 'next' | 'previousId', string | null>> & { attempt?: number };
type Letter = { id: string; to: string; text: string };

const pathOf = (script: string) => fileURLToPath(new URL(script, import.meta.url));

/** The agent's side of MCP: start a server as a child process, call its tools, and kill -9 it. */
async function startAgent(script: string, env: Record<string, string>) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [pathOf(script)], env, stderr: 'ignore' });
  const client = new Client({ name: 'demo-agent', version: '0.1.0' });
  const closed = new Promise<void>((resolve) => { client.onclose = resolve; });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })).structuredContent as Reply;
  return {
    client,
    send: (letter: Letter) => call('send_message', letter),
    check: (id: string) => call('check_message', { id }),
    async kill() {
      if (transport.pid) process.kill(transport.pid, 'SIGKILL'); // No pid once it is dead.
      await closed;
    },
  };
}

/** A mail server, a new ledger file, and as many server processes as the caller starts. */
export async function openStage(timeoutMs: number) {
  const mail = await FakeMail.start();
  const dir = mkdtempSync(join(tmpdir(), 'never-send-twice-'));
  const env = { LEDGER_PATH: join(dir, 'ledger.db'), MAIL_URL: mail.url, SEND_TIMEOUT_MS: String(timeoutMs) };
  const agents: Awaited<ReturnType<typeof startAgent>>[] = [];
  const start = async (script = 'server.ts') => {
    const agent = await startAgent(script, env);
    agents.push(agent);
    return agent;
  };
  return {
    mail,
    start,
    /** Mail gets the post and says nothing; then the server process dies by kill -9. */
    async crash(letter: Letter, mode: 'hold' | 'stall', script?: string) {
      const agent = await start(script);
      const before = mail.posts;
      mail.next(mode);
      const lost = agent.send(letter).then(() => { throw new Error('The answer came before the kill'); }, () => {});
      await until(() => mail.posts, (count) => count > before);
      await agent.kill();
      await lost;
    },
    /** Run the person's command as a real process. Rejects when it exits non-zero. */
    person: (...args: string[]) => promisify(execFile)(process.execPath, [pathOf('resolve.ts'), ...args], { env: { ...process.env, ...env } }),
    async close() {
      await Promise.all(agents.map((agent) => agent.kill()));
      mail.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Ask again until the answer is the one we wait for. */
export async function until<T>(ask: () => T | Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (const end = Date.now() + 20_000; ; await sleep(50)) {
    const value = await ask();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Gave up waiting, last seen: ${JSON.stringify(value)}`);
  }
}
