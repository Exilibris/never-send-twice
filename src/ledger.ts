import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type State = 'sending' | 'sent' | 'not_sent' | 'unknown';
export type Row = {
  id: string; ref: string; to: string; text: string;
  state: State; attempt: number; deadline: number;
  receipt: string | null; decidedBy: 'mail' | 'lookup' | 'human' | null;
};
/** What we learned from the mail server: its reply to a post, or a letter "found" by a lookup. */
export type Answer = { kind: 'accepted' | 'found'; receipt: string } | { kind: 'refused' | 'unclear' };
/** Only "claimed" gives the right to post. */
export type Claim = { kind: 'claimed' | 'stored' | 'id_reused' | 'duplicate_message'; row: Row };

const BUSY_WAIT_MS = 5000;
const COLUMNS = 'id, ref, recipient as "to", text, state, attempt, deadline, receipt, decided_by as decidedBy';

// The recipient is compared without case and outer spaces, the text exactly.
const hashOf = (to: string, text: string) =>
  createHash('sha256').update(JSON.stringify([to.trim().toLowerCase(), text])).digest('hex');

export class Ledger {
  private readonly db: DatabaseSync;
  readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(path: string, timeoutMs: number, now: () => number = Date.now) {
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('SEND_TIMEOUT_MS must be a positive whole number');
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.db = new DatabaseSync(path, { timeout: BUSY_WAIT_MS });
    this.db.exec(`
      create table if not exists messages (
        id text primary key, ref text not null unique, hash text not null,
        recipient text not null, text text not null,
        state text not null check (state in ('sending', 'sent', 'not_sent', 'unknown')),
        attempt integer not null, deadline integer not null,
        receipt text, decided_by text
      ) strict;
      create unique index if not exists one_row_per_message on messages (hash);`);
  }

  /** Commit the intent to send. The unique keys pick one winner, also between processes. */
  claim(id: string, to: string, text: string): Claim {
    const hash = hashOf(to, text);
    const deadline = this.now() + this.timeoutMs;
    const claimed = { state: 'sending', deadline, receipt: null, decidedBy: null } as const;
    const ref = randomUUID();
    const inserted = this.write(
      `insert into messages (id, ref, hash, recipient, text, state, attempt, deadline)
       values (?, ?, ?, ?, ?, 'sending', 1, ?) on conflict do nothing`,
      id, ref, hash, to, text, deadline,
    );
    if (inserted) return { kind: 'claimed', row: { id, ref, to, text, attempt: 1, ...claimed } };

    const row = this.read(id);
    if (!row) return { kind: 'duplicate_message', row: this.find('hash', hash)! };
    if (hashOf(row.to, row.text) !== hash) return { kind: 'id_reused', row };
    const attempt = row.attempt + 1;
    const retried = row.state === 'not_sent' && this.write(
      `update messages set state = 'sending', attempt = ?, deadline = ?, receipt = null, decided_by = null
       where id = ? and attempt = ? and state = 'not_sent'`,
      attempt, deadline, id, row.attempt,
    );
    if (retried) return { kind: 'claimed', row: { ...row, attempt, ...claimed } };
    return { kind: 'stored', row: this.read(id)! };
  }

  /** Record what mail said about this attempt, even if it said it late. */
  settle(row: Row, answer: Answer): Row {
    if (answer.kind === 'accepted') this.move(row, ['sending', 'unknown', 'not_sent'], 'sent', 'mail', answer.receipt);
    else if (answer.kind === 'found') this.move(row, ['unknown'], 'sent', 'lookup', answer.receipt);
    else if (answer.kind === 'refused') this.move(row, ['sending', 'unknown'], 'not_sent', 'mail');
    else this.move(row, ['sending'], 'unknown', null);
    return this.read(row.id)!;
  }

  /** A person says what happened. */
  resolve(id: string, verdict: 'sent' | 'not_sent'): Row {
    const row = this.read(id);
    if (!row) throw new Error(`No message with id ${JSON.stringify(id)}`);
    if (!this.move(row, ['unknown'], verdict, 'human')) throw new Error(`The state is "${this.read(id)!.state}"; only "unknown" can be resolved`);
    return this.read(id)!;
  }

  read(id: string): Row | undefined {
    return this.find('id', id);
  }

  unknowns(): Row[] {
    const rows = this.db.prepare(`select id from messages where state in ('sending', 'unknown') order by rowid`).all();
    return rows.map((row) => this.read(row.id as string)!).filter((row) => row.state === 'unknown');
  }

  // Whoever reads a claim after its deadline records that its outcome is unknown.
  private find(key: 'id' | 'hash', value: string): Row | undefined {
    const row = this.db.prepare(`select ${COLUMNS} from messages where ${key} = ?`).get(value) as Row | undefined;
    if (row?.state !== 'sending' || row.deadline > this.now()) return row && { ...row };
    this.move(row, ['sending'], 'unknown', null);
    return this.find(key, value);
  }

  // Names the attempt and the expected state, so a slow process cannot overwrite newer facts.
  private move(row: Row, from: State[], to: State, by: Row['decidedBy'], receipt: string | null = null): boolean {
    return this.write(
      `update messages set state = ?, decided_by = ?, receipt = ?
       where id = ? and attempt = ? and state in (${from.map((state) => `'${state}'`).join(', ')})`,
      to, by, receipt, row.id, row.attempt,
    );
  }

  // Each write is one statement and its own transaction: when run() returns, it is committed.
  private write(sql: string, ...values: (string | number | null)[]): boolean {
    return Number(this.db.prepare(sql).run(...values).changes) === 1;
  }
}

/** The server and the person's command open the same file. */
export const ledgerPath = process.env.LEDGER_PATH ?? '.state/ledger.db';
export function openLedger(): Ledger {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  return new Ledger(ledgerPath, Number(process.env.SEND_TIMEOUT_MS ?? 30_000));
}
