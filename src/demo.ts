import { openStage, until, type Reply } from './agent.ts';

const LETTER = { id: 'welcome-1', to: 'ann@example.com', text: 'Welcome aboard' };
const say = (who: string, what: string) => console.log(`  ${who.padEnd(6)} ${what}`);
const tell = (reply: Reply) =>
  reply.error ? `refused, ${reply.error}: already recorded as ${reply.previousId}` : `${reply.state}${reply.receipt ? `, ${reply.receipt}` : ''}`;
const table = ['sender  scene    letters'];

async function scene(sender: string, name: string, expected: number, play: (stage: Awaited<ReturnType<typeof openStage>>) => Promise<void>) {
  console.log(`\n${sender}: ${name}`);
  const stage = await openStage(1000);
  await play(stage).finally(stage.close);
  const letters = stage.mail.mailbox.length;
  table.push(`${sender.padEnd(8)}${name.padEnd(9)}${letters}${letters === expected ? '' : `  WRONG, expected ${expected}`}`);
  if (letters !== expected) process.exitCode = 1;
}

for (const [sender, script, expected] of [['naive', 'naive-server.ts', 2], ['ours', 'server.ts', 1]] as const) {
  await scene(sender, 'crash', expected, async ({ start, crash }) => {
    await crash(LETTER, 'hold', script);
    say('mail', 'has the letter, but has not answered yet');
    say('server', 'killed with SIGKILL');
    const agent = await start(script);
    say('agent', `sends ${LETTER.id} again: ${tell(await agent.send(LETTER))}`);
    if (sender === 'naive') return;
    const late = await until(() => agent.send(LETTER), (reply) => reply.state !== 'sending');
    say('agent', `sends it again after the deadline: ${tell(late)}`);
    say('agent', `tries a new id, welcome-2: ${tell(await agent.send({ ...LETTER, id: 'welcome-2' }))}`);
    say('agent', `checks ${LETTER.id} at the mail server: ${tell(await agent.check(LETTER.id))}`);
  });
}

await scene('ours', 'refusal', 1, async ({ mail, start }) => {
  const agent = await start();
  mail.next('refuse');
  say('agent', `sends ${LETTER.id}: ${tell(await agent.send(LETTER))}`);
  say('agent', `sends ${LETTER.id} again: ${tell(await agent.send(LETTER))}`);
});

console.log(`\n${table.join('\n')}`);
