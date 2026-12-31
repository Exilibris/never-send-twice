import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { test, type TestContext } from 'node:test';
import { openStage, until, type Reply } from '../src/agent.ts';
import { listen } from '../src/fake-mail.ts';
import { post } from '../src/mail.ts';

const LETTER = { id: 'welcome-1', to: 'ann@example.com', text: 'Welcome aboard' };

async function setup(t: TestContext, timeoutMs = 30_000) {
  const stage = await openStage(timeoutMs);
  t.after(stage.close);
  return stage;
}
const facts = (reply: Reply) => [reply.state, reply.attempt, reply.receipt, reply.decidedBy, reply.lookup];

test('the agent gets two tools, and none of them can claim delivery or force a send', async (t) => {
  const agent = await (await setup(t)).start();
  const { tools } = await agent.client.listTools();
  const inputs = tools.map((tool) => [tool.name, Object.keys(tool.inputSchema.properties ?? {})]);
  assert.deepEqual(inputs, [['send_message', ['id', 'to', 'text']], ['check_message', ['id']]]);
  const forced = await agent.client.callTool({ name: 'send_message', arguments: { ...LETTER, force: true } });
  assert.equal(forced.isError, true);
  assert.equal((await agent.check(LETTER.id)).error, 'no_such_id');
});

test('a repeat returns the same receipt, and a used id cannot carry another message', async (t) => {
  const { mail, start } = await setup(t);
  const agent = await start();
  const first = await agent.send(LETTER);
  assert.deepEqual(facts(first), ['sent', 1, 'receipt-1', 'mail', undefined]);
  assert.deepEqual(await agent.send(LETTER), first);
  assert.deepEqual(await agent.check(LETTER.id), first);
  assert.equal((await agent.send({ ...LETTER, text: 'Something else' })).error, 'id_reused');
  assert.equal((await agent.send({ ...LETTER, to: 'bob@example.com' })).error, 'id_reused');
  assert.equal(mail.mailbox.length, 1);
});

test('a new id does not help, whatever happened to the first one', async (t) => {
  const { mail, start } = await setup(t);
  const agent = await start();
  for (const [mode, state] of [['accept', 'sent'], ['refuse', 'not_sent'], ['garble', 'unknown']] as const) {
    mail.next(mode);
    assert.equal((await agent.send({ ...LETTER, id: mode, text: mode })).state, state);
    const { posts } = mail;
    const again = await agent.client.callTool({ name: 'send_message', arguments: { id: 'new', to: ' ANN@example.com', text: mode } });
    const refusal = again.structuredContent as Reply;
    assert.deepEqual([again.isError, refusal.error, refusal.previousId, refusal.state], [true, 'duplicate_message', mode, state]);
    assert.deepEqual(again.content, [{ type: 'text', text: JSON.stringify(again.structuredContent) }]);
    assert.equal(mail.posts, posts);
  }
});

test('only a clear no counts as not sent; other trouble is unclear and is not repeated', async () => {
  const trouble: Record<string, RequestListener> = {
    redirect: (_, response) => response.writeHead(307, { location: '/again' }).end(),
    reset: (request) => request.socket.destroy(),
    'error page': (_, response) => response.writeHead(500).end('{"accepted":false}'),
    'no receipt': (_, response) => response.end('{"accepted":true}'),
    timeout: () => {},
  };
  const names = Object.keys(trouble);
  let requests = 0;
  const server = createServer((request, response) => trouble[names[requests++]!]?.(request, response));
  const url = await listen(server);
  const send = () => post(url, { ref: 'r', to: 'a', text: 'b' }, 500);
  for (const name of names) assert.deepEqual(await send(), { kind: 'unclear' }, name);
  assert.equal(requests, names.length);
  server.close().closeAllConnections();
  assert.deepEqual(await send(), { kind: 'refused' }, 'nobody listens');
});

test('unknown stays unknown until a person decides, and a person decides nothing else', async (t) => {
  const { mail, start, person } = await setup(t);
  const agent = await start();
  mail.next('garble');
  mail.lookupWorks = false;
  await agent.send(LETTER);
  assert.deepEqual(facts(await agent.check(LETTER.id)), ['unknown', 1, null, null, 'unreachable']);
  assert.match((await person('list')).stdout, /welcome-1/);
  await person(LETTER.id, 'sent');
  assert.deepEqual(facts(await agent.check(LETTER.id)), ['sent', 1, null, 'human', undefined]);
  await assert.rejects(person(LETTER.id, 'not-sent'), /only "unknown"/);
  await assert.rejects(person('missing', 'sent'), /No message/);
  await assert.rejects(person(LETTER.id, 'maybe'), /Usage/);
});

test('two processes: while one is sending, the other cannot', async (t) => {
  const { mail, start } = await setup(t);
  const [a, b] = await Promise.all([start(), start()]);
  mail.next('hold');
  a.send(LETTER).catch(() => {}); // Never answered; the cleanup kills it.
  await until(() => mail.mailbox.length, (count) => count === 1);
  assert.equal((await b.send(LETTER)).state, 'sending');
  const again = await b.send({ ...LETTER, id: 'welcome-2' });
  assert.deepEqual([again.error, again.previousId, again.state], ['duplicate_message', LETTER.id, 'sending']);
  assert.equal(mail.posts, 1);
});

test('two processes at the same moment: one letter, and one more attempt after a refusal', async (t) => {
  const { mail, start } = await setup(t);
  const [a, b] = await Promise.all([start(), start()]);
  const both = (first: typeof LETTER, second = first) => Promise.all([a.send(first), b.send(second)]);
  for (let round = 1; round <= 5; round += 1) {
    const letter = { ...LETTER, id: `m-${round}`, text: `Round ${round}` };
    const { posts } = mail;
    await both(letter);
    assert.equal(mail.posts, posts + 1);
    const other = { ...letter, id: `a-${round}`, text: `Round ${round}, two ids` };
    const replies = await both(other, { ...other, id: `b-${round}` });
    assert.deepEqual(replies.map((reply) => reply.error).filter(Boolean), ['duplicate_message']);
    const refused = { ...letter, id: `r-${round}`, text: `Round ${round}, refused once` };
    mail.next('refuse');
    assert.equal((await a.send(refused)).state, 'not_sent');
    await both(refused);
    assert.deepEqual(facts(await b.check(refused.id)).slice(0, 2), ['sent', 2]);
    assert.equal(mail.posts, posts + 4);
  }
  assert.equal(mail.mailbox.length, 15);
});

// The control: if the naive sender does not send twice here, the kill missed the crash window.
test('kill -9 after the letter left: the naive server sends it twice', async (t) => {
  const { mail, start, crash } = await setup(t);
  await crash(LETTER, 'hold', 'naive-server.ts');
  assert.equal(mail.mailbox.length, 1);
  assert.equal((await (await start('naive-server.ts')).send(LETTER)).state, 'sent');
  assert.equal(mail.mailbox.length, 2);
});

test('kill -9 after the letter left: ours says unknown, refuses a new id, and finds the letter', async (t) => {
  const { mail, start, crash } = await setup(t, 1000);
  await crash(LETTER, 'hold');
  const agent = await start();
  const retry = await until(() => agent.send(LETTER), (reply) => reply.state !== 'sending');
  assert.deepEqual(facts(retry), ['unknown', 1, null, null, undefined]);
  assert.equal((await agent.send({ ...LETTER, id: 'welcome-2' })).previousId, LETTER.id);
  assert.deepEqual(facts(await agent.check(LETTER.id)), ['sent', 1, 'receipt-1', 'lookup', 'found']);
  assert.deepEqual([mail.posts, mail.mailbox.length], [1, 1]);
});

test('kill -9 and no letter: not finding it proves nothing, only a person allows the retry', async (t) => {
  const { mail, start, crash, person } = await setup(t, 1000);
  await crash(LETTER, 'stall');
  const agent = await start();
  await until(() => agent.send(LETTER), (reply) => reply.state !== 'sending');
  assert.deepEqual(facts(await agent.check(LETTER.id)), ['unknown', 1, null, null, 'not_found']);
  assert.equal((await agent.send(LETTER)).state, 'unknown');
  assert.equal(mail.mailbox.length, 0);
  await person(LETTER.id, 'not-sent');
  assert.deepEqual(facts(await agent.send(LETTER)), ['sent', 2, 'receipt-1', 'mail', undefined]);
  assert.equal(mail.mailbox.length, 1);
});
