import { ledgerPath, openLedger } from './ledger.ts';

// For a person only. The agent has no tool that reaches this.
const USAGE = `Usage:
  npm run resolve -- list
  npm run resolve -- <id> sent       the letter did go out
  npm run resolve -- <id> not-sent   it did not; the agent may send it again`;

const [id, verdict, ...rest] = process.argv.slice(2);
try {
  if (id === 'list' && verdict === undefined) {
    const rows = openLedger().unknowns();
    for (const { id, attempt, to, text } of rows) console.log(JSON.stringify({ id, attempt, to, text }));
    console.log(`${rows.length} unknown in ${ledgerPath}`);
  } else if (id && (verdict === 'sent' || verdict === 'not-sent') && rest.length === 0) {
    const row = openLedger().resolve(id, verdict === 'sent' ? 'sent' : 'not_sent');
    console.log(`${JSON.stringify(row.id)} is now "${row.state}", decided by a person`);
  } else throw new Error(USAGE);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
