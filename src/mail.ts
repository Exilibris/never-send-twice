import { z } from 'zod';
import type { Answer } from './ledger.ts';

/** What an agent passes to send_message. Strict, so an invented "force" is an error and not ignored. */
export const LetterInput = z.strictObject({ id: z.string().min(1), to: z.string().trim().min(1), text: z.string().min(1) });

const receipt = z.string().min(1);
const Posted = z.union([z.object({ accepted: z.literal(true), receipt }), z.object({ accepted: z.literal(false) })]);
const Found = z.union([z.object({ found: z.literal(true), receipt }), z.object({ found: z.literal(false) })]);

// One request, never repeated, on a new connection: a dead reused one hides that nobody is listening.
const headers = { 'content-type': 'application/json', connection: 'close' };
async function ask(url: string, timeoutMs: number, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(url, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export async function post(url: string, letter: { ref: string; to: string; text: string }, timeoutMs: number): Promise<Answer> {
  try {
    const body = JSON.stringify({ ref: letter.ref, to: letter.to, text: letter.text });
    const reply = Posted.parse(await ask(`${url}/letters`, timeoutMs, { method: 'POST', body }));
    return reply.accepted ? { kind: 'accepted', receipt: reply.receipt } : { kind: 'refused' };
  } catch (error) {
    // Nobody was listening, so the letter never left. After any other failure it may have.
    const { cause } = error as { cause?: { code?: string } };
    return { kind: cause?.code === 'ECONNREFUSED' ? 'refused' : 'unclear' };
  }
}

export async function lookup(url: string, ref: string, timeoutMs: number): Promise<{ kind: 'found'; receipt: string } | { kind: 'not_found' | 'unreachable' }> {
  try {
    const reply = Found.parse(await ask(`${url}/letters/${ref}`, timeoutMs));
    return reply.found ? { kind: 'found', receipt: reply.receipt } : { kind: 'not_found' };
  } catch {
    return { kind: 'unreachable' };
  }
}

export function mailUrl(): string {
  const url = process.env.MAIL_URL ?? '';
  if (!URL.canParse(url)) throw new Error('Set MAIL_URL to the address of the mail server');
  return url.replace(/\/+$/, '');
}
