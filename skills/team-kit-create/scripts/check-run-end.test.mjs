import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runEnd, USAGE } from './check-run-end.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const LINK = join(here, '..', '..', 'team-kit-run', 'scripts', 'check-run-end.mjs');
const DOD = ['| id | criterion | kind | verify | blocking |', '|---|---|---|---|---|', '| AC-1 gates-green | it builds | deterministic | `a | b` | true |', '| AC-2 goal-fidelity | it serves the goal | semantic | read it | true |', '| AC-3 grade-seal-gate | sealed | deterministic | check | true |', '| AC-4 readme | nice docs | semantic | read it | false |', ''].join('\n');
const ROWS = { 'AC-1 gates-green': ['passed', 'verifier/results.md'], 'AC-2 goal-fidelity': ['passed', 'goal-auditor/final-grade.md'], 'AC-3 grade-seal-gate': ['passed', 'team-kit-seals/e1/t/GRADE-SEAL.md'] };
const ledgerOf = (rows = {}, { run = 'Run: ended', after = '' } = {}) =>
  ['# Build state', '', run, '', '## AC ledger', '', '| AC | state | evidence | note |', '|---|---|---|---|', ...Object.entries({ ...ROWS, ...rows }).filter(([, row]) => row).map(([id, [state, evidence = '']]) => `| ${id} | ${state} | ${evidence} | free words, even failed |`), after, '', '## Orchestrator rulings', '', '| id | ruling |', '|---|---|', '| PD-3 drop-ac-2 | dropped. Source: user, 2026-12-17 |', '| PD-4 drop-ac-2 | dropped. Source: lead |', ''].join('\n');
const gradeOf = (verdicts, last = 'STATUS: CLEAN') => `# Final grade\n\nAC-2: it failed at first, then held.\n\nVERDICTS: ${verdicts}\n${last}\n`;
const CLEAN = gradeOf('AC-1 PASS, AC-2 PASS');
const BASE = { 'team-session/e1/definition-of-done.md': DOD, 'team-session/e1/build-state.md': ledgerOf(), 'team-session/e1/verifier/results.md': 'rc 0\n', 'team-session/e1/goal-auditor/final-grade.md': CLEAN, 'team-kit-seals/e1/t/GRADE-SEAL.md': 'seal\n' };

const withRepo = (files, fn) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'check-run-end-')));
  try {
    for (const [name, text] of Object.entries({ ...BASE, ...files })) {
      if (text === null) continue;
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    return fn(join(root, 'team-session', 'e1'), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
const S = (files) => Object.fromEntries(Object.entries(files).map(([name, text]) => [`team-session/e1/${name}`, text]));
const endOf = (files = {}, opts) => withRepo(S(files), (session) => runEnd(session, opts));
const last = (files, opts) => endOf(files, opts).lines.at(-1);
const ledger = (rows, opts) => ({ 'build-state.md': ledgerOf(rows, opts) });

test('done: the whole form is there and every blocking criterion passed', () => {
  const end = endOf();
  assert.deepEqual([end.state, end.code, end.effort, end.lines], ['DONE', 0, 'e1', ['RUN END: DONE e1']]);
  assert.equal(last(ledger({ '**AC-1** gates-green': ['**passed**', '`verifier/results.md:3`'], 'AC-1 gates-green': null })), 'RUN END: DONE e1');
});

// each of these once read as done in a reader that tried to understand prose
test('a state cell that is not exactly a state is open, whatever it says', () => {
  for (const cell of ['passed (local)', 'PASS', 'Passed', 'passed under PD-9, c3 has no ruling', 'passed, regrade owed', '~~passed~~', 'passed 11/12', '✅', 'done', '', 'needs-human', 'parked', 'parked:', 'not parked', 'still parked work left', 'withdrawn', 'withdrawn: by the lead', 'waived (PD-3)']) {
    const end = endOf(ledger({ 'AC-1 gates-green': [cell, 'verifier/results.md'] }));
    assert.deepEqual([end.state, end.open], ['OPEN', ['AC-1']], cell);
    assert.match(end.lines[0], /is no state: write exactly passed, failed, pending/, cell);
  }
});

test('the run line: any other wording is not the form, and running is open', () => {
  assert.equal(last(ledger({}, { run: 'Run: running' })), 'RUN END: OPEN e1 run-line');
  for (const run of ['', 'Run: ended, then in progress', 'Run: DONE', 'Status: DONE', 'Run: ended\nRun: running', 'Run: ~~ended~~']) assert.match(last(ledger({}, { run })), /^RUN END: UNREADABLE e1 .*"Run: running" or "Run: ended"$/, run);
});

test('a passed row needs a file that exists, and a semantic one a PASS of the newest grade that names it', () => {
  for (const evidence of ['', 'verifier/gone.md', 'looked at it', 'verifier', '...']) assert.deepEqual(endOf(ledger({ 'AC-1 gates-green': ['passed', evidence] })).open, ['AC-1'], evidence);
  assert.deepEqual(endOf({ 'goal-auditor/final-grade.md': gradeOf('AC-1 PASS') }).open, ['AC-2']);
  for (const verdict of ['FAIL', 'NOT_GRADED']) assert.deepEqual(endOf({ 'goal-auditor/final-grade.md': gradeOf(`AC-1 ${verdict}, AC-2 PASS`) }).open, ['AC-1'], verdict);
  const older = { 'goal-auditor/final-grade-9.md': gradeOf('AC-1 FAIL, AC-2 FAIL', 'STATUS: ERRORS_REMAINING: 2') };
  assert.equal(last({ ...older, 'goal-auditor/final-grade-10.md': CLEAN }), 'RUN END: DONE e1');
  assert.deepEqual(endOf({ ...older, 'goal-auditor/final-grade-10.md': gradeOf('AC-2 PASS') }).open, ['AC-1']);
});

test('a grade without one exact VERDICTS line, or that ends on anything but STATUS: CLEAN, is open', () => {
  for (const text of ['STATUS: CLEAN\n', gradeOf('AC-1 PASS, AC-2 ok'), gradeOf('AC-1 PASS; AC-2 PASS'), gradeOf('AC-2 PASS, AC-2 FAIL'), gradeOf('all PASS'), gradeOf('AC-1 PASS, AC-2 PASS, AC-30 FAIL'), `VERDICTS: AC-2 FAIL\n${CLEAN}`]) assert.ok(endOf({ 'goal-auditor/final-grade.md': text }).open.includes('final-grade'), text);
  for (const status of ['STATUS: CLEAN except AC-2', 'STATUS: PARTIAL', 'STATUS: ERRORS_REMAINING: 1', 'see above']) assert.deepEqual(endOf({ 'goal-auditor/final-grade.md': gradeOf('AC-1 PASS, AC-2 PASS', status) }).open, ['final-grade'], status);
  assert.deepEqual(endOf({ 'goal-auditor/final-grade.md': null }).open, ['AC-2', 'final-grade']);
});

test('ledger rows: missing, double, unknown, shifted and behind a blank line', () => {
  assert.deepEqual(endOf(ledger({ 'AC-1 gates-green': null })).open, ['AC-1']);
  assert.deepEqual(endOf(ledger({}, { after: '| AC-1 gates-green | passed | verifier/results.md | |' })).open, ['AC-1']);
  assert.deepEqual(endOf(ledger({}, { after: '\n| AC-30 late | failed | x | |' })).open, ['AC-30']);
  assert.deepEqual(endOf(ledger({ 'AC-1 gates-green': ['passed', 'verifier/results.md | x'] })).open, ['AC-1']);
});

test('parked: only what waits on the user is left', () => {
  const parked = ledger({ 'AC-2 goal-fidelity': ['parked: your launch approval'] });
  const end = endOf({ ...parked, 'goal-auditor/final-grade.md': gradeOf('AC-1 PASS, AC-2 NOT_GRADED', 'STATUS: PARTIAL') });
  assert.deepEqual([end.state, end.code, end.parked, end.lines.at(-1)], ['PARKED', 0, ['AC-2', 'final-grade'], 'RUN END: PARKED e1 AC-2 final-grade']);
  assert.equal(last({ ...ledger({ 'AC-2 goal-fidelity': ['parked: a go'], 'final-grade': ['parked: waits for AC-2'] }), 'goal-auditor/final-grade.md': null }), 'RUN END: PARKED e1 AC-2 final-grade');
  assert.deepEqual(endOf({ ...parked, 'goal-auditor/final-grade.md': gradeOf('AC-1 FAIL, AC-2 NOT_GRADED', 'STATUS: ERRORS_REMAINING: 1') }).open, ['AC-1', 'final-grade']);
  assert.equal(last(ledger({ 'AC-1 gates-green': ['failed'], 'AC-2 goal-fidelity': ['parked: a go'] }, {}), {}), 'RUN END: OPEN e1 AC-1 AC-2');
  assert.equal(last({ ...ledger({ 'AC-1 gates-green': ['failed'], 'AC-3 grade-seal-gate': ['parked: the seal commit'] }) }), 'RUN END: OPEN e1 AC-1; waiting on the user: AC-3');
  assert.equal(last({ ...parked, 'build-state.md': ledgerOf({ 'AC-2 goal-fidelity': ['parked: a go'] }, { run: 'Run: running' }), 'goal-auditor/final-grade.md': gradeOf('AC-1 PASS, AC-2 FAIL', 'STATUS: PARTIAL') }), 'RUN END: OPEN e1 run-line; waiting on the user: AC-2 final-grade');
});

test('a pending or parked row that the newest grade passes says to update it', () => {
  for (const state of ['pending', 'parked: a go']) assert.match(endOf(ledger({ 'AC-2 goal-fidelity': [state] })).lines[0], /^OPEN: AC-2 .*final-grade\.md reads PASS, so update the row$/);
});

test('withdrawn: only under a ruling of the user', () => {
  const files = { 'goal-auditor/final-grade.md': gradeOf('AC-1 PASS') };
  assert.equal(last({ ...files, ...ledger({ 'AC-2 goal-fidelity': ['withdrawn: PD-3'] }) }), 'RUN END: DONE e1');
  for (const id of ['PD-4', 'PD-9']) assert.deepEqual(endOf({ ...files, ...ledger({ 'AC-2 goal-fidelity': [`withdrawn: ${id}`] }) }).open, ['AC-2'], id);
});

test('the decision-panel check and advisory failures', () => {
  for (const code of [1, 2]) assert.deepEqual(endOf({}, { panel: { code, out: ['FAIL: x'] } }).open, ['decision-panel']);
  assert.deepEqual(endOf(ledger({ 'AC-4 readme': ['failed'] })).lines, ['ADVISORY: AC-4 — failed, not blocking', 'RUN END: DONE e1']);
});

test('a blocking cell that says neither yes nor no counts as yes', () => {
  for (const cell of ['', 'maybe']) assert.deepEqual(endOf({ 'definition-of-done.md': DOD.replace('read it | false |', `read it | ${cell} |`) }).open, ['AC-4'], cell);
});

test('unreadable: says which part of the form is missing', () => {
  const reason = (files, re) => { const end = endOf(files); assert.deepEqual([end.state, end.code], ['UNREADABLE', 2]); assert.match(end.lines[0], re); };
  reason({ 'definition-of-done.md': null }, /no definition-of-done\.md$/);
  reason({ 'definition-of-done.md': 'prose' }, /has no table with id, kind and blocking/);
  reason({ 'build-state.md': null }, /the run has not started$/);
  reason({ 'build-state.md': ledgerOf().replace('## AC ledger', '## Ledger') }, /one "## AC ledger" section, it has 0$/);
  reason({ 'build-state.md': ledgerOf().replace('| evidence |', '| grader |') }, /needs the columns AC, state and evidence$/);
});

test('cli: one line per session, the worst exit code, help and usage', () => {
  const run = (...args) => { const { status, stdout } = spawnSync(process.execPath, [LINK, ...args], { encoding: 'utf8' }); return [status, stdout.trim()]; };
  assert.ok(lstatSync(LINK).isSymbolicLink());
  withRepo({ 'team-session/e2/definition-of-done.md': DOD }, (session, root) => {
    assert.deepEqual(run(session), [0, 'RUN END: DONE e1']);
    assert.deepEqual(run(session, join(root, 'team-session', 'e2')), [2, 'RUN END: DONE e1\nRUN END: UNREADABLE e2 no build-state.md: the run has not started']);
    assert.match(run(join(root, 'gone'))[1], /^RUN END: UNREADABLE gone no such folder$/);
  });
  for (const args of [[], ['relative/dir']]) assert.deepEqual(run(...args), [2, `${USAGE} (each folder as an absolute path)`]);
  const [status, text] = run('--help');
  assert.equal(status, 0);
  assert.match(text, /^has a run ended\?[\s\S]*the worst wins$/);
});
