import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';

type Mode = 'accept' | 'refuse' | 'hold' | 'stall' | 'garble';
type Letter = { ref: string; to: string; text: string };

/** Listen on a free local port and return the address. */
export async function listen(server: Server): Promise<string> {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A local mail server. Like ordinary mail, it accepts the same letter twice. */
export class FakeMail {
  readonly mailbox: (Letter & { receipt: string })[] = [];
  url = '';
  posts = 0;
  lookupWorks = true;
  private mode: Mode = 'accept';
  private readonly server = createServer((request, response) => void this.handle(request, response));

  static async start(): Promise<FakeMail> {
    const mail = new FakeMail();
    mail.url = await listen(mail.server);
    return mail;
  }

  /** What happens to the next letter. Later ones are accepted again. */
  next(mode: Mode): void {
    this.mode = mode;
  }

  close(): void {
    this.server.close().closeAllConnections();
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method === 'GET') {
      if (!this.lookupWorks) return void request.socket.destroy();
      const letter = this.mailbox.find(({ ref }) => request.url === `/letters/${ref}`);
      return void response.end(JSON.stringify(letter ? { found: true, receipt: letter.receipt } : { found: false }));
    }
    const letter = (await json(request)) as Letter;
    const { mode } = this;
    this.mode = 'accept';
    this.posts += 1;
    if (mode === 'refuse') return void response.end(JSON.stringify({ accepted: false }));
    if (mode === 'stall') return;
    const receipt = `receipt-${this.mailbox.length + 1}`;
    this.mailbox.push({ ...letter, receipt });
    if (mode === 'hold') return;
    response.end(mode === 'garble' ? '<html>Bad gat' : JSON.stringify({ accepted: true, receipt }));
  }
}
