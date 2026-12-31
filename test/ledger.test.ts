import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ledger, type Row, type State } from '../src/ledger.ts';

const TIMEOUT = 1000;
const STATES = ['sending', 'sent', 'not_sent', 'unknown'] as const;

// A ledger in memory with a clock the test moves by hand.
function setup() {
  const clock = { now: 1_000_000 };
  const ledger = new Ledger(':memory:', TIMEOUT, () => clock.now);
  const claim = (id = 'a', to = 'ann@example.com', text = 'Hi'): Row => {
    const result = ledger.claim(id, to, text);
    assert.equal(result.kind, 'claimed');
    return result.row;
  };
  // Bring message "a" to a state the way real traffic would.
  const reach = (state: State): Row => {
    const row = claim();
    if (state === 'sending') return row;
    if (state === 'sent') return ledger.settle(row, { kind: 'accepted', receipt: 'r-1' });
    return ledger.settle(row, { kind: state === 'not_sent' ? 'refused' : 'unclear' });
  };
  return { clock, ledger, claim, reach };
}

const facts = (row: Row | undefined) => row && [row.state, row.attempt, row.receipt, row.decidedBy];

test('row 1: a new message is claimed as sending, with its own mail reference', () => {
  const { ledger, claim } = setup();
  const row = claim();
  assert.deepEqual(facts(row), ['sending', 1, null, null]);
  assert.deepEqual(ledger.read('a'), row);
  assert.notEqual(claim('b', 'bob@example.com').ref, row.ref);
});

type Event = [name: string, apply: (ledger: Ledger, row: Row) => Row, receipt: string | null, by: Row['decidedBy']];
const EVENTS: Event[] = [
  ['mail accepted', (ledger, row) => ledger.settle(row, { kind: 'accepted', receipt: 'r-2' }), 'r-2', 'mail'],
  ['mail refused', (ledger, row) => ledger.settle(row, { kind: 'refused' }), null, 'mail'],
  ['mail unclear', (ledger, row) => ledger.settle(row, { kind: 'unclear' }), null, null],
  ['lookup found', (ledger, row) => ledger.settle(row, { kind: 'found', receipt: 'r-3' }), 'r-3', 'lookup'],
  ['person: sent', (ledger, row) => ledger.resolve(row.id, 'sent'), null, 'human'],
  ['person: not sent', (ledger, row) => ledger.resolve(row.id, 'not_sent'), null, 'human'],
];
// One column per event above. A dash: nothing changes.
const AFTER: Record<State, (State | '-')[]> = {
  sending: ['sent', 'not_sent', 'unknown', '-', '-', '-'],
  unknown: ['sent', 'not_sent', '-', 'sent', 'sent', 'not_sent'],
  not_sent: ['sent', '-', '-', '-', '-', '-'],
  sent: ['-', '-', '-', '-', '-', '-'],
};

for (const state of STATES) {
  test(`rows 2-4, 7-9: what can happen to "${state}"`, () => {
    for (const [column, [name, apply, receipt, by]] of EVENTS.entries()) {
      const { ledger, reach } = setup();
      const before = reach(state);
      const expected = AFTER[state][column]!;
      if (name.startsWith('person') && expected === '-') assert.throws(() => apply(ledger, before), /only "unknown"/);
      else apply(ledger, before);
      assert.deepEqual(facts(ledger.read('a')), expected === '-' ? facts(before) : [expected, 1, receipt, by], name);
    }
  });
}

test('row 5: a sender that never reported becomes unknown at the deadline, for every reader', () => {
  const readers: ((ledger: Ledger) => Row | undefined)[] = [
    (ledger) => ledger.read('a'),
    (ledger) => ledger.unknowns()[0],
    (ledger) => ledger.claim('a', 'ann@example.com', 'Hi').row,
    (ledger) => ledger.claim('b', 'ann@example.com', 'Hi').row,
  ];
  for (const read of readers) {
    const { clock, ledger, claim } = setup();
    claim();
    clock.now += TIMEOUT - 1;
    assert.equal(ledger.read('a')?.state, 'sending');
    clock.now += 1;
    assert.deepEqual(facts(read(ledger)), ['unknown', 1, null, null]);
  }
});

test('row 6: not_sent can be claimed again, and the old attempt cannot settle the new one', () => {
  const { clock, ledger, claim, reach } = setup();
  const old = reach('not_sent');
  clock.now += TIMEOUT * 5;
  const current = claim();
  assert.deepEqual(facts(current), ['sending', 2, null, null]);
  assert.equal(current.ref, old.ref);
  for (const [name, apply] of EVENTS.slice(0, 4)) assert.deepEqual(apply(ledger, old), current, name);
  const unknown = ledger.settle(current, { kind: 'unclear' });
  for (const [name, apply] of EVENTS.slice(0, 4)) assert.deepEqual(apply(ledger, old), unknown, name);
});

test('in every state an id belongs to one message, a message to one id, and only not_sent opens a retry', () => {
  for (const state of STATES) {
    const { ledger, reach } = setup();
    const row = reach(state);
    assert.deepEqual(ledger.claim('a', 'ann@example.com', 'Hi!'), { kind: 'id_reused', row });
    assert.deepEqual(ledger.claim('a', 'bob@example.com', 'Hi'), { kind: 'id_reused', row });
    assert.deepEqual(ledger.claim('b', ' Ann@Example.com ', 'Hi'), { kind: 'duplicate_message', row });
    assert.equal(ledger.claim('c', 'ann@example.com', 'hi').kind, 'claimed', 'the text is compared exactly');
    if (state !== 'not_sent') assert.deepEqual(ledger.claim('a', 'ann@example.com', 'Hi'), { kind: 'stored', row });
  }
});

test('a send timeout that is not a positive whole number is refused', () => {
  for (const bad of [Number.NaN, 0, -1, 1.5]) assert.throws(() => new Ledger(':memory:', bad), /SEND_TIMEOUT_MS/);
});
