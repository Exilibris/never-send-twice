import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { LetterInput, mailUrl, post } from './mail.ts';

// The control: the same tool, posting straight to mail and remembering nothing.
serveStdio(() => {
  const server = new McpServer({ name: 'naive-sender', version: '0.1.0' });
  server.registerTool('send_message', { description: 'Send one letter.', inputSchema: LetterInput }, async ({ id, to, text }) => {
    const answer = await post(mailUrl(), { ref: randomUUID(), to, text }, 30_000);
    const body = { id, state: answer.kind === 'accepted' ? 'sent' : 'failed' };
    return { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body };
  });
  return server;
});
