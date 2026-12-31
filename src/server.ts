import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { openLedger, type Row, type State } from './ledger.ts';
import { LetterInput, lookup, mailUrl, post } from './mail.ts';

const ledger = openLedger();
const url = mailUrl();

const NEXT: Record<State, string> = {
  sending: 'A send is in progress. Do not send this message again; call check_message in a minute.',
  sent: 'The mail server has this letter. Do not send it again.',
  not_sent: 'The letter did not go out. You may call send_message again with the same id, recipient and text.',
  unknown: 'Nobody knows yet whether the letter went out. Do not send it again, under this id or a new one. Call check_message; if it stays unknown, ask a person to settle it.',
};
const REFUSED = {
  id_reused: 'This id already belongs to another message. For a different message, use a new id.',
  duplicate_message: 'This message is already recorded under previousId. Do not send it under a new id; use previousId.',
  no_such_id: 'No message with this id is recorded here. Check the id.',
};

const reply = (body: Record<string, unknown>, isError = false) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(body) }],
  structuredContent: body,
  isError,
});
const refusal = (error: keyof typeof REFUSED, facts: Record<string, unknown>) => reply({ error, ...facts, next: REFUSED[error] }, true);
const answer = ({ id, state, attempt, receipt, decidedBy }: Row, extra = {}) =>
  reply({ id, state, attempt, receipt, decidedBy, ...extra, next: NEXT[state] });

serveStdio(() => {
  const server = new McpServer({ name: 'never-send-twice', version: '0.1.0' });

  server.registerTool('send_message', {
    description: 'Send one letter. Choose an id for the message and keep it: repeating the call with the same id is safe and never sends a second letter.',
    inputSchema: LetterInput,
  }, async ({ id, to, text }) => {
    const { kind, row } = ledger.claim(id, to, text); // Committed before the letter leaves.
    if (kind === 'id_reused') return refusal(kind, { id });
    if (kind === 'duplicate_message') return refusal(kind, { id, previousId: row.id, state: row.state });
    if (kind === 'stored') return answer(row);
    return answer(ledger.settle(row, await post(url, row, ledger.timeoutMs)));
  });

  server.registerTool('check_message', {
    description: 'Ask what happened to a message. It never sends anything. If the state is unknown, it looks for the letter at the mail server once.',
    inputSchema: z.strictObject({ id: z.string().min(1) }),
  }, async ({ id }) => {
    const row = ledger.read(id);
    if (!row) return refusal('no_such_id', { id });
    if (row.state !== 'unknown') return answer(row);
    const result = await lookup(url, row.ref, ledger.timeoutMs);
    // Not finding it proves nothing: the letter may still be in a queue.
    return answer(result.kind === 'found' ? ledger.settle(row, result) : ledger.read(id)!, { lookup: result.kind });
  });

  return server;
});
