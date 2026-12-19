#!/usr/bin/env node
// has a run ended? reads one session's definition-of-done.md, build-state.md, its final grades and the decision-panel
// check, and writes nothing. it judges no work and reads no prose: the lead and the grader fill in a fixed form, and
// whatever is not exactly in that form is not done.
//
//   build-state.md   one line "Run: running" or "Run: ended", and a "## AC ledger" table with the columns AC, state
//                    and evidence (more are fine). state is exactly one of:
//                      passed | failed | pending | parked: <what only a person can do> | withdrawn: PD-<n>
//                    withdrawn needs that ruling's own row to say "Source: user": only the user drops a criterion.
//                    a passed row names a file that exists (from the session folder or the repo root) as evidence
//   final-grade*.md  one line "VERDICTS: AC-2 PASS, AC-5 FAIL", and a last line "STATUS: CLEAN"
//
// prints one line per item that is not passed, then one last line per session:
//   RUN END: DONE <effort>               every blocking criterion passed and graded, the run says it ended
//   RUN END: PARKED <effort> <ids>       nothing is left but what waits on the user
//   RUN END: OPEN <effort> <ids>         work is left
//   RUN END: UNREADABLE <effort> <why>   the form is not there
// node check-run-end.mjs <abs session dir> [...]    exit 0 DONE or PARKED, 1 OPEN, 2 UNREADABLE or usage; the worst wins

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseAcs, splitCells } from './check-contract.mjs';
import { checkSession } from './decision-panel.mjs';

export const USAGE = 'usage: check-run-end.mjs <abs session dir> [...]';
const EXIT = { DONE: 0, PARKED: 0, OPEN: 1, UNREADABLE: 2 };
const DOD = 'definition-of-done.md';
const LEDGER = 'build-state.md';
const GRADE = 'final-grade';
const PANEL_CHECK = 'node .claude/skills/team-kit-run/scripts/decision-panel.mjs check';
const STATES = 'passed, failed, pending, "parked: <what only a person can do>" or "withdrawn: PD-<n>"';

const bare = (text) => text.replace(/[*`]/g, '').trim();
// the id is the first word of its cell; the slug behind it is for people
const idOf = (cell) => bare(cell).split(/\s+/)[0] ?? '';
const read = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};
const isFile = (path) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

// a session lies in <repo>/team-session/<effort>, and a grade seal is named from the repo root
const hasEvidence = (session, cell) =>
  bare(cell)
    .split(/[\s,;()]+/)
    .map((word) => word.replace(/:\d+(?:-\d+)?$/, ''))
    .some((word) => word.includes('.') && (isFile(join(session, word)) || isFile(join(session, '..', '..', word))));

const readState = (cell) => {
  const text = bare(cell);
  if (/^(?:passed|failed|pending)$/.test(text)) return { state: text };
  if (/^parked: \S/.test(text)) return { state: 'parked', why: text };
  if (/^withdrawn: PD-\d+\S*$/.test(text)) return { state: 'withdrawn', why: text };
  return { state: 'unknown', why: `"${text}" is no state: write exactly ${STATES}, and any note in another column` };
};

// { rows } or { missing }: the pipe lines of the one AC ledger section, so a row behind a blank line is still a row
const readLedger = (text) => {
  const lines = text.split('\n');
  const heads = lines.flatMap((line, i) => (/^## AC ledger\s*$/.test(line) ? [i] : []));
  if (heads.length !== 1) return { missing: `${LEDGER} needs one "## AC ledger" section, it has ${heads.length}` };
  const next = lines.findIndex((line, i) => i > heads[0] && /^## /.test(line));
  const table = lines.slice(heads[0] + 1, next < 0 ? undefined : next).flatMap((line, i) => (line.trimStart().startsWith('|') ? [{ line: heads[0] + i + 2, cells: splitCells(line.trim()) }] : []));
  const header = (table[0]?.cells ?? []).map((cell) => bare(cell).toLowerCase());
  const at = Object.fromEntries(['ac', 'state', 'evidence'].map((name) => [name, header.indexOf(name)]));
  if (Object.values(at).includes(-1)) return { missing: `the AC ledger in ${LEDGER} needs the columns AC, state and evidence` };
  return {
    rows: table.slice(2).map(({ line, cells }) => ({
      line,
      id: idOf(cells[at.ac] ?? ''),
      evidence: cells[at.evidence] ?? '',
      ...(cells.length === header.length ? readState(cells[at.state]) : { state: 'unknown', why: 'the row has more or fewer cells than the header (an unescaped pipe?)' }),
    })),
  };
};

// the final grades, newest first, each with its verdicts by id and whether it ends clean. a regrade may cover only the
// criteria the changed bytes touch, so the newest grade that names a criterion rules on it
const readGrades = (session) => {
  const dir = join(session, 'goal-auditor');
  const names = existsSync(dir) ? readdirSync(dir).filter((name) => /^final-grade(?:-\d+)?\.md$/.test(name)) : [];
  const numberOf = (name) => Number(/-(\d+)\.md$/.exec(name)?.[1] ?? 0);
  return names
    .sort((a, b) => numberOf(b) - numberOf(a))
    .map((name) => {
      const lines = (read(join(dir, name)) ?? '').split('\n').map(bare).filter(Boolean);
      const listed = lines.filter((line) => line.startsWith('VERDICTS:'));
      const pairs = listed.length === 1 ? listed[0].slice('VERDICTS:'.length).split(',').map((pair) => pair.trim().split(/\s+/)) : [];
      const valid = pairs.length > 0 && pairs.every((pair) => pair.length === 2 && /^(?:PASS|FAIL|NOT_GRADED)$/.test(pair[1])) && new Set(pairs.map(([id]) => id)).size === pairs.length;
      return { name, last: lines.at(-1) ?? '', verdicts: valid ? new Map(pairs) : null };
    });
};

const judge = (session, { id, semantic }, rows, grades, ledger) => {
  const item = (state, text) => ({ id, state, text: `${id} — ${text}` });
  const own = rows.filter((row) => row.id === id);
  if (own.length !== 1) return item('open', own.length ? `${own.length} rows in ${LEDGER}: keep one` : `no row in ${LEDGER}`);
  const [{ state, why, line, evidence }] = own;
  const where = `${LEDGER}:${line}`;
  if (state === 'withdrawn') {
    const ruling = why.split(' ')[1];
    const byUser = ledger.split('\n').some((row) => row.startsWith('|') && idOf(splitCells(row)[0] ?? '') === ruling && /\bSource: user(?![\w-])/.test(row));
    return byUser ? item('withdrawn', `${why} (${where})`) : item('open', `${why} (${where}), but ${LEDGER} has no ${ruling} row with "Source: user"`);
  }
  const grade = grades.find(({ verdicts }) => verdicts?.has(id));
  const verdict = grade?.verdicts.get(id);
  if (state === 'parked' && verdict !== 'PASS') return item('parked', `${why} (${where})`);
  if (state !== 'passed') return item('open', `${why ?? state} (${where})${verdict === 'PASS' && (state === 'pending' || state === 'parked') ? `; ${grade.name} reads PASS, so update the row` : ''}`);
  if (verdict ? verdict !== 'PASS' : semantic) return item('open', `the row reads passed (${where}), but ${verdict ? `${grade.name} reads ${verdict}` : 'no final grade has a verdict on it'}`);
  if (!hasEvidence(session, evidence)) return item('open', `the row reads passed (${where}), but its evidence cell names no file that exists`);
  return item('passed', '');
};

const judgeGrade = (rows, grades, items, known) => {
  const item = (state, text) => ({ id: GRADE, state, text: `${GRADE} — ${text}` });
  const own = rows.find((row) => row.id === GRADE);
  const [newest] = grades;
  if (!newest) return own?.state === 'parked' ? item('parked', `${own.why} (${LEDGER}:${own.line})`) : item('open', `no goal-auditor/${GRADE}.md: run the grade, or park it in a ${GRADE} row when it cannot run`);
  if (!newest.verdicts) return item('open', `${newest.name} needs one line "VERDICTS: <id> PASS, <id> FAIL" with each criterion once`);
  const strange = [...newest.verdicts.keys()].filter((id) => !known.has(id));
  if (strange.length) return item('open', `${newest.name} has a verdict on ${strange.join(' ')}, which ${DOD} does not name`);
  if (newest.last === 'STATUS: CLEAN') return item('passed', '');
  const settled = new Set(items.filter(({ state }) => state === 'parked' || state === 'withdrawn').map(({ id }) => id));
  const left = [...newest.verdicts].filter(([id, verdict]) => verdict !== 'PASS' && !settled.has(id)).map(([id]) => id);
  const over = [...newest.verdicts].some(([id, verdict]) => verdict !== 'PASS' && settled.has(id));
  if (over && !left.length) return item('parked', `${newest.name} ends "${newest.last}" over parked criteria only`);
  return item('open', `${newest.name} ends "${newest.last}"${left.length ? ` and does not pass ${left.join(' ')}` : ''}: a run ends on STATUS: CLEAN`);
};

// panel is what checkSession returned, for a caller that ran it already
export const runEnd = (sessionDir, { panel } = {}) => {
  const session = resolve(sessionDir);
  const effort = basename(session);
  const end = (state, tail, { open = [], parked = [], lines = [] } = {}) => ({ state, code: EXIT[state], effort, open, parked, lines: [...lines, ['RUN END:', state, effort, tail].filter(Boolean).join(' ')] });
  const dod = read(join(session, DOD));
  if (dod === null) return end('UNREADABLE', existsSync(session) ? `no ${DOD}` : 'no such folder');
  const contract = (parseAcs(dod) ?? []).map((ac) => ({ id: idOf(ac.id), blocking: ac.blocking || ac.unread || ac.blank === true, semantic: !ac.deterministic }));
  if (!contract.some(({ blocking }) => blocking)) return end('UNREADABLE', `${DOD} has no table with id, kind and blocking columns and a blocking row`);
  const ledger = read(join(session, LEDGER));
  if (ledger === null) return end('UNREADABLE', `no ${LEDGER}: the run has not started`);
  const marks = ledger.split('\n').map(bare).filter((line) => /^Run:/.test(line));
  if (marks.length !== 1 || !/^Run: (?:running|ended)$/.test(marks[0])) return end('UNREADABLE', `${LEDGER} needs one line that reads "Run: running" or "Run: ended"`);
  const { rows, missing } = readLedger(ledger);
  if (missing) return end('UNREADABLE', missing);

  const grades = readGrades(session);
  const criteria = contract.filter(({ blocking }) => blocking).map((ac) => judge(session, ac, rows, grades, ledger));
  const known = new Set([GRADE, ...contract.map(({ id }) => id)]);
  const { code, out = [] } = panel ?? checkSession(session);
  const items = [
    ...criteria,
    ...rows.filter(({ id }) => !known.has(id)).map(({ id, line }) => ({ id: id || 'row', state: 'open', text: `${id || 'a row'} — ${LEDGER}:${line} names no criterion of ${DOD}` })),
    judgeGrade(rows, grades, criteria, known),
    ...(code === 0 ? [] : [{ id: 'decision-panel', state: 'open', text: `decision-panel — ${out.filter((line) => line.startsWith('FAIL: ')).length} FAIL lines: ${PANEL_CHECK} ${session}` }]),
  ];
  if (marks[0] !== 'Run: ended' && !items.some(({ state }) => state === 'open')) items.push({ id: 'run-line', state: 'open', text: `run-line — ${LEDGER} still reads "Run: running": write "Run: ended" once nothing changed after the grade` });

  const idsOf = (wanted) => items.filter(({ state }) => state === wanted).map(({ id }) => id);
  const [open, parked] = [idsOf('open'), idsOf('parked')];
  const failing = contract.filter(({ id, blocking }) => !blocking && rows.some((row) => row.id === id && row.state === 'failed'));
  const lines = [...items.filter(({ state }) => state !== 'passed').map(({ state, text }) => `${state.toUpperCase()}: ${text}`), ...failing.map(({ id }) => `ADVISORY: ${id} — failed, not blocking`)];
  const state = open.length ? 'OPEN' : parked.length ? 'PARKED' : 'DONE';
  return end(state, open.length && parked.length ? `${open.join(' ')}; waiting on the user: ${parked.join(' ')}` : (open.length ? open : parked).join(' '), { open, parked, lines });
};

// realpath: the run skill reaches this file through a symlink
const isMain = () => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  const dirs = process.argv.slice(2);
  if (dirs.some((dir) => dir === '--help' || dir === '-h')) {
    const source = readFileSync(realpathSync(process.argv[1]), 'utf8').split('\n').slice(1);
    console.log(source.slice(0, source.findIndex((line) => !line.startsWith('//'))).map((line) => line.replace(/^\/\/ ?/, '')).join('\n'));
  } else if (!dirs.length || !dirs.every(isAbsolute)) {
    console.log(`${USAGE} (each folder as an absolute path)`);
    process.exitCode = EXIT.UNREADABLE;
  } else {
    const ends = dirs.map((dir) => runEnd(dir));
    for (const { lines } of ends) console.log(lines.join('\n'));
    process.exitCode = Math.max(...ends.map(({ code }) => code));
  }
}
