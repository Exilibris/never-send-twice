# Never send twice

An agent died while it was sending a letter to a person. Did the letter go out? If the agent just tries again, the person may get it twice. This small MCP server writes the letter down before sending it, says "unknown" when it cannot tell, and refuses to send again until evidence or a person settles it.

**This is not exactly once. It is at most once, and honest about the unknown.**

```mermaid
flowchart LR
  agent["agent<br/>(MCP client)"] -->|"send_message, check_message"| server["MCP server<br/>stdio"]
  server -->|"1. claim, commit"| ledger[("ledger<br/>node:sqlite")]
  server -->|"2. post, look up"| mail["mail server"]
  server -->|"3. record the outcome"| ledger
  human["person"] -->|"npm run resolve"| ledger
```

The order is the whole idea. The claim is committed before the letter leaves, so a crash can leave a claim without a known outcome, but never a letter without a claim.

## Run it

Node 22.18 or newer. No API key, no account: the mail server is a local fake.

```bash
npm install
npm run demo
```

The demo takes a few seconds. It kills a real server process with `kill -9` after the mail server has the letter and before it answers. Then a new server starts and the agent tries again.

```
sender  scene    letters
naive   crash    2
ours    crash    1
ours    refusal  1
```

The same claims as tests: `npm test`. Types: `npm run typecheck`.

To use the server with your own MCP client, start `node src/server.ts` over stdio with these variables:

| Variable | Meaning |
|---|---|
| `MAIL_URL` | address of a mail server that speaks the two requests in `src/mail.ts` |
| `LEDGER_PATH` | the ledger file, `.state/ledger.db` by default |
| `SEND_TIMEOUT_MS` | how long to wait for mail, 30000 by default |

When a message stays unknown, a person looks into it and decides, with the same `LEDGER_PATH`:

```bash
npm run resolve -- list
npm run resolve -- welcome-1 sent
npm run resolve -- welcome-1 not-sent
```

## What the agent sees

`send_message { id, to, text }` and `check_message { id }`. Nothing lets the agent declare a letter delivered or force a second send.

| State | Meaning | What the agent may do |
|---|---|---|
| `sending` | a send is in progress | check later |
| `sent` | the mail server has the letter; final | nothing more |
| `not_sent` | mail said no, or nobody was listening | send again with the same id |
| `unknown` | anything else: a timeout, a crash, an unreadable answer | check; if that does not help, ask a person |

## What it shows

| Idea | Where | Test |
|---|---|---|
| Write the claim before the side effect | `send_message` in `src/server.ts` | kill -9 after the letter left: ours says unknown |
| A control that shows the danger is real | `src/naive-server.ts` | the naive server sends it twice |
| "Unknown" is a state, not an error | `src/ledger.ts` | what can happen to "unknown" |
| A new id does not get around the rule | unique index in `src/ledger.ts` | a new id does not help |
| One winner between processes | `claim` in `src/ledger.ts` | two processes at the same moment |
| A slow answer cannot overwrite a newer attempt | `move` in `src/ledger.ts` | row 6: the old attempt cannot settle the new one |
| Only a clear "no" allows a retry | `src/mail.ts` | only a clear no counts as not sent |

## Design choices

- **A lookup can prove "sent", never "not sent".** If the mail server does not find the letter, it may still be in a queue, so the state stays `unknown`. Cost: a crash before the letter left also waits for a person.
- **The same recipient and text is the same message, forever.** Otherwise an agent that gets a refusal invents a new id and sends again. Cost: a legitimate repeat needs a different text, such as a date or an order number.
- **A deadline, not a process check.** Process ids get reused and mean nothing in another container. A claim with no outcome by its deadline becomes `unknown`. Cost: after a crash the agent hears `sending` until then. Saying `unknown` too early is harmless, because it never permits a send.
- **The ledger makes up the mail reference.** Ids like `welcome-1` could repeat in another ledger and give a false "sent". Cost: the mail server has to store the reference and find letters by it.
- **Nothing retries by itself.** No loop, no background job, and an HTTP redirect is an error. Cost: the agent has to ask again.
- **No rate limit.** The server is a child process of one client and has no network port. If you put it on a network, add limits per key, answered with 429 and `Retry-After`.

## Similar projects

The idea is not new. If your provider has idempotency keys, use them first. This small version is for channels that have none. As of 2026-12-31, from public pages only; I ran none of this code.

- [Retryproof](https://github.com/Krrishkumar125/retryproof) is the closest: an MCP gateway with an in-doubt state, a lookup, a human queue and its own `kill -9` test. It covers more than this example, but a new key is a new operation there. Here the same message under a new id is refused.
- [Mycelium](https://github.com/mycelium-labs/mycelium) is a Python runtime with an `UNKNOWN` state, reconcilers and release by an operator.
- [agent-ledger](https://pypi.org/project/agent-ledger/) is a Python ledger on Postgres. Its key is a hash of the workflow, the tool and the arguments.
- [Resend idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys): the provider itself drops repeats for 24 hours.

## Limits

- **A person can be wrong.** If they say `not-sent` about a letter that did go out, or while a frozen sender may still wake up, the retry makes a second one. Within one ledger this is the only way to a duplicate.
- The guard covers one ledger file on a local disk. A second ledger, a deleted file or another mail tool goes around it.
- A reworded message with a new id passes as a new message.
- An agent with shell access could run `resolve` itself. Keep it where the agent has no shell.
- "Sent" means the mail server accepted the letter, not that anyone received or read it.
- The mail server is a fake. SMTP has no lookup, so there every `unknown` goes to a person.
- The tests prove a killed process, not a power cut.
