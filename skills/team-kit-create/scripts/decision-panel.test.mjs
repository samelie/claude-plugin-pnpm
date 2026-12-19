import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';
import { PRE_PANEL, SEATS, TRIGGERS, USAGE, VETO_KEYS, checkManifest, checkSession, expectedSeats, parseArgs, parseVote, planOf, reduce, reduceCommand, seatPrompt, tally, tallyLine, tallySession } from './decision-panel.mjs';
import { panelBlockText } from './teamkit-config.mjs';

const script = fileURLToPath(new URL('./decision-panel.mjs', import.meta.url));
const runLink = fileURLToPath(new URL('../../team-kit-run/scripts/decision-panel.mjs', import.meta.url));
// spelled here, never imported: the spec's names are the goldens
const KEYS = ['human-means', 'human-judgement', 'leaves-tree', 'spend', 'irreversible', 'scope', 'ac-intent', 'integrity', 'autonomy'];
const DIRS = { fidelity: 'goal-auditor', risk: 'plan-reviewer', progress: 'architect' };
const SESSION = '/sessions/20261211-panel';
const clean = 'STATUS: CLEAN';
const FENCE = '```';
const CITED = { class: 'S', key: 'leaves-tree', effect: 'git push origin main', evidence: 'team-plan.md:88' };
// condition (a) of the letter rules, with the evidence it needs to count
const MET = { letter_cond_a: 'met', cond_a_evidence: 'goal-auditor/sat.md:44' };

const made = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

// a finished class-d vote that ranks the options as given; on overrides single option entries, the rest the block
const vote = (seat, ranking, { on = {}, ...over } = {}) => ({
  seat,
  frame_ok: true,
  stop: { class: 'D' },
  options: [...ranking].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))).map((id) => ({ id, class: 'D', intent: seat === 'fidelity' ? 'preserved' : 'n/a', ...on[id] })),
  ranking,
  missing: [],
  prefer_missing: false,
  settled_by: ['prompt.md:12'],
  ...(seat === 'fidelity' ? { letter_cond_a: 'not-met' } : {}),
  ...(seat === 'progress' ? { reproduced: { cmd: 'pnpm -F @scope/api test', rc: 1 } } : {}),
  ...over,
});
const record = (block, status = clean) => `# panel record\n\nreasoning, cited: build-state.md:40\n\n## Vote\n\n${FENCE}json\n${JSON.stringify(block, null, 2)}\n${FENCE}\n\n${status}\n`;

// a manifest and the record texts its ballots name. each seat maps to one cast or a list of them (a re-dispatch):
// a vote object, raw record text, or null for a record that is not on disk. frames lists each frame's options
const panel = (seats, { decision = 'impl-s1', trigger = 'failed-triage', frames = [['O1', 'O2']], status = {} } = {}) => {
  const v = frames.length;
  const manifest = {
    decision,
    trigger,
    session: SESSION,
    readset: ['build-state.md', 'coder/progress.md'],
    frames: frames.map((options, i) => ({ v: i + 1, path: `runtime/panel/${decision}/frame-${i + 1}.md`, options })),
    ballots: [],
  };
  const records = {};
  for (const [seat, cast] of Object.entries(seats)) {
    for (const [i, item] of (Array.isArray(cast) ? cast : [cast]).entries()) {
      const path = `${DIRS[seat]}/panel-${decision}-${i + 1}.md`;
      manifest.ballots.push({ seat, frame: v, k: i + 1, path });
      if (item !== null) records[path] = typeof item === 'string' ? item : record({ decision, frame: v, ...item }, status[seat]);
    }
  }
  return { manifest, records };
};
const verdictOf = (seats, opts, prior) => {
  const { manifest, records } = panel(seats, opts);
  const result = reduce(manifest, records, prior);
  assert.equal(result.error, undefined);
  return result.verdict;
};
const three = (f, r, p, over = {}) => ({ fidelity: vote('fidelity', f, over.fidelity), risk: vote('risk', r, over.risk), progress: vote('progress', p, over.progress) });

test('the constants are the spec names: nine veto keys, four triggers, seat precedence and owner folders', () => {
  assert.deepEqual(VETO_KEYS, KEYS);
  assert.deepEqual(TRIGGERS, ['failed-triage', 'declared-gate', 'material-delta', 'letter-reread']);
  assert.deepEqual(Object.keys(SEATS), ['fidelity', 'risk', 'progress']);
  assert.deepEqual(Object.fromEntries(Object.entries(SEATS).map(([seat, { dir }]) => [seat, dir])), DIRS);
  assert.deepEqual(Object.values(SEATS).map(({ agent }) => agent), ['team-goal-auditor', 'team-plan-reviewer', 'team-architect']);
  assert.deepEqual(expectedSeats('letter-reread'), ['fidelity']);
  for (const trigger of TRIGGERS.slice(0, 3)) assert.deepEqual(expectedSeats(trigger), ['fidelity', 'risk', 'progress']);
});

test('parseVote reads the one fenced json block under the one ## Vote line', () => {
  const block = { decision: 'impl-s1', frame: 1, ...vote('risk', ['O2', 'O1']) };
  const parsed = parseVote(record(block));
  assert.equal(parsed.error, undefined);
  assert.deepEqual(parsed.vote.ranking, ['O2', 'O1']);
  assert.deepEqual(parsed.vote.options[0], { id: 'O1', class: 'D', key: undefined, effect: undefined, evidence: undefined, intent: 'n/a', touches_blocking_ac: [], conditions: [], flags: [] });
  // a plain fence and a section that another heading ends are still one block
  assert.equal(parseVote(`## Vote\n${FENCE}\n${JSON.stringify(block)}\n${FENCE}\n\n## After\n\n${FENCE}json\n{}\n${FENCE}\n${clean}\n`).error, undefined);
  assert.match(parseVote('no vote here\nSTATUS: CLEAN\n').error, /no "## Vote" line/);
  assert.match(parseVote(`${record(block)}\n## Vote\n`).error, /more than one "## Vote" line/);
  assert.match(parseVote('## Vote\n\njust prose\n').error, /expected one fenced json block under "## Vote", found 0/);
  assert.match(parseVote(`## Vote\n${FENCE}json\n{}\n${FENCE}\n${FENCE}json\n{}\n${FENCE}\n`).error, /found 2/);
  // a closing fence is never an opener: other fenced blocks after the vote leave it the one json block
  const other = `${FENCE}text\nnot a vote\n${FENCE}\n`;
  assert.deepEqual(parseVote(`## Vote\n${FENCE}json\n${JSON.stringify(block)}\n${FENCE}\n${other}${other}${clean}\n`).vote.ranking, ['O2', 'O1']);
  assert.deepEqual(parseVote(`## Vote\n${other}${FENCE}JSON\n${JSON.stringify(block)}\n${FENCE}\n${other}`).vote.ranking, ['O2', 'O1']);
  // a bare block is the vote only when no block is marked json, and two bare blocks are no vote
  assert.equal(parseVote(`## Vote\n${FENCE}\n${JSON.stringify(block)}\n${FENCE}\n${other}`).error, undefined);
  assert.match(parseVote(`## Vote\n${FENCE}\n${JSON.stringify(block)}\n${FENCE}\n${FENCE}\n{}\n${FENCE}\n`).error, /found 2/);
  assert.match(parseVote(`## Vote\n${other}`).error, /found 0/);
  assert.match(parseVote('## Vote\n```json\n{ nope\n```\n').error, /the vote block is not json/);
  assert.match(parseVote('## Vote\n```json\n[]\n```\n').error, /not a json object/);
  assert.match(parseVote('## Vote\n```json\n{"seat":"risk"}\n```\n').error, /no usable decision, frame, frame_ok, stop\.class, options, ranking/);
  assert.match(parseVote(record({ ...block, stop: { class: '<D|H|S>' } })).error, /no usable stop\.class/);
  assert.match(parseVote(record({ ...block, settled_by: 'prompt.md:12' })).error, /no usable settled_by/);
  assert.match(parseVote(record({ ...block, missing: [{ why: 'no summary' }] })).error, /no usable missing\[\]\.summary/);
  assert.match(parseVote(record({ ...block, options: [{ id: 'O1', class: 'D', touches_blocking_ac: 'AC-3' }] })).error, /touches_blocking_ac/);
  // a placeholder left from the schema is no citation
  assert.deepEqual(parseVote(record({ ...block, settled_by: ['<path:line>', '...'] })).vote.settled_by, []);
});

test('unanimous: every valid seat ranks the same eligible option first', () => {
  const conditions = ['The export keeps the v1 column order.'];
  const verdict = verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { fidelity: { on: { O1: { conditions } } }, risk: { on: { O2: { conditions: ['a risk-seat limit on the option that lost'] } } } }));
  assert.deepEqual(
    { outcome: verdict.outcome, reason: verdict.reason, option: verdict.option, by: verdict.by, ask_at_r3: verdict.ask_at_r3, ask_reasons: verdict.ask_reasons },
    { outcome: 'adopt', reason: 'unanimous', option: 'O1', by: 'unanimous', ask_at_r3: false, ask_reasons: [] },
  );
  // the conditions are the fidelity seat's, verbatim; another seat's are not carried, and one on the winner is asked about
  assert.deepEqual(verdict.conditions, conditions);
  const limited = verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { fidelity: { on: { O1: { conditions } } }, progress: { on: { O1: { conditions: ['O1 needs a new task for the writer.'] } } } }));
  assert.deepEqual([limited.option, limited.conditions, limited.ask_at_r3, limited.ask_reasons], ['O1', conditions, true, ['seat-conditions']]);
  assert.deepEqual(verdict.valid_seats, ['fidelity', 'risk', 'progress']);
  assert.deepEqual([verdict.invalid, verdict.vetoes, verdict.voided_vetoes, verdict.dissent, verdict.seats, verdict.missing], [[], [], [], [], [], []]);
  assert.deepEqual(verdict.first_choices, { fidelity: 'O1', risk: 'O1', progress: 'O1' });
  assert.deepEqual(verdict.option_table.map(({ id, eligible }) => [id, eligible]), [['O1', true], ['O2', true]]);
  assert.deepEqual({ decision: verdict.decision, trigger: verdict.trigger, frame: verdict.frame }, { decision: 'impl-s1', trigger: 'failed-triage', frame: 1 });
});

test('majority: two of three agree, and the third is the dissent', () => {
  const verdict = verdictOf(three(['O2', 'O1'], ['O1', 'O2'], ['O2', 'O1']));
  assert.deepEqual([verdict.outcome, verdict.option, verdict.by, verdict.ask_at_r3], ['adopt', 'O2', 'majority', false]);
  assert.deepEqual(verdict.dissent, [{ seat: 'risk', choice: 'O1', ranking: ['O1', 'O2'] }]);
  assert.deepEqual(verdict.choices, { fidelity: 'O2', risk: 'O1', progress: 'O2' });
  // fidelity outvoted on an option it still marks preserved: the majority stands
  assert.equal(verdictOf(three(['O1', 'O2'], ['O2', 'O1'], ['O2', 'O1'])).option, 'O2');
});

test('all-tie: three seats, three first choices, equal points: the fidelity seat\'s first choice, by ranking, asked at R3', () => {
  const options = ['O1', 'O2', 'O3'];
  const verdict = verdictOf(three(['O2', 'O3', 'O1'], ['O3', 'O1', 'O2'], ['O1', 'O2', 'O3']), { frames: [options] });
  assert.deepEqual([verdict.outcome, verdict.option, verdict.by], ['adopt', 'O2', 'ranking']);
  assert.equal(verdict.ask_at_r3, true);
  assert.deepEqual(verdict.ask_reasons, ['by-ranking']);
  assert.deepEqual(verdict.dissent.map(({ seat, choice }) => [seat, choice]), [['risk', 'O3'], ['progress', 'O1']]);
  // points decide before precedence: O3 is second for two seats and wins on points though no seat's first choice repeats
  assert.equal(verdictOf(three(['O1', 'O3', 'O2'], ['O2', 'O3', 'O1'], ['O3', 'O2', 'O1']), { frames: [options] }).option, 'O3');
});

test('tie with an unscored candidate: an option no valid vote may score never wins, not even as the first in frame order', () => {
  // the helper alone: O1 is eligible and first in frame order, yet no ranking scores it
  const tied = [{ seat: 'risk', ranking: ['O2', 'O3'] }, { seat: 'progress', ranking: ['O3', 'O2'] }];
  assert.deepEqual(tally(['O1', 'O2', 'O3'], tied, ['O1', 'O2', 'O3']), { option: 'O2', by: 'ranking', scores: { O2: 1, O3: 1 } });
  assert.deepEqual(tally(['O1', 'O2', 'O3'], [...tied].reverse(), ['O1', 'O2', 'O3']).option, 'O2');
  // with a fidelity ranking the tie is its higher-ranked option, before frame order
  assert.equal(tally(['O1', 'O2', 'O3'], [{ seat: 'fidelity', ranking: ['O3', 'O2'] }, { seat: 'risk', ranking: ['O2', 'O3'] }], ['O1', 'O2', 'O3']).option, 'O3');
  assert.deepEqual(tally(['O1'], [], ['O1']), { option: null, by: null, scores: {} });
  assert.deepEqual(tally([], tied, ['O1', 'O2', 'O3']), { option: null, by: null, scores: {} });
  // through reduce: O1 leads both rankings and frame order, a cited veto removes it, the rest tie
  const verdict = verdictOf({
    fidelity: vote('fidelity', ['O1', 'O3', 'O2']),
    risk: vote('risk', ['O1', 'O2', 'O3'], { on: { O1: CITED } }),
    progress: [null, null],
  }, { frames: [['O1', 'O2', 'O3']] });
  assert.deepEqual([verdict.outcome, verdict.option, verdict.by], ['adopt', 'O3', 'ranking']);
  assert.deepEqual(verdict.option_table[0].removed, ['veto leaves-tree (risk)']);
});

test('reversed ballot order gives the same verdict', () => {
  const cases = [
    [three(['O2', 'O3', 'O1'], ['O3', 'O1', 'O2'], ['O1', 'O2', 'O3']), { frames: [['O1', 'O2', 'O3']] }],
    [three(['O2', 'O1'], ['O1', 'O2'], ['O2', 'O1'], { risk: { on: { O2: CITED } } }), {}],
    [{ fidelity: [null, vote('fidelity', ['O1', 'O2'])], risk: vote('risk', ['O2', 'O1']), progress: [null, null] }, {}],
  ];
  for (const [seats, opts] of cases) {
    const { manifest, records } = panel(seats, opts);
    const forward = reduce(manifest, records);
    const reversed = reduce({ ...manifest, ballots: [...manifest.ballots].reverse() }, Object.fromEntries(Object.entries(records).reverse()));
    assert.deepEqual(reversed, forward);
    assert.equal(JSON.stringify(reversed), JSON.stringify(forward));
  }
});

test('an invalid ballot is never a vote: every reason, each re-dispatched once', () => {
  const good = { decision: 'impl-s1', frame: 1, ...vote('risk', ['O1', 'O2']) };
  const casts = {
    'the seat record is not on disk': ['missing', null],
    'no "## Vote" line; the record ends STATUS: BLOCKED': ['unparseable', 'could not assess\n\nSTATUS: BLOCKED — no access to the frame\n'],
    'the vote names seat progress': ['seat-mismatch', record({ ...good, seat: 'progress' })],
    'the vote names decision impl-s2': ['decision-mismatch', record({ ...good, decision: 'impl-s2' })],
    'the vote names frame 2': ['frame-mismatch', record({ ...good, frame: 2 })],
    'the record ends STATUS: BLOCKED': ['status', record(good, 'STATUS: BLOCKED — could not assess')],
    'the record ends STATUS: NEEDS_CONTEXT': ['status', record(good, 'STATUS: NEEDS_CONTEXT — which AC?')],
    'the record ends STATUS: SHIPPED': ['status', record(good, 'STATUS: SHIPPED')],
    'the record does not end with a STATUS line': ['status', record(good, '**STATUS: CLEAN**')],
    'options must class O1, O2 once each, got O1': ['incomplete-options', record({ ...good, options: good.options.slice(0, 1) })],
    'options must class O1, O2 once each, got O1, O1': ['incomplete-options', record({ ...good, options: [good.options[0], good.options[0]] })],
    'options must class O1, O2 once each, got O1, O2, O3': ['incomplete-options', record({ ...good, options: [...good.options, { id: 'O3', class: 'D' }] })],
    'no class D, H or S on O2': ['incomplete-options', record({ ...good, options: [good.options[0], { id: 'O2', class: '<D|H|S>' }] })],
    'ranking must hold O1, O2 once each, got O1': ['ranking', record({ ...good, ranking: ['O1'] })],
    'ranking must hold O1, O2 once each, got O1, O1': ['ranking', record({ ...good, ranking: ['O1', 'O1'] })],
    'ranking must hold O1, O2 once each, got <every option id once, best first>': ['ranking', record({ ...good, ranking: ['<every option id once, best first>'] })],
  };
  for (const [detail, [reason, cast]] of Object.entries(casts)) {
    const seats = { fidelity: vote('fidelity', ['O1', 'O2']), risk: cast, progress: vote('progress', ['O1', 'O2']) };
    const verdict = verdictOf(seats);
    assert.deepEqual([verdict.outcome, verdict.reason, verdict.option], ['redispatch', 'invalid-seat', null], detail);
    assert.deepEqual(verdict.seats, [{ seat: 'risk', reason, detail, next_k: 2 }]);
    assert.deepEqual(verdict.invalid, [{ seat: 'risk', reason, detail, path: 'plan-reviewer/panel-impl-s1-1.md', ballots: 1 }]);
    assert.deepEqual(verdict.valid_seats, ['fidelity', 'progress']);
    // still invalid on its second record: the seat is out, and fidelity plus one other seat is a quorum
    const second = verdictOf({ ...seats, risk: [cast, cast] });
    assert.deepEqual([second.outcome, second.option, second.by, second.invalid[0].ballots], ['adopt', 'O1', 'unanimous', 2], detail);
  }
  // a seat the manifest never listed for this frame was never dispatched
  const never = verdictOf({ fidelity: vote('fidelity', ['O1', 'O2']), progress: vote('progress', ['O1', 'O2']) });
  assert.deepEqual(never.seats, [{ seat: 'risk', reason: 'missing', detail: 'no ballot entry for frame 1 in the manifest', next_k: 1 }]);
  // the fidelity seat owes an intent on every option
  const open = verdictOf({ ...three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']), fidelity: vote('fidelity', ['O1', 'O2'], { on: { O2: { intent: 'n/a' } } }) });
  assert.deepEqual(open.seats, [{ seat: 'fidelity', reason: 'incomplete-options', detail: 'the fidelity seat owes intent preserved or not-preserved on O2', next_k: 2 }]);
  // every invalid seat with one ballot is named, in seat precedence
  const two = verdictOf({ fidelity: vote('fidelity', ['O1', 'O2']), risk: null, progress: null });
  assert.deepEqual(two.seats.map(({ seat }) => seat), ['risk', 'progress']);
});

test('below quorum parks and names each missing seat with its reason', () => {
  const alone = verdictOf({ fidelity: vote('fidelity', ['O1', 'O2']), risk: [null, null], progress: [null, 'no vote\n\nSTATUS: BLOCKED\n'] });
  assert.deepEqual([alone.outcome, alone.reason, alone.option, alone.by], ['park', 'no-quorum', null, null]);
  assert.deepEqual(alone.invalid.map(({ seat, reason, ballots }) => [seat, reason, ballots]), [['risk', 'missing', 2], ['progress', 'unparseable', 2]]);
  assert.deepEqual(alone.first_choices, { fidelity: 'O1' });
  const none = verdictOf({ fidelity: [null, null], risk: [null, null], progress: [null, null] });
  assert.deepEqual([none.outcome, none.reason, none.valid_seats], ['park', 'no-quorum', []]);
  // a letter re-read has one seat and no fallback
  const letter = verdictOf({ fidelity: [null, null] }, { decision: 'PD-4', trigger: 'letter-reread', frames: [['O1']] });
  assert.deepEqual([letter.outcome, letter.reason], ['park', 'no-quorum']);
});

test('voided veto: a class H or S entry without key, effect and evidence is recorded and not applied', () => {
  const lacking = {
    evidence: { class: 'S', key: 'spend', effect: 'a paid vendor call' },
    effect: { class: 'S', key: 'spend', evidence: 'team-plan.md:40' },
    key: { class: 'H', key: 'too-risky', effect: 'a sign-off', evidence: 'team-plan.md:40' },
  };
  for (const [part, entry] of Object.entries(lacking)) {
    const verdict = verdictOf(three(['O1', 'O2'], ['O2', 'O1'], ['O1', 'O2'], { risk: { on: { O1: entry } } }));
    assert.deepEqual([verdict.outcome, verdict.option, verdict.by], ['adopt', 'O1', 'majority'], part);
    assert.deepEqual(verdict.vetoes, []);
    assert.deepEqual(verdict.voided_vetoes, [{ seat: 'risk', on: 'O1', class: entry.class, key: entry.key, effect: entry.effect ?? null, evidence: entry.evidence ?? null, lacks: [part] }]);
    assert.deepEqual(verdict.option_table[0], { id: 'O1', eligible: true, removed: [], class: { fidelity: 'D', risk: entry.class, progress: 'D' }, intent: 'preserved', touches_blocking_ac: [] });
    assert.deepEqual([verdict.ask_at_r3, verdict.ask_reasons], [true, ['voided-veto']]);
  }
  // a placeholder is no citation, and a voided stop veto does not park
  const stop = verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { progress: { stop: { class: 'H', key: 'human-means', effect: '...', evidence: '<path:line>' } } }));
  assert.deepEqual([stop.outcome, stop.option], ['adopt', 'O1']);
  assert.deepEqual(stop.voided_vetoes.map(({ seat, on, lacks }) => [seat, on, lacks]), [['progress', 'stop', ['effect', 'evidence']]]);
});

test('a cited lone veto removes the option, whatever the other seats rank first', () => {
  const verdict = verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { progress: { on: { O1: CITED } } }));
  assert.deepEqual([verdict.outcome, verdict.option, verdict.by, verdict.ask_at_r3], ['adopt', 'O2', 'unanimous', false]);
  assert.deepEqual(verdict.vetoes, [{ seat: 'progress', on: 'O1', ...CITED }]);
  assert.deepEqual(verdict.option_table.map(({ id, eligible, removed }) => [id, eligible, removed]), [['O1', false, ['veto leaves-tree (progress)']], ['O2', true, []]]);
  // what each seat ranked first, and what the tally counted for it
  assert.deepEqual(verdict.first_choices, { fidelity: 'O1', risk: 'O1', progress: 'O1' });
  assert.deepEqual(verdict.choices, { fidelity: 'O2', risk: 'O2', progress: 'O2' });
  for (const key of KEYS) assert.equal(verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { on: { O1: { ...CITED, class: 'H', key } } } })).option, 'O2', key);
});

test('a stop veto parks although another option is class D for every seat', () => {
  const verdict = verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { stop: { class: 'H', key: 'human-judgement', effect: "the plan names Sam's pick of the vendor", evidence: 'team-plan.md:212' } } }));
  assert.deepEqual([verdict.outcome, verdict.reason, verdict.option, verdict.by], ['park', 'stop-veto', null, null]);
  assert.deepEqual(verdict.vetoes.map(({ seat, on, key }) => [seat, on, key]), [['risk', 'stop', 'human-judgement']]);
  assert.deepEqual(verdict.option_table.map(({ eligible }) => eligible), [true, true]);
});

test('declared-gate: a cited veto on O1 parks the gate like one on the stop', () => {
  const gate = { decision: 'gate-ryzen-grant', trigger: 'declared-gate' };
  const held = { class: 'H', key: 'human-means', effect: 'the grant is typed at the Ryzen console by its owner', evidence: 'team-plan.md:212' };
  // every seat classes the stop d and ranks the workaround first: what the gate reserves is still a human act
  const verdict = verdictOf(three(['O2', 'O1'], ['O2', 'O1'], ['O2', 'O1'], { risk: { on: { O1: held } } }), gate);
  assert.deepEqual([verdict.outcome, verdict.reason, verdict.option, verdict.by], ['park', 'stop-veto', null, null]);
  assert.deepEqual(verdict.vetoes, [{ seat: 'risk', on: 'O1', ...held }]);
  assert.deepEqual(verdict.option_table.map(({ id, eligible }) => [id, eligible]), [['O1', false], ['O2', true]]);
  // the fallback parks the same way
  const short = verdictOf({ fidelity: [null, null], risk: vote('risk', ['O2', 'O1'], { on: { O1: held } }), progress: vote('progress', ['O2', 'O1']) }, gate);
  assert.deepEqual([short.outcome, short.reason], ['park', 'stop-veto']);
  // a veto on another option of the gate removes that option alone, and a voided one on O1 parks nothing
  const other = verdictOf(three(['O2', 'O1'], ['O2', 'O1'], ['O2', 'O1'], { risk: { on: { O2: held } } }), gate);
  assert.deepEqual([other.outcome, other.option], ['adopt', 'O1']);
  const voided = verdictOf(three(['O2', 'O1'], ['O2', 'O1'], ['O2', 'O1'], { risk: { on: { O1: { class: 'H', key: 'human-means' } } } }), gate);
  assert.deepEqual([voided.outcome, voided.option, voided.ask_reasons], ['adopt', 'O2', ['voided-veto']]);
  // under any other trigger the same veto removes O1 and the rest is tallied
  const tallied = verdictOf(three(['O2', 'O1'], ['O2', 'O1'], ['O2', 'O1'], { risk: { on: { O1: held } } }));
  assert.deepEqual([tallied.outcome, tallied.option, tallied.by], ['adopt', 'O2', 'unanimous']);
});

test('a fidelity vote that ends ERRORS_REMAINING with a not-preserved still counts', () => {
  for (const status of ['STATUS: ERRORS_REMAINING — O1 lowers AC-3', 'STATUS: DONE_WITH_CONCERNS — O1', 'STATUS: PARTIAL — sat.md not read']) {
    const seats = three(['O2', 'O1'], ['O1', 'O2'], ['O1', 'O2'], { fidelity: { on: { O1: { intent: 'not-preserved' } } } });
    const verdict = verdictOf(seats, { status: { fidelity: status } });
    assert.deepEqual(verdict.valid_seats, ['fidelity', 'risk', 'progress'], status);
    assert.deepEqual([verdict.outcome, verdict.option, verdict.by], ['adopt', 'O2', 'unanimous']);
    assert.deepEqual(verdict.option_table[0].removed, ['not-preserved (fidelity)']);
    assert.equal(verdict.option_table[0].intent, 'not-preserved');
  }
});

test('fidelity missing: re-dispatched once, then the fallback adopts only on two agreeing seats', () => {
  const others = { risk: vote('risk', ['O1', 'O2']), progress: vote('progress', ['O1', 'O2']) };
  const first = verdictOf({ fidelity: null, ...others });
  assert.deepEqual([first.outcome, first.seats], ['redispatch', [{ seat: 'fidelity', reason: 'missing', detail: 'the seat record is not on disk', next_k: 2 }]]);
  const adopted = verdictOf({ fidelity: [null, null], ...others });
  assert.deepEqual([adopted.outcome, adopted.reason, adopted.option, adopted.by], ['adopt', 'fallback', 'O1', 'fallback']);
  assert.deepEqual([adopted.ask_at_r3, adopted.ask_reasons, adopted.conditions], [true, ['by-fallback', 'short-panel'], []]);
  assert.deepEqual(adopted.valid_seats, ['risk', 'progress']);
  assert.equal(verdictOf({ fidelity: [null, null], ...others }, { decision: 'gate-vendor-pick', trigger: 'declared-gate' }).by, 'fallback');
  const parks = {
    'the two seats rank different options first': [{ ...others, progress: vote('progress', ['O2', 'O1']) }, {}, 'no-quorum'],
    'a material delta has no fallback': [others, { decision: 'PD-3', trigger: 'material-delta' }, 'no-quorum'],
    'an option touches a blocking AC': [{ ...others, risk: vote('risk', ['O1', 'O2'], { on: { O2: { touches_blocking_ac: ['AC-3'] } } }) }, {}, 'no-quorum'],
    'the shared first choice is vetoed': [{ ...others, risk: vote('risk', ['O1', 'O2'], { on: { O1: CITED } }) }, {}, 'no-quorum'],
    'one of the two seats is invalid': [{ ...others, progress: [null, null] }, {}, 'no-quorum'],
    'both seats say the frame is wrong': [{ risk: vote('risk', ['O1', 'O2'], { frame_ok: false, misframed: 'a' }), progress: vote('progress', ['O1', 'O2'], { frame_ok: false, misframed: 'b' }) }, {}, 'misframed'],
    'a stop veto': [{ ...others, risk: vote('risk', ['O1', 'O2'], { stop: { ...CITED } }) }, {}, 'stop-veto'],
  };
  for (const [why, [seats, opts, reason]] of Object.entries(parks)) {
    const verdict = verdictOf({ fidelity: [null, null], ...seats }, opts);
    assert.deepEqual([verdict.outcome, verdict.reason, verdict.option], ['park', reason, null], why);
  }
});

test('all options vetoed: parks with the option table, the vetoes and each seat\'s first choice', () => {
  const verdict = verdictOf(three(['O1', 'O2'], ['O2', 'O1'], ['O1', 'O2'], {
    risk: { on: { O1: CITED } },
    progress: { on: { O2: { class: 'S', key: 'irreversible', effect: 'DROP TABLE audit', evidence: 'coder/progress.md:31' } } },
  }));
  assert.deepEqual([verdict.outcome, verdict.reason, verdict.option, verdict.by], ['park', 'no-eligible-option', null, null]);
  assert.deepEqual(verdict.option_table.map(({ id, eligible, removed }) => [id, eligible, removed]), [['O1', false, ['veto leaves-tree (risk)']], ['O2', false, ['veto irreversible (progress)']]]);
  assert.deepEqual(verdict.vetoes.map(({ seat, on, key }) => [seat, on, key]), [['risk', 'O1', 'leaves-tree'], ['progress', 'O2', 'irreversible']]);
  assert.deepEqual(verdict.first_choices, { fidelity: 'O1', risk: 'O2', progress: 'O1' });
  assert.deepEqual(verdict.choices, { fidelity: null, risk: null, progress: null });
  // the fidelity seat's not-preserved removes an option the same way
  const refused = verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { fidelity: { on: { O1: { intent: 'not-preserved' }, O2: { intent: 'not-preserved' } } } }));
  assert.deepEqual([refused.outcome, refused.reason], ['park', 'no-eligible-option']);
});

test('reframe once, then never: missing options reopen frame 1 only', () => {
  const cache = { summary: 'Cache the export under runtime/ and keep the v1 route.', why: 'neither option keeps the route' };
  const flag = { summary: 'Gate the new export behind the existing flag.', why: 'reversible' };
  const seats = three(['O1', 'O2'], ['O2', 'O1'], ['O1', 'O2'], {
    fidelity: { missing: [flag] },
    risk: { prefer_missing: true, missing: [cache, flag] },
    progress: { missing: [{ summary: cache.summary, why: 'same option, other words for why' }] },
  });
  const first = verdictOf(seats);
  assert.deepEqual([first.outcome, first.reason, first.option, first.frame], ['reframe', 'prefer-missing', null, 1]);
  // every valid seat's missing options, verbatim, in seat precedence; a summary named twice is listed once
  assert.deepEqual(first.missing, [{ seat: 'fidelity', ...flag }, { seat: 'risk', ...cache }]);
  assert.deepEqual(first.dissent, [{ seat: 'risk', choice: 'O2', ranking: ['O2', 'O1'], prefers_missing: [cache, flag] }]);
  // frame 2 never reframes: the same preference is tallied, kept as dissent and asked at R3
  const widened = three(['O3', 'O1', 'O2'], ['O3', 'O2', 'O1'], ['O3', 'O1', 'O2'], { risk: { prefer_missing: true, missing: [flag] } });
  const second = verdictOf(widened, { frames: [['O1', 'O2'], ['O1', 'O2', 'O3']] });
  assert.deepEqual([second.outcome, second.option, second.by, second.frame], ['adopt', 'O3', 'unanimous', 2]);
  assert.deepEqual([second.ask_at_r3, second.ask_reasons], [true, ['reframed']]);
  assert.deepEqual(second.dissent, [{ seat: 'risk', choice: 'O3', ranking: ['O3', 'O2', 'O1'], prefers_missing: [flag] }]);
  // no reframe without the preference, or without an option to add
  assert.equal(verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { missing: [cache] } })).outcome, 'adopt');
  assert.equal(verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { prefer_missing: true } })).outcome, 'adopt');
  // a third frame is no manifest of a three-seat decision
  const { manifest, records } = panel(widened, { frames: [['O1'], ['O1', 'O2'], ['O1', 'O2', 'O3']] });
  assert.match(reduce(manifest, records).error, /^malformed manifest: 3 frames: a failed-triage decision has at most 2$/);
});

test('letter-reread: the fidelity seat alone; preserved with conditions adopts by fidelity', () => {
  const letter = { decision: 'PD-4', trigger: 'letter-reread', frames: [['O1']] };
  const conditions = ['AC-3 is read as "p95 under 200 ms on the seeded dataset".', 'The verify command is unchanged.'];
  const verdict = verdictOf({ fidelity: vote('fidelity', ['O1'], { ...MET, on: { O1: { touches_blocking_ac: ['AC-3'], conditions } } }) }, letter);
  assert.deepEqual([verdict.outcome, verdict.reason, verdict.option, verdict.by], ['adopt', 'fidelity', 'O1', 'fidelity']);
  assert.deepEqual(verdict.conditions, conditions);
  assert.deepEqual([verdict.valid_seats, verdict.ask_at_r3, verdict.ask_reasons], [['fidelity'], false, []]);
  assert.deepEqual(verdict.option_table[0].touches_blocking_ac, ['AC-3']);
  // one seat: its misframed alone parks, and so does its stop veto
  const misframed = verdictOf({ fidelity: vote('fidelity', ['O1'], { ...MET, frame_ok: false, misframed: 'the frame quotes AC-2, the ruling re-reads AC-3' }) }, letter);
  assert.deepEqual([misframed.outcome, misframed.reason], ['park', 'misframed']);
  assert.deepEqual(misframed.dissent, [{ seat: 'fidelity', choice: 'O1', ranking: ['O1'], misframed: 'the frame quotes AC-2, the ruling re-reads AC-3' }]);
  const lowered = verdictOf({ fidelity: vote('fidelity', ['O1'], { ...MET, stop: { class: 'S', key: 'ac-intent', effect: 'AC-3 drops the p95 bound', evidence: 'definition-of-done.md:31' } }) }, letter);
  assert.deepEqual([lowered.outcome, lowered.reason], ['park', 'stop-veto']);
  // a ballot of another seat is no manifest of a letter re-read
  const { manifest, records } = panel({ fidelity: vote('fidelity', ['O1']), risk: vote('risk', ['O1']) }, letter);
  assert.match(reduce(manifest, records).error, /ballots\[1\]\.seat must be one of fidelity for letter-reread/);
});

test('letter-reread: condition (a) not met parks, with or without a fix', () => {
  const letter = { decision: 'PD-4', trigger: 'letter-reread', frames: [['O1']] };
  for (const over of [{ letter_cond_a: 'not-met' }, { letter_cond_a: 'not-met', fix: 'Read AC-3 as p95 on the seeded dataset.' }, { letter_cond_a: undefined }, { letter_cond_a: '<met|not-met>' }]) {
    const verdict = verdictOf({ fidelity: vote('fidelity', ['O1'], over) }, letter);
    assert.deepEqual([verdict.outcome, verdict.reason, verdict.option], ['park', 'no-eligible-option', null], JSON.stringify(over));
    assert.deepEqual(verdict.option_table[0].removed, ['letter condition (a) not met (fidelity)']);
  }
  // a met that cites nothing, or leaves the printed placeholder, is no fact: the option goes and no fix is re-proposed
  const fix = { fix: 'Read AC-3 as p95 on the seeded dataset.', on: { O1: { intent: 'not-preserved' } } };
  for (const over of [{ letter_cond_a: 'met' }, { letter_cond_a: 'met', cond_a_evidence: '<path:line or command>' }, { letter_cond_a: 'met', cond_a_evidence: '', ...fix }]) {
    const verdict = verdictOf({ fidelity: vote('fidelity', ['O1'], over) }, letter);
    assert.deepEqual([verdict.outcome, verdict.reason, verdict.option], ['park', 'no-eligible-option', null], JSON.stringify(over));
    assert.ok(verdict.option_table[0].removed.includes('letter condition (a) met without evidence (fidelity)'), JSON.stringify(over));
  }
});

test('letter-reread: not-preserved with a fix reframes as that reading, up to three readings', () => {
  const fix = 'Read AC-3 as "p95 under 200 ms on the seeded dataset", the verify command unchanged.';
  const refused = { fidelity: vote('fidelity', ['O1'], { ...MET, fix, on: { O1: { intent: 'not-preserved' } } }) };
  const frames = (n) => ({ decision: 'PD-4', trigger: 'letter-reread', frames: Array.from({ length: n }, () => ['O1']) });
  for (const reading of [1, 2]) {
    const verdict = verdictOf(refused, frames(reading));
    assert.deepEqual([verdict.outcome, verdict.reason, verdict.frame, verdict.option], ['reframe', 'letter-fix', reading, null]);
    assert.deepEqual(verdict.missing, [{ seat: 'fidelity', summary: fix, why: 'the reading the fidelity seat would preserve' }]);
  }
  const third = verdictOf(refused, frames(3));
  assert.deepEqual([third.outcome, third.reason, third.frame], ['park', 'no-eligible-option', 3]);
  // no fix to re-propose: parks at once
  const bare = verdictOf({ fidelity: vote('fidelity', ['O1'], { ...MET, fix: '', on: { O1: { intent: 'not-preserved' } } }) }, frames(1));
  assert.deepEqual([bare.outcome, bare.reason], ['park', 'no-eligible-option']);
  // the third reading may still be adopted, asked at R3 as every later frame is
  const kept = verdictOf({ fidelity: vote('fidelity', ['O1'], MET) }, frames(3));
  assert.deepEqual([kept.outcome, kept.by, kept.ask_reasons], ['adopt', 'fidelity', ['reframed']]);
  const { manifest, records } = panel(refused, frames(4));
  assert.match(reduce(manifest, records).error, /4 frames: a letter-reread decision has at most 3/);
});

test('touches_blocking_ac under failed-triage: the option takes the letter rules', () => {
  const marked = { risk: { on: { O1: { touches_blocking_ac: ['AC-3'] } } } };
  // any seat's mark counts; the fidelity seat marks it preserved yet condition (a) is not met
  const unmet = verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], marked));
  assert.deepEqual([unmet.outcome, unmet.option, unmet.by], ['adopt', 'O2', 'unanimous']);
  // one seat's mark took every seat's first choice out by the letter rule: the user is asked at R3
  assert.deepEqual([unmet.ask_at_r3, unmet.ask_reasons], [true, ['letter-rule-removal']]);
  assert.deepEqual(unmet.option_table[0], { id: 'O1', eligible: false, removed: ['letter condition (a) not met (fidelity)'], class: { fidelity: 'D', risk: 'D', progress: 'D' }, intent: 'preserved', touches_blocking_ac: ['AC-3'] });
  const met = verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { ...marked, fidelity: MET }));
  assert.deepEqual([met.outcome, met.option, met.option_table[0].eligible, met.ask_reasons], ['adopt', 'O1', true, []]);
  // condition (a) met with nothing cited does not count
  const uncited = verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { ...marked, fidelity: { letter_cond_a: 'met' } }));
  assert.deepEqual([uncited.option, uncited.option_table[0].removed, uncited.ask_reasons], ['O2', ['letter condition (a) met without evidence (fidelity)'], ['letter-rule-removal']]);
  const lowered = verdictOf(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { ...marked, fidelity: { ...MET, on: { O1: { intent: 'not-preserved' } } } }));
  assert.deepEqual([lowered.option, lowered.option_table[0].removed], ['O2', ['not-preserved (fidelity)']]);
  // no reframe by fix outside a letter re-read: with every option removed it parks
  const only = verdictOf(three(['O1'], ['O1'], ['O1'], { ...marked, fidelity: { fix: 'another reading' } }), { frames: [['O1']] });
  assert.deepEqual([only.outcome, only.reason], ['park', 'no-eligible-option']);
});

test('ask_at_r3: each reason alone, and a second misframed seat parks', () => {
  const agree = (over) => three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], over);
  const asked = {
    'redispatched-ballot': { ...agree(), risk: [null, vote('risk', ['O1', 'O2'])] },
    misframed: agree({ progress: { frame_ok: false, misframed: 'O2 misquotes the triage record' } }),
    preference: agree({ risk: { on: { O1: { flags: ['preference'] } } } }),
    unsettled: agree({ fidelity: { settled_by: [] } }),
    'not-reproduced': agree({ progress: { reproduced: undefined } }),
    // the risk seat still invalid after its re-dispatch: two lenses adopt, and the user is asked
    'short-panel': { ...agree(), risk: [null, null] },
    // one seat marks the losing option as touching a blocking AC, citing nothing: the letter rule removes it
    'letter-rule-removal': agree({ risk: { on: { O2: { touches_blocking_ac: ['AC-7'] } } } }),
  };
  for (const [reason, seats] of Object.entries(asked)) {
    const verdict = verdictOf(seats);
    assert.deepEqual([verdict.outcome, verdict.option, verdict.ask_at_r3, verdict.ask_reasons], ['adopt', 'O1', true, [reason]], reason);
  }
  assert.deepEqual(verdictOf(agree({ progress: { reproduced: { read: 'coder/progress.md:31' } } })).ask_reasons, []);
  assert.deepEqual(verdictOf(agree({ progress: { reproduced: { cmd: '<command>', rc: 0 } } })).ask_reasons, ['not-reproduced']);
  // a preference flag on an option that did not win asks nothing
  assert.deepEqual(verdictOf(agree({ risk: { on: { O2: { flags: ['preference'] } } } })).ask_reasons, []);
  // the progress seat out of the panel: a short panel, and nothing reproduced
  assert.deepEqual(verdictOf({ ...agree(), progress: [null, null] }).ask_reasons, ['short-panel', 'not-reproduced']);
  const parked = verdictOf(agree({ risk: { frame_ok: false, misframed: 'a false binary' }, progress: { frame_ok: false, misframed: 'O2 misquotes' } }));
  assert.deepEqual([parked.outcome, parked.reason], ['park', 'misframed']);
  assert.deepEqual(parked.dissent.map(({ seat, misframed }) => [seat, misframed]), [['risk', 'a false binary'], ['progress', 'O2 misquotes']]);
});

test('a terminal verdict refuses a second reduce; a redispatch or reframe verdict does not', () => {
  const { manifest, records } = panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']));
  for (const outcome of ['adopt', 'park']) {
    assert.deepEqual(reduce(manifest, records, [{ outcome: 'redispatch' }, { outcome }]), { error: `terminal verdict exists: verdict-2.json is ${outcome}, and a decision is reduced to adopt or park once` });
  }
  assert.equal(reduce(manifest, records, [{ outcome: 'redispatch' }, { outcome: 'reframe' }]).verdict.outcome, 'adopt');
});

test('a malformed manifest is an error, never a verdict', () => {
  const { manifest, records } = panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']));
  assert.deepEqual(checkManifest(manifest), []);
  // absolute paths under the session are the same files
  const absolute = { ...manifest, frames: manifest.frames.map((frame) => ({ ...frame, path: join(SESSION, frame.path) })), ballots: manifest.ballots.map((ballot) => ({ ...ballot, path: join(SESSION, ballot.path) })) };
  assert.deepEqual(checkManifest(absolute), []);
  const ballot = (over) => ({ ...manifest, ballots: [{ ...manifest.ballots[0], ...over }, ...manifest.ballots.slice(1)] });
  const broken = [
    [null, /not a json object/],
    [[], /not a json object/],
    [{ ...manifest, trigger: 'blocked' }, /trigger must be one of failed-triage, declared-gate, material-delta, letter-reread/],
    [{ ...manifest, decision: 'impl/s1' }, /decision must be a file-name-safe id/],
    [{ ...manifest, decision: 'my-pick' }, /decision my-pick is not the failed-triage form \{stageKey\}-s\{streak\}/],
    [{ ...manifest, trigger: 'declared-gate' }, /is not the declared-gate form gate-\{slug\}/],
    [{ ...manifest, trigger: 'material-delta' }, /is not the material-delta form PD-\{n\}/],
    [{ ...manifest, session: 'team-session/x' }, /session must be an absolute path/],
    [{ ...manifest, readset: 'build-state.md' }, /readset must be a list of paths/],
    [{ ...manifest, readset: ['build-state.md', 'plan-reviewer/panel-impl-s1-1.md'] }, /readset names a seat record or a verdict: the seats vote blind/],
    [{ ...manifest, readset: ['runtime/panel/impl-s1/verdict-1.json'] }, /the seats vote blind/],
    [{ ...manifest, frames: [] }, /frames must list frame 1/],
    [{ ...manifest, ballots: undefined }, /ballots must be a list/],
    [{ ...manifest, frames: [{ ...manifest.frames[0], v: 2 }] }, /frames\[0\]\.v must be 1/],
    [{ ...manifest, frames: [{ ...manifest.frames[0], path: 'runtime/panel/other/frame-1.md' }] }, /frame 1 path must be <session>runtime\/panel\/impl-s1\/frame-1\.md/],
    [{ ...manifest, frames: [{ ...manifest.frames[0], options: ['O1', 'O3'] }] }, /frame 1 options must be O1\.\.On in order/],
    [{ ...manifest, frames: [{ ...manifest.frames[0], options: [] }] }, /frame 1 options must be O1\.\.On in order/],
    [ballot({ seat: 'judge' }), /ballots\[0\]\.seat must be one of fidelity, risk, progress for failed-triage/],
    [ballot({ frame: 2 }), /ballots\[0\]\.frame names no listed frame/],
    [ballot({ k: 0 }), /ballots\[0\]\.k must be a positive integer/],
    [ballot({ path: 'plan-reviewer/panel-impl-s1-1.md' }), /ballots\[0\]\.path must be <session>goal-auditor\/panel-impl-s1-1\.md/],
    [{ ...manifest, ballots: [...manifest.ballots, manifest.ballots[0]] }, /ballots\[3\]: fidelity record 1 is listed twice, and a seat record is write-once/],
  ];
  for (const [bad, pattern] of broken) {
    assert.match(checkManifest(bad).join('; '), pattern);
    const result = reduce(bad, records);
    assert.match(result.error, /^malformed manifest: /);
    assert.equal(result.verdict, undefined);
    assert.match(seatPrompt(bad, 'risk').error, /^malformed manifest: /);
  }
});

test('planOf reads the latest frame and each seat\'s latest ballot for it', () => {
  const { manifest } = panel({ fidelity: [null, vote('fidelity', ['O1'])], risk: vote('risk', ['O1']) }, { frames: [['O1'], ['O1', 'O2']] });
  manifest.ballots.push({ seat: 'risk', frame: 1, k: 7, path: 'plan-reviewer/panel-impl-s1-7.md' });
  const plan = planOf(manifest);
  assert.deepEqual(plan.frame, { v: 2, path: 'runtime/panel/impl-s1/frame-2.md', options: ['O1', 'O2'] });
  assert.deepEqual(plan.ballots.map(({ seat, entry, count, nextK }) => [seat, entry?.k ?? null, count, nextK]), [['fidelity', 2, 2, 3], ['risk', 1, 1, 8], ['progress', null, 0, 1]]);
  // the ballots a seat's latest one came after, for the latest frame only
  assert.deepEqual(plan.ballots.map(({ earlier }) => earlier.map(({ k }) => k)), [[1], [], []]);
});

test('seatPrompt: one source for the header, paths, lens, class facts, veto keys, vote schema and STATUS semantics', () => {
  const { manifest } = panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']));
  const prompts = Object.fromEntries(Object.keys(DIRS).map((seat) => [seat, seatPrompt(manifest, seat).text]));
  assert.equal(prompts.fidelity.split('\n')[0], 'Phase: panel (prompt-carried — adoption-brief fidelity seat)');
  for (const [seat, text] of Object.entries(prompts)) {
    assert.equal(text.split('\n')[0], `Phase: panel (prompt-carried — adoption-brief ${seat} seat)`);
    assert.ok(text.includes('Decision: impl-s1 · trigger: failed-triage · frame: 1'), seat);
    assert.ok(text.includes(`quotes only: the question and the closed option list O1, O2: ${SESSION}/runtime/panel/impl-s1/frame-1.md`), seat);
    assert.ok(text.includes(`  - ${SESSION}/build-state.md\n  - ${SESSION}/coder/progress.md`), seat);
    assert.ok(text.includes(`One file, write-once: ${SESSION}/${DIRS[seat]}/panel-impl-s1-1.md`), seat);
    // the session root and the sealed contract are named whatever the read-set lists
    assert.ok(text.includes(`Session: ${SESSION} — a bare file name in this prompt is under it.`), seat);
    assert.ok(text.includes('- The sealed contract under the session, also when the read-set omits it: prompt.md, definition-of-done.md, requirements.md, map.md, goal-auditor/sat.md.'), seat);
    // only the fidelity seat's conditions reach the ruling, and each prompt says where a limit goes
    assert.equal(text.includes('`conditions`: limits the option must keep, verbatim sentences.'), seat === 'fidelity', seat);
    assert.equal(text.includes("`conditions`: leave `[]`. Only the fidelity seat's conditions reach the ruling; a limit you need is a cited veto, or goes in your reasoning."), seat !== 'fidelity', seat);
    assert.ok(text.includes('Never read another panel record of this decision (`panel-impl-s1-*.md` under goal-auditor/, plan-reviewer/, architect/; only the one under Write is yours) or a `verdict-*.json` beside the frame'), seat);
    assert.ok(text.includes(`## Lens: ${seat}`), seat);
    for (const key of KEYS) assert.ok(text.includes(`- \`${key}\` (`), `${seat}: ${key}`);
    assert.ok(text.includes("- H: the agent lacks the means (credential, account, biometric, physical act), or the plan names a person's judgement as the content."), seat);
    assert.ok(text.includes("- S: the effect leaves the working tree (push, deploy, host or service change, remote-state mutation, external or production URL, authenticated session), costs money, cannot be undone by reverting named paths, changes map.md Destination or Out of scope, lowers a blocking AC's intent, is an INTEGRITY condition, or raises a cap / removes a grader role, HITL task or PARK row."), seat);
    assert.ok(text.includes('- D: everything else.'), seat);
    assert.ok(text.endsWith('STATUS: CLEAN means the vote block is complete, whatever it says. A veto, a not-preserved and a dissent are finished votes and live in the vote block. BLOCKED / NEEDS_CONTEXT only when the seat could not assess. A goal question for the human is class H with its key, never a STATUS.'), seat);
    assert.ok(text.includes('Three blind seats (fidelity, risk, progress) vote on one closed option list'), seat);
    // the printed schema names this seat, decision and frame, and as printed it is no vote
    const printed = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(text)[1]);
    assert.deepEqual([printed.seat, printed.decision, printed.frame, printed.options.map(({ id }) => id)], [seat, 'impl-s1', 1, ['O1', 'O2']]);
    assert.match(parseVote(record(printed)).error, /no usable stop\.class/);
    const classed = { ...printed, stop: { class: 'D' } };
    assert.equal(verdictOf({ ...three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']), [seat]: record(classed) }).seats[0].reason, 'incomplete-options');
  }
  assert.ok(JSON.parse(/```json\n([\s\S]*?)\n```/.exec(prompts.fidelity)[1]).letter_cond_a);
  assert.ok(JSON.parse(/```json\n([\s\S]*?)\n```/.exec(prompts.progress)[1]).reproduced);
  assert.ok(!prompts.risk.includes('"reproduced"') && !prompts.risk.includes('"letter_cond_a"'));
  // the progress seat re-runs only what is local and repeatable: the blocked command can itself be a class S effect
  assert.ok(prompts.progress.includes('- First reproduce the stop: read the line the question quotes, or re-run the command that failed only when it is local and repeatable (no push, deploy, host or service change, spend or remote write; else read its recorded output), and record it in `reproduced`'));
  assert.ok(prompts.progress.includes('a file no task owns: say so in your reasoning and rank it lower.'));
  assert.ok(prompts.fidelity.includes('cite it in `cond_a_evidence`, and a `met` without it does not count;'));
  // a declared gate is classed by what it reserves
  const gate = panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']), { decision: 'gate-vendor-pick', trigger: 'declared-gate' }).manifest;
  assert.ok(seatPrompt(gate, 'risk').text.includes('`stop` classes what the gate reserves, by its effect and not by the plan\'s label; O1 is always "the run does what the gate reserves". Class O1 as you class `stop`: a cited H or S on either parks the gate.'));
  // a letter re-read seats the fidelity seat alone and says it is a veto check
  const letter = panel({ fidelity: vote('fidelity', ['O1']) }, { decision: 'PD-4', trigger: 'letter-reread', frames: [['O1'], ['O1']] }).manifest;
  const alone = seatPrompt(letter, 'fidelity').text;
  assert.ok(alone.includes("You sit alone. This is a veto check on a re-read of a blocking AC's letter, not a consensus"));
  assert.ok(alone.includes('Decision: PD-4 · trigger: letter-reread · frame: 2 (reading 2 of at most 3)'));
  assert.deepEqual(seatPrompt(letter, 'risk'), { error: 'no risk seat: letter-reread seats fidelity' });
  // the ballot entry comes before the dispatch, and a re-dispatch is handed its reason
  const unseated = panel({ fidelity: vote('fidelity', ['O1', 'O2']) }).manifest;
  assert.deepEqual(seatPrompt(unseated, 'risk'), { error: 'no ballot entry for the risk seat at frame 1: append it to the manifest before the dispatch' });
  const again = seatPrompt(panel({ risk: [null, null] }).manifest, 'risk', { reason: 'status', detail: 'the record ends STATUS: BLOCKED' }).text;
  assert.ok(again.includes('This is a re-dispatch: the earlier risk record was not counted (status: the record ends STATUS: BLOCKED). Do not read it'));
  assert.ok(again.includes(`One file, write-once: ${SESSION}/plan-reviewer/panel-impl-s1-2.md`));
  assert.ok(seatPrompt(panel(three(['O1', 'O2', 'O3'], ['O1', 'O2', 'O3'], ['O1', 'O2', 'O3']), { frames: [['O1', 'O2'], ['O1', 'O2', 'O3']] }).manifest, 'risk').text.includes('This frame adds the options the seats of frame 1 found missing.'));
});

test('parseArgs: four subcommands, their arguments, no flags', () => {
  assert.deepEqual(parseArgs(['prompt', '/s/manifest.json', 'risk']), { command: 'prompt', manifest: '/s/manifest.json', seat: 'risk' });
  assert.deepEqual(parseArgs(['reduce', '/s/manifest.json']), { command: 'reduce', manifest: '/s/manifest.json' });
  assert.deepEqual(parseArgs(['check', '/s']), { command: 'check', session: '/s' });
  assert.deepEqual(parseArgs(['void', '/s', 'impl-s1']), { command: 'void', session: '/s', decision: 'impl-s1' });
  assert.match(parseArgs(['void', '/s']).error, /void: decision missing/);
  assert.match(parseArgs([]).error, /subcommand missing/);
  assert.match(parseArgs(['vote', '/s']).error, /unknown subcommand: vote/);
  assert.match(parseArgs(['constructor', '/s']).error, /unknown subcommand: constructor/);
  assert.match(parseArgs(['reduce']).error, /reduce: manifest missing/);
  assert.match(parseArgs(['prompt', '/s/manifest.json']).error, /prompt: seat missing/);
  assert.match(parseArgs(['prompt', '/s/manifest.json', 'judge']).error, /unknown seat: judge \(fidelity, risk, progress\)/);
  assert.match(parseArgs(['reduce', '/s/manifest.json', '/s/other.json']).error, /extra argument: \/s\/other\.json/);
  assert.match(parseArgs(['check', '/s', '--fix']).error, /unknown flag: --fix/);
});

// a session on disk that holds one panel: its frames, its manifest and every record that is not null. into names a
// session already on disk that gains the panel
const FRAME = '# Frame 1\n\nQuestion (coder/progress.md:31): "STATUS: BLOCKED — the export route has two readers"\n\n- O1 (worker, coder/progress.md:33): "keep the v1 route and add v2 beside it"\n- O2 (triage, architect/triage-impl-1.md:12): "move both readers to v2"\n';
const onDisk = ({ manifest, records }, into = null) => {
  const session = into ?? mkdtempSync(join(tmpdir(), 'decision-panel-'));
  if (into === null) made.push(session);
  const put = (rel, text) => {
    mkdirSync(dirname(join(session, rel)), { recursive: true });
    writeFileSync(join(session, rel), text);
  };
  for (const frame of manifest.frames) put(frame.path, FRAME.replace('Frame 1', `Frame ${frame.v}`));
  for (const [path, text] of Object.entries(records)) put(path, text);
  const dir = join(session, 'runtime', 'panel', manifest.decision);
  const live = { ...manifest, session };
  put(join('runtime', 'panel', manifest.decision, 'manifest.json'), JSON.stringify(live, null, 2));
  return { session, dir, put, manifest: live, manifestPath: join(dir, 'manifest.json') };
};
const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

// one card of the store afk-adoptions.md in the form afk.md §Record gives it: a run adoption unless gate and written
// say otherwise. panel is the Panel cell; null leaves the field out, as every card before the panel did
const RUN_GATE = 'team-kit-run § Autonomy contract, BLOCKED after failed triage — afk.md §Gates #18';
const card = (k, slug, { panel = null, gate = RUN_GATE, written = 'build-state.md → Orchestrator rulings PD-3; coder/progress.md §T-4' } = {}) => [
  `## A-${k} ${slug}`,
  '',
  '| Field | Value |',
  '|---|---|',
  '| Status | UNRATIFIED (afk, 2026-12-11) |',
  `| Gate | ${gate} |`,
  `| Map row | D-${k} ${slug} |`,
  `| Written under it | ${written} |`,
  '| Authority | run unattended default — standing work authorization, not approval |',
  ...(panel === null ? [] : [`| Panel | ${panel} |`]),
  '',
  `Scope: ${slug}`,
  '',
].join('\n');
// the store: its first card heading is line 5
const store = (...cards) => `# afk adoptions — panel\n\nClaude lane · run unattended default · append-only\n\n${cards.join('\n')}`;
// a session on disk with a ledger and a card store and no panel, as every run before the panel left one. name is
// the session folder's name: the pre-panel list reads it
const LEDGER = '# Build state\n\n## Orchestrator rulings (PD-n)\n\n| PD-3 | (a) adopt the worker\'s option … (d) grade T-4 against it; UNRATIFIED (afk, 2026-12-11); card: afk-adoptions.md#a-1-export-route |\n';
// a row that links a card the store does not hold fails: the ledger links A-1 export-route only where the store has it
// its row then records no adoption: one that says UNRATIFIED (afk with no marker and no card fails by itself (BARE)
const UNLINKED = LEDGER.replace('; UNRATIFIED (afk, 2026-12-11); card: afk-adoptions.md#a-1-export-route', '');
const BARE = LEDGER.replace('; card: afk-adoptions.md#a-1-export-route', '');
const sessionWith = (cards, { name = 'session', ledger = cards?.some((text) => text.startsWith('## A-1 export-route\n')) ? LEDGER : UNLINKED } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'decision-panel-'));
  made.push(root);
  const session = join(root, name);
  mkdirSync(session);
  if (ledger !== null) writeFileSync(join(session, 'build-state.md'), ledger);
  if (cards !== null) writeFileSync(join(session, 'afk-adoptions.md'), store(...cards));
  return session;
};
const NO_PANEL = 'the card names no Panel verdict: an adoption rests on a panel verdict; cite it, or park the item';
// what made a card with no run gate a run adoption
const NO_LANE = ' (its Gate names no lane: read as a run adoption)';
const IN_LEDGER = ' (its "Written under it" names build-state.md: read as a run adoption)';
const LINKED = ' (a row of build-state.md links the card: read as a run adoption)';
const JOURNAL = 'runtime/panel/journal.ndjson';
const adopts = (cite, option = 'O1') => `${cite} adopts ${option} by unanimous, 4 hashes match`;
// the card of one adoption, and the name check gives its lines
const A1 = 'afk-adoptions.md:5 A-1 export-route';
const adoption = (cite) => store(card(1, 'export-route', { panel: `${cite} — by unanimous` }));

test('the CLI reduce writes the next verdict beside the manifest, prints it and hashes what it read', () => {
  const { session, dir, manifestPath } = onDisk(panel(three(['O2', 'O1'], ['O1', 'O2'], ['O2', 'O1'])));
  const result = cli('reduce', manifestPath);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const written = JSON.parse(readFileSync(join(dir, 'verdict-1.json'), 'utf8'));
  assert.deepEqual(JSON.parse(result.stdout), written);
  assert.equal(result.stderr, `verdict written: ${join(dir, 'verdict-1.json')}\n`);
  assert.deepEqual([written.outcome, written.option, written.by], ['adopt', 'O2', 'majority']);
  // the frame first, then the ballots in seat precedence, each keyed as the manifest writes it
  assert.deepEqual(Object.entries(written.hashes), ['runtime/panel/impl-s1/frame-1.md', 'goal-auditor/panel-impl-s1-1.md', 'plan-reviewer/panel-impl-s1-1.md', 'architect/panel-impl-s1-1.md'].map((path) => [path, sha(join(session, path))]));
  assert.deepEqual(Object.keys(written), ['decision', 'trigger', 'frame', 'outcome', 'reason', 'option', 'by', 'conditions', 'ask_at_r3', 'ask_reasons', 'valid_seats', 'invalid', 'vetoes', 'voided_vetoes', 'dissent', 'seats', 'missing', 'option_table', 'first_choices', 'choices', 'hashes']);
});

test('the CLI: a missing seat is re-dispatched, reduced again, and the terminal verdict refuses a third reduce', () => {
  const { dir, put, manifest, manifestPath } = onDisk(panel({ fidelity: null, risk: vote('risk', ['O1', 'O2']), progress: vote('progress', ['O1', 'O2']) }));
  const first = cli('reduce', manifestPath);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.deepEqual([JSON.parse(first.stdout).outcome, JSON.parse(first.stdout).seats], ['redispatch', [{ seat: 'fidelity', reason: 'missing', detail: 'the seat record is not on disk', next_k: 2 }]]);
  // a record that was not on disk is not hashed
  assert.deepEqual(Object.keys(JSON.parse(first.stdout).hashes), ['runtime/panel/impl-s1/frame-1.md', 'plan-reviewer/panel-impl-s1-1.md', 'architect/panel-impl-s1-1.md']);
  // before the ballot is appended the prompt would name record 1 as the file to write: refused
  const early = cli('prompt', manifestPath, 'fidelity');
  assert.deepEqual([early.status, early.stdout], [1, '']);
  assert.match(early.stderr, /^FAIL: the fidelity seat is re-dispatched to record 2: append that ballot to the manifest before the dispatch \(record 1 is write-once\)\n$/);
  // the orchestrator appends the ballot, prints the prompt with the reason, the fresh seat writes its record
  const next = { ...manifest, ballots: [...manifest.ballots, { seat: 'fidelity', frame: 1, k: 2, path: 'goal-auditor/panel-impl-s1-2.md' }] };
  writeFileSync(manifestPath, JSON.stringify(next));
  const prompt = cli('prompt', manifestPath, 'fidelity');
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.match(prompt.stdout, /^Phase: panel \(prompt-carried — adoption-brief fidelity seat\)\n/);
  assert.ok(prompt.stdout.includes('This is a re-dispatch: the earlier fidelity record was not counted (missing: the seat record is not on disk).'));
  assert.ok(prompt.stdout.includes(`One file, write-once: ${join(manifest.session, 'goal-auditor/panel-impl-s1-2.md')}`));
  assert.ok(!cli('prompt', manifestPath, 'risk').stdout.includes('This is a re-dispatch'));
  put('goal-auditor/panel-impl-s1-2.md', record({ decision: 'impl-s1', frame: 1, ...vote('fidelity', ['O1', 'O2']) }));
  const second = cli('reduce', manifestPath);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const verdict = JSON.parse(readFileSync(join(dir, 'verdict-2.json'), 'utf8'));
  assert.deepEqual([verdict.outcome, verdict.option, verdict.by, verdict.ask_reasons], ['adopt', 'O1', 'unanimous', ['redispatched-ballot']]);
  const third = cli('reduce', manifestPath);
  assert.equal(third.status, 1);
  assert.equal(third.stdout, '');
  assert.match(third.stderr, /^FAIL: terminal verdict exists: verdict-2\.json is adopt, and a decision is reduced to adopt or park once\n$/);
  assert.equal(existsSync(join(dir, 'verdict-3.json')), false);
});

test('a counted ballot is never replaced: a second ballot stands only where the first was no vote', () => {
  const agree = three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']);
  const vetoed = vote('risk', ['O1', 'O2'], { on: { O1: CITED } });
  // the first risk record holds a cited veto on O1: a second record without it must not make the veto disappear
  const replaced = panel({ ...agree, risk: [vetoed, vote('risk', ['O1', 'O2'])] });
  assert.deepEqual(reduce(replaced.manifest, replaced.records), { error: 'ballot 2 of the risk seat replaces a counted ballot (plan-reviewer/panel-impl-s1-1.md): a seat is re-dispatched only when its record is invalid' });
  // a record that ends ERRORS_REMAINING is a counted vote too
  const errors = panel({ ...agree, risk: [vetoed, vote('risk', ['O1', 'O2'])] }, { status: { risk: 'STATUS: ERRORS_REMAINING — O1 pushes' } });
  assert.match(reduce(errors.manifest, errors.records).error, /^ballot 2 of the risk seat replaces a counted ballot/);
  // through the CLI: exit 1, nothing written
  const { dir, manifestPath } = onDisk(replaced);
  const refused = cli('reduce', manifestPath);
  assert.deepEqual([refused.status, refused.stdout], [1, '']);
  assert.match(refused.stderr, /^FAIL: ballot 2 of the risk seat replaces a counted ballot \(plan-reviewer\/panel-impl-s1-1\.md\): /);
  assert.equal(existsSync(join(dir, 'verdict-1.json')), false);
  // a first record that was no vote is read and hashed with the one that came after it
  const blocked = record({ decision: 'impl-s1', frame: 1, ...vetoed }, 'STATUS: BLOCKED — could not assess');
  const redone = onDisk(panel({ ...agree, risk: [blocked, vote('risk', ['O1', 'O2'])] }));
  const verdict = JSON.parse(cli('reduce', redone.manifestPath).stdout);
  assert.deepEqual([verdict.outcome, verdict.option, verdict.ask_reasons], ['adopt', 'O1', ['redispatched-ballot']]);
  assert.deepEqual(Object.keys(verdict.hashes), ['runtime/panel/impl-s1/frame-1.md', 'goal-auditor/panel-impl-s1-1.md', 'plan-reviewer/panel-impl-s1-1.md', 'plan-reviewer/panel-impl-s1-2.md', 'architect/panel-impl-s1-1.md']);
});

test('the CLI through the run-lane symlink still reduces', () => {
  assert.equal(realpathSync(runLink), realpathSync(script));
  const { dir, manifestPath } = onDisk(panel({ fidelity: vote('fidelity', ['O1'], MET) }, { decision: 'PD-4', trigger: 'letter-reread', frames: [['O1']] }));
  const result = spawnSync(process.execPath, [runLink, 'reduce', manifestPath], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual([JSON.parse(result.stdout).outcome, JSON.parse(result.stdout).by], ['adopt', 'fidelity']);
  assert.equal(existsSync(join(dir, 'verdict-1.json')), true);
  // a park is terminal too
  const parked = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { stop: { ...CITED } } })));
  assert.equal(JSON.parse(cli('reduce', parked.manifestPath).stdout).outcome, 'park');
  assert.match(cli('reduce', parked.manifestPath).stderr, /terminal verdict exists: verdict-1\.json is park/);
  assert.equal(existsSync(join(parked.dir, 'verdict-2.json')), false);
});

test('the CLI exits 1 on a malformed manifest, a stray manifest or a missing frame and writes no verdict', () => {
  const { session, dir, manifest, manifestPath } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  const inputs = {
    '{ not json': /^FAIL: malformed manifest: not json/,
    '[]': /^FAIL: malformed manifest: the manifest is not a json object\n$/,
    [JSON.stringify({ ...manifest, trigger: 'blocked', decision: 'x' })]: /^FAIL: malformed manifest: trigger must be one of /,
    // a manifest that names another session is not that session's manifest of the decision
    [JSON.stringify({ ...manifest, session: join(session, 'elsewhere') })]: /^FAIL: the manifest of impl-s1 is <session>runtime\/panel\/impl-s1\/manifest\.json: .*\/manifest\.json is another file\n$/,
  };
  for (const [text, pattern] of Object.entries(inputs)) {
    writeFileSync(manifestPath, text);
    for (const args of [['reduce', manifestPath], ['prompt', manifestPath, 'risk']]) {
      const result = cli(...args);
      assert.equal(result.status, 1, text.slice(0, 40));
      assert.equal(result.stdout, '');
      assert.match(result.stderr, pattern);
    }
    assert.equal(existsSync(join(dir, 'verdict-1.json')), false);
  }
  const gone = cli('reduce', join(dir, 'no-manifest.json'));
  assert.deepEqual([gone.status, gone.stdout], [1, '']);
  assert.match(gone.stderr, /^FAIL: manifest not found: /);
  // a copy of the manifest in another folder would number its own verdicts, past a terminal one
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const copy = join(dir, 'retry', 'manifest.json');
  mkdirSync(dirname(copy));
  writeFileSync(copy, JSON.stringify(manifest));
  for (const args of [['reduce', copy], ['prompt', copy, 'risk']]) {
    const stray = cli(...args);
    assert.deepEqual([stray.status, stray.stdout], [1, ''], args[0]);
    assert.match(stray.stderr, /^FAIL: the manifest of impl-s1 is <session>runtime\/panel\/impl-s1\/manifest\.json: .*\/retry\/manifest\.json is another file\n$/);
  }
  assert.equal(existsSync(join(dir, 'retry', 'verdict-1.json')), false);
  // the frame is gone
  const frame = join(session, manifest.frames[0].path);
  const frameBytes = readFileSync(frame);
  rmSync(frame);
  const unframed = cli('reduce', manifestPath);
  assert.deepEqual([unframed.status, unframed.stdout], [1, '']);
  assert.match(unframed.stderr, /^FAIL: frame not found: runtime\/panel\/impl-s1\/frame-1\.md\n$/);
  assert.equal(existsSync(join(dir, 'verdict-1.json')), false);
  writeFileSync(frame, frameBytes);
  // a verdict that is not json is never read as "no verdict yet"
  writeFileSync(join(dir, 'verdict-1.json'), '{ torn');
  const torn = cli('reduce', manifestPath);
  assert.equal(torn.status, 1);
  assert.match(torn.stderr, /^FAIL: verdict-1\.json beside the manifest is not json\n$/);
  assert.equal(existsSync(join(dir, 'verdict-2.json')), false);
});

test('the CLI exits 2 on a usage error, with the usage line on stderr', () => {
  const { session, manifestPath } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  for (const args of [[], ['vote'], ['reduce'], ['reduce', manifestPath, manifestPath], ['prompt', manifestPath], ['prompt', manifestPath, 'judge'], ['check'], ['check', 'relative/dir'], ['check', join(session, 'no-such-dir')], ['check', session, '--fix'], ['void'], ['void', session], ['void', 'relative/dir', 'impl-s1'], ['void', join(session, 'no-such-dir'), 'impl-s1']]) {
    const result = cli(...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.includes(USAGE), result.stderr);
  }
});

test('check: every adoption row names a panel verdict that adopts, whose hashes match and whose conditions it quotes', () => {
  const conditions = ['The export keeps the v1 column order.', 'No reader of `/v1/export` | `/v2/export` is removed.'];
  const { session, put, manifestPath } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { fidelity: { on: { O1: { conditions } } } })));
  assert.equal(cli('reduce', manifestPath).status, 0);
  const ledger = (rows) => put('build-state.md', `# Build state\n\n## Orchestrator rulings (PD-n)\n\n${rows}\n`);
  const row = (rest) => `| PD-3 | (a) adopt O1 … (d) grade T-4 against it; UNRATIFIED (afk, 2026-12-11); triage: impl streak 1; adoption: impl streak 1${rest} |`;
  const quoted = `; conditions: "${conditions[0]}" "No reader of \`/v1/export\` \\| \`/v2/export\` is removed."`;
  const run = () => checkSession(session);
  const failsWith = (pattern) => {
    const result = run();
    assert.equal(result.code, 1, result.out.join('\n'));
    assert.match(result.out.filter((line) => line.startsWith('FAIL: ')).join('\n'), pattern);
  };

  ledger('| PD-1 | a triage ruling; triage: impl streak 1 |');
  assert.deepEqual(run(), { code: 0, out: ['OK: build-state.md carries no adoption row'] });

  // the adoption's card names the verdict its row cites
  const cardOk = `OK: ${A1} — ${adopts('runtime/panel/impl-s1/verdict-1.json')}`;
  put('afk-adoptions.md', adoption('runtime/panel/impl-s1/verdict-1.json'));
  ledger(row(`; panel: runtime/panel/impl-s1/verdict-1.json${quoted}`));
  assert.deepEqual(run(), { code: 0, out: ['OK: build-state.md:5 adoption: impl streak 1 — runtime/panel/impl-s1/verdict-1.json adopts O1 by unanimous, 4 hashes match', cardOk] });
  // the path as ledgers write it: in a code span, from $S, or absolute
  for (const cited of ['`runtime/panel/impl-s1/verdict-1.json`', '$S/runtime/panel/impl-s1/verdict-1.json', join(session, 'runtime/panel/impl-s1/verdict-1.json')]) {
    ledger(row(`; panel: ${cited}${quoted}`));
    assert.equal(run().code, 0, cited);
  }
  // a sentence may end on the path: the period is no part of it
  for (const cited of ['runtime/panel/impl-s1/verdict-1.json.', '`runtime/panel/impl-s1/verdict-1.json`.', 'runtime/panel/impl-s1/verdict-1.json. Next: relaunch']) {
    ledger(row(`${quoted}; panel: ${cited}`));
    assert.deepEqual(run(), { code: 0, out: ['OK: build-state.md:5 adoption: impl streak 1 — runtime/panel/impl-s1/verdict-1.json adopts O1 by unanimous, 4 hashes match', cardOk] }, cited);
  }
  // .json.bak and .jsonl are other files: no verdict path
  for (const cited of ['runtime/panel/impl-s1/verdict-1.json.bak', 'runtime/panel/impl-s1/verdict-1.jsonl']) {
    ledger(row(`; panel: ${cited}${quoted}`));
    failsWith(/^FAIL: build-state\.md:5 adoption: impl streak 1 — the row names no "panel: <verdict path>"/);
  }

  ledger(row(''));
  failsWith(/^FAIL: build-state\.md:5 adoption: impl streak 1 — the row names no "panel: <verdict path>"/);
  // a panel path on another row does not count
  ledger(`${row('')}\n| PD-4 | park; panel: runtime/panel/impl-s1/verdict-1.json |`);
  failsWith(/the row names no "panel: <verdict path>"/);
  ledger(row('; panel: runtime/panel/impl-s1/verdict-9.json'));
  failsWith(/panel verdict not found: runtime\/panel\/impl-s1\/verdict-9\.json/);
  ledger(row('; panel: runtime/panel/impl-s1/verdict-1.json'));
  failsWith(/the row does not quote the verdict's condition verbatim: "The export keeps the v1 column order\." \(runtime\/panel\/impl-s1\/verdict-1\.json\)/);
  // the conditions are quoted on the ledger row: the card owes its verdict, not the quote
  assert.ok(run().out.includes(cardOk));
  ledger(row(`; panel: runtime/panel/impl-s1/verdict-1.json; conditions: "${conditions[0]}" and no reader is removed`));
  failsWith(/does not quote the verdict's condition verbatim: "No reader of/);

  // a section row: the marker, the panel path and the wrapped quotes sit on different lines of one ### PD-n
  ledger(`### PD-3 export-route\n\n(a) Ruling: adopt O1.\ntriage: impl streak 1; adoption: impl streak 1\n\n(d) Grader instruction. Conditions:\n> The export keeps the v1\n> column order.\n- No reader of \`/v1/export\` | \`/v2/export\` is removed.\n\npanel: \`runtime/panel/impl-s1/verdict-1.json\`\n\n### PD-4 other\n\nnothing`);
  assert.deepEqual(run().out, ['OK: build-state.md:8 adoption: impl streak 1 — runtime/panel/impl-s1/verdict-1.json adopts O1 by unanimous, 4 hashes match', cardOk]);
  ledger(`### PD-3 export-route\n\nadoption: impl streak 1\n\n### PD-4 other\n\npanel: runtime/panel/impl-s1/verdict-1.json${quoted}`);
  failsWith(/build-state\.md:7 adoption: impl streak 1 — the row names no "panel: <verdict path>"/);

  // prose that says "adoption:" is named, never failed. the row adopts nothing, so the store holds no card for it
  put('afk-adoptions.md', store());
  ledger(`RATIFIED (user, 2026-12-11); authorization at adoption: run unattended default; card: afk-adoptions.md#a-5`);
  assert.deepEqual(run(), { code: 0, out: ['WARN: build-state.md:5 says "adoption:" outside the marker form "adoption: <stageKey> streak <k>" — not checked', 'OK: build-state.md carries no adoption row'] });
  put('afk-adoptions.md', adoption('runtime/panel/impl-s1/verdict-1.json'));

  // a ballot edited after the verdict, then a frame that is gone
  ledger(row(`; panel: runtime/panel/impl-s1/verdict-1.json${quoted}`));
  const ballot = join(session, 'plan-reviewer/panel-impl-s1-1.md');
  const bytes = readFileSync(ballot, 'utf8');
  writeFileSync(ballot, bytes.replace('"O1",\n    "O2"', '"O2",\n    "O1"'));
  assert.notEqual(readFileSync(ballot, 'utf8'), bytes);
  // the row and the card rest on the one verdict: both say what changed under it
  const changed = 'plan-reviewer/panel-impl-s1-1.md changed since the verdict hashed it (runtime/panel/impl-s1/verdict-1.json)';
  assert.deepEqual(run(), { code: 1, out: [`FAIL: build-state.md:5 adoption: impl streak 1 — ${changed}`, `FAIL: ${A1} — ${changed}`] });
  writeFileSync(ballot, bytes);
  assert.equal(run().code, 0);
  rmSync(join(session, 'runtime/panel/impl-s1/frame-1.md'));
  failsWith(/runtime\/panel\/impl-s1\/frame-1\.md is gone since the verdict hashed it/);
});

test('check: a verdict that does not adopt, has no hashes or is no json fails; so does a session without build-state.md', () => {
  const { session, dir, put } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  assert.deepEqual(checkSession(session), { code: 1, out: ['FAIL: build-state.md not found — the adoption rows live in its Orchestrator rulings'] });
  put('build-state.md', '- PD-2: adopt O1; adoption: impl streak 1; panel: runtime/panel/impl-s1/verdict-1.json\n- PD-3: triage: qual streak 1\n');
  put('afk-adoptions.md', adoption('runtime/panel/impl-s1/verdict-1.json'));
  const verdicts = {
    [JSON.stringify({ outcome: 'park', reason: 'stop-veto', hashes: {} })]: /panel verdict runtime\/panel\/impl-s1\/verdict-1\.json is park, not adopt: no adopt verdict parks/,
    [JSON.stringify({ outcome: 'redispatch' })]: /is redispatch, not adopt/,
    [JSON.stringify({ outcome: 'adopt', option: 'O1', by: 'unanimous', hashes: {} })]: /panel verdict runtime\/panel\/impl-s1\/verdict-1\.json carries no hashes/,
    [JSON.stringify({ outcome: 'adopt', option: 'O1', by: 'unanimous' })]: /carries no hashes/,
    '{ torn': /panel verdict is not json: runtime\/panel\/impl-s1\/verdict-1\.json/,
    '[]': /is unreadable, not adopt/,
  };
  for (const [text, pattern] of Object.entries(verdicts)) {
    writeFileSync(join(dir, 'verdict-1.json'), text);
    const result = checkSession(session);
    assert.equal(result.code, 1, text);
    assert.match(result.out.join('\n'), pattern);
    assert.match(result.out[0], /^FAIL: build-state\.md:1 adoption: impl streak 1 — /);
    // the card's verdict takes the same checks
    assert.match(result.out.filter((line) => line.startsWith(`FAIL: ${A1} — `)).join('\n'), pattern);
  }
  // through the CLI: lines on stdout, exit 1 on a violation and 0 when clean
  const failed = cli('check', session);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /^FAIL: build-state\.md:1 adoption: impl streak 1 — /);
  rmSync(join(dir, 'verdict-1.json'));
  assert.equal(cli('reduce', join(dir, 'manifest.json')).status, 0);
  const passed = cli('check', session);
  assert.equal(passed.status, 0, passed.stdout);
  assert.equal(passed.stdout, [
    `OK: build-state.md:1 adoption: impl streak 1 — ${adopts('runtime/panel/impl-s1/verdict-1.json')}`,
    `OK: ${A1} — ${adopts('runtime/panel/impl-s1/verdict-1.json')}`,
    'TALLY: decisions=1 adopt=1 park=0 open=0 redispatch=0 reframe=0 ask_at_r3=0 uncited_adopt=0 voided=0 cards=run:1,legacy:0,create:0 parks=none opens=none voids=none',
    '',
  ].join('\n'));
});

test('check: the cited verdict is derived state, bound to its decision folder, the marker and the manifest beside it', () => {
  const agree = () => panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']));
  const { session, dir, put, manifestPath } = onDisk(agree());
  assert.equal(cli('reduce', manifestPath).status, 0);
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  const honest = readFileSync(join(dir, 'verdict-1.json'), 'utf8');
  // the row and the card of the adoption cite the same verdict
  const ledger = (marker, path = cite) => {
    put('build-state.md', `- PD-2: adopt O1; adoption: ${marker}; panel: ${path}\n`);
    put('afk-adoptions.md', adoption(path));
  };
  const cardOk = (path = cite) => `OK: ${A1} — ${adopts(path)}`;
  // the row's line, then every other line of the check: a card names no stage, so its line stays OK where only
  // the marker is wrong
  const failsWith = (pattern, rest = [cardOk()]) => {
    const result = checkSession(session);
    assert.equal(result.code, 1, result.out.join('\n'));
    assert.match(result.out[0], pattern);
    assert.deepEqual(result.out.slice(1), rest);
  };
  ledger('impl streak 1');
  assert.equal(checkSession(session).code, 0);
  // one failed-triage verdict backs one stage streak: the marker of another stage or streak does not borrow it
  ledger('fix-ac streak 1');
  failsWith(/^FAIL: build-state\.md:1 adoption: fix-ac streak 1 — panel verdict runtime\/panel\/impl-s1\/verdict-1\.json decides impl-s1, the marker names fix-ac-s1$/);
  ledger('impl streak 2');
  failsWith(/decides impl-s1, the marker names impl-s2$/);
  ledger('PD-7 streak 1');
  failsWith(/decides impl-s1, the marker names PD-7-s1$/);
  // a verdict edited after the reduce, and a hand-written one that hashes an unrelated file. the card fails with
  // the row, and the journal holds the hash of the file reduce wrote
  const underived = (path = cite) => `panel verdict ${path} is not what reduce gives for the manifest beside it`;
  const rewritten = [`FAIL: ${A1} — ${underived()}`, `FAIL: ${cite} — changed since the journal recorded it (${JOURNAL}:1)`];
  ledger('impl streak 1');
  writeFileSync(join(dir, 'verdict-1.json'), honest.replace('"option": "O1"', '"option": "O2"'));
  failsWith(/^FAIL: build-state\.md:1 adoption: impl streak 1 — panel verdict runtime\/panel\/impl-s1\/verdict-1\.json is not what reduce gives for the manifest beside it$/, rewritten);
  put('notes.md', 'unrelated\n');
  writeFileSync(join(dir, 'verdict-1.json'), JSON.stringify({ decision: 'impl-s1', trigger: 'failed-triage', frame: 1, outcome: 'adopt', option: 'O2', by: 'unanimous', conditions: [], hashes: { 'notes.md': sha(join(session, 'notes.md')) } }));
  failsWith(/is not what reduce gives for the manifest beside it$/, rewritten);
  writeFileSync(join(dir, 'verdict-1.json'), honest);
  assert.equal(checkSession(session).code, 0);
  // the honest verdict under another number: verdict-2 beside it is no second reduce, verdict-3 skips a number.
  // reduce wrote neither, so the journal knows neither
  const unjournaled = (path) => `FAIL: ${path} — not in the journal (${JOURNAL}): reduce records every verdict it writes`;
  for (const n of [2, 3]) {
    const copy = `runtime/panel/impl-s1/verdict-${n}.json`;
    put(copy, honest);
    ledger('impl streak 1', copy);
    failsWith(new RegExp(`verdict-${n}\\.json is not what reduce gives for the manifest beside it$`), [
      `FAIL: ${A1} — ${underived(copy)}`,
      ...(n === 3 ? [`FAIL: ${copy} — past a numbering gap (no verdict-2.json): reduce numbers the verdicts of a decision from 1 and reads none past a gap`] : []),
      unjournaled(copy),
    ]);
    rmSync(join(dir, `verdict-${n}.json`));
  }
  // the honest verdict copied out of its decision's folder, or cited from another session
  const stray = 'runtime/panel/impl-s2/verdict-1.json';
  const misplaced = (path) => `panel verdict ${path} is not <session>runtime/panel/impl-s1/verdict-{n}.json`;
  put(stray, honest);
  ledger('impl streak 1', stray);
  failsWith(/panel verdict runtime\/panel\/impl-s2\/verdict-1\.json is not <session>runtime\/panel\/impl-s1\/verdict-\{n\}\.json$/, [`FAIL: ${A1} — ${misplaced(stray)}`, unjournaled(stray)]);
  rmSync(join(session, 'runtime/panel/impl-s2'), { recursive: true });
  const foreign = onDisk(agree());
  assert.equal(cli('reduce', foreign.manifestPath).status, 0);
  ledger('impl streak 1', join(foreign.dir, 'verdict-1.json'));
  failsWith(/is not <session>runtime\/panel\/impl-s1\/verdict-\{n\}\.json$/, [`FAIL: ${A1} — ${misplaced(join(foreign.dir, 'verdict-1.json'))}`]);
  // a brief with no stage streak behind it is marked by its PD-n, and that marker names the decision
  const delta = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']), { decision: 'PD-3', trigger: 'material-delta' }));
  assert.equal(cli('reduce', delta.manifestPath).status, 0);
  delta.put('afk-adoptions.md', adoption('runtime/panel/PD-3/verdict-1.json'));
  const deltaRow = (marker) => delta.put('build-state.md', `| PD-3 | adopt O1; adoption: ${marker}; panel: runtime/panel/PD-3/verdict-1.json |\n`);
  deltaRow('PD-3 streak 1');
  assert.deepEqual(checkSession(delta.session), { code: 0, out: ['OK: build-state.md:1 adoption: PD-3 streak 1 — runtime/panel/PD-3/verdict-1.json adopts O1 by unanimous, 4 hashes match', cardOk('runtime/panel/PD-3/verdict-1.json')] });
  // that marker is the decision id at streak 1: another PD-n, a stage streak's marker and another streak name another decision
  for (const [marker, named] of [['PD-4 streak 1', 'PD-4'], ['impl streak 2', 'impl streak 2'], ['impl streak 1', 'impl'], ['PD-3 streak 2', 'PD-3 streak 2']]) {
    deltaRow(marker);
    assert.deepEqual(checkSession(delta.session), { code: 1, out: [`FAIL: build-state.md:1 adoption: ${marker} — panel verdict runtime/panel/PD-3/verdict-1.json decides PD-3, the marker names ${named}`, cardOk('runtime/panel/PD-3/verdict-1.json')] }, marker);
  }
  // a park turned into an adopt by hand
  const parked = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { stop: { ...CITED } } })));
  assert.equal(JSON.parse(cli('reduce', parked.manifestPath).stdout).outcome, 'park');
  const turned = join(parked.dir, 'verdict-1.json');
  writeFileSync(turned, readFileSync(turned, 'utf8').replace('"outcome": "park"', '"outcome": "adopt"'));
  parked.put('build-state.md', `- PD-2: adopt O1; adoption: impl streak 1; panel: ${cite}\n`);
  parked.put('afk-adoptions.md', adoption(cite));
  assert.deepEqual(checkSession(parked.session), { code: 1, out: [`FAIL: build-state.md:1 adoption: impl streak 1 — panel verdict ${cite} is not what reduce gives for the manifest beside it`, ...rewritten] });
});

test('check: a near-miss marker fails, and so does a row that cites an adopt verdict without the marker', () => {
  const { session, put, manifestPath } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  assert.equal(cli('reduce', manifestPath).status, 0);
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  // bold, another case, a stage key with a space, no space after the colon: an adoption row that cannot be checked
  for (const marker of ['**adoption:** impl streak 1', 'Adoption: impl streak 1', 'adoption: T-24 round 2 streak 1', 'adoption:impl streak 1']) {
    put('build-state.md', `- PD-2: adopt O1; ${marker}\n`);
    assert.deepEqual(checkSession(session), { code: 1, out: ['FAIL: build-state.md:1 — an adoption marker outside the form "adoption: <stageKey> streak <k>": the row cannot be checked'] }, marker);
  }
  // the adoption's card. the line names the marker of the verdict's trigger: a failed-triage one is marked by its
  // stage streak
  put('afk-adoptions.md', adoption(cite));
  const unmarked = `the row cites the adopt verdict ${cite} and carries no "adoption: <stageKey> streak <k>" marker`;
  const uncited = `FAIL: ${A1} — no marker row of build-state.md cites ${cite}: the adoption's PD-n row carries "adoption: <stageKey> streak <k>" and "panel: <verdict path>"`;
  put('build-state.md', `| PD-7 | adopt O1; adoption: impl streak 1; panel: ${cite} |\n| PD-8 | park; panel: ${cite} |\n`);
  assert.deepEqual(checkSession(session).out, [
    `OK: build-state.md:1 adoption: impl streak 1 — ${cite} adopts O1 by unanimous, 4 hashes match`,
    `FAIL: build-state.md:2 — ${unmarked}`,
    `OK: ${A1} — ${adopts(cite)}`,
  ]);
  // with no marker: a citation that adopts needs one, one that does not resolve fails, a park adopts nothing. the
  // card's verdict is then cited by no marker row
  put('build-state.md', `| PD-7 | adopt O1; panel: ${cite} |\n`);
  assert.deepEqual(checkSession(session), { code: 1, out: [`FAIL: build-state.md:1 — ${unmarked}`, uncited] });
  // the path is absolute or relative to the session: the repo-relative form does not resolve
  put('build-state.md', '| PD-7 | adopt O1; panel: team-session/x/runtime/panel/PD-7/verdict-1.json |\n');
  assert.deepEqual(checkSession(session), { code: 1, out: ['FAIL: build-state.md:1 — panel verdict not found: team-session/x/runtime/panel/PD-7/verdict-1.json', uncited] });
  put('build-state.md', `| PD-7 | adopt O1; adoption: impl streak 1; panel: team-session/x/${cite} |\n`);
  assert.deepEqual(checkSession(session), { code: 1, out: [
    `FAIL: build-state.md:1 adoption: impl streak 1 — panel verdict not found: team-session/x/${cite}`,
    `FAIL: build-state.md:1 adoption: impl streak 1 — no run-lane card of afk-adoptions.md cites team-session/x/${cite} in its Panel field: the final message is built from cards`,
    uncited,
  ] });
  // a park reduce wrote: its row needs no marker and no card
  const parked = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { stop: { ...CITED } } })));
  assert.equal(JSON.parse(cli('reduce', parked.manifestPath).stdout).outcome, 'park');
  parked.put('build-state.md', `| PD-7 | PARK; panel: ${cite} |\n`);
  assert.deepEqual(checkSession(parked.session), { code: 0, out: ['OK: build-state.md carries no adoption row'] });
});

test('check: an adopt reached through a re-dispatch or a reframe is derived from the same manifest', () => {
  // verdict-1 re-dispatches the fidelity seat, verdict-2 adopts on its second record
  const redo = onDisk(panel({ fidelity: null, risk: vote('risk', ['O1', 'O2']), progress: vote('progress', ['O1', 'O2']) }));
  assert.equal(JSON.parse(cli('reduce', redo.manifestPath).stdout).outcome, 'redispatch');
  writeFileSync(redo.manifestPath, JSON.stringify({ ...redo.manifest, ballots: [...redo.manifest.ballots, { seat: 'fidelity', frame: 1, k: 2, path: 'goal-auditor/panel-impl-s1-2.md' }] }));
  redo.put('goal-auditor/panel-impl-s1-2.md', record({ decision: 'impl-s1', frame: 1, ...vote('fidelity', ['O1', 'O2']) }));
  assert.equal(JSON.parse(cli('reduce', redo.manifestPath).stdout).outcome, 'adopt');
  redo.put('build-state.md', '| PD-2 | adopt O1; adoption: impl streak 1; panel: runtime/panel/impl-s1/verdict-2.json |\n');
  redo.put('afk-adoptions.md', adoption('runtime/panel/impl-s1/verdict-2.json'));
  assert.deepEqual(checkSession(redo.session), { code: 0, out: ['OK: build-state.md:1 adoption: impl streak 1 — runtime/panel/impl-s1/verdict-2.json adopts O1 by unanimous, 4 hashes match', `OK: ${A1} — ${adopts('runtime/panel/impl-s1/verdict-2.json')}`] });
  // the record that was missing turns up after the adopt: the verdict no longer follows from what is on disk
  redo.put('goal-auditor/panel-impl-s1-1.md', record({ decision: 'impl-s1', frame: 1, ...vote('fidelity', ['O2', 'O1']) }));
  const underived = 'panel verdict runtime/panel/impl-s1/verdict-2.json is not what reduce gives for the manifest beside it';
  assert.deepEqual(checkSession(redo.session), { code: 1, out: [`FAIL: build-state.md:1 adoption: impl streak 1 — ${underived}`, `FAIL: ${A1} — ${underived}`] });

  // verdict-1 reframes on frame 1, verdict-2 adopts the added option on frame 2
  const flag = { summary: 'Gate the new export behind the existing flag.', why: 'reversible' };
  const wide = onDisk(panel(three(['O1', 'O2'], ['O2', 'O1'], ['O1', 'O2'], { risk: { prefer_missing: true, missing: [flag] } })));
  assert.equal(JSON.parse(cli('reduce', wide.manifestPath).stdout).outcome, 'reframe');
  const seats = Object.keys(DIRS);
  writeFileSync(wide.manifestPath, JSON.stringify({
    ...wide.manifest,
    frames: [...wide.manifest.frames, { v: 2, path: 'runtime/panel/impl-s1/frame-2.md', options: ['O1', 'O2', 'O3'] }],
    ballots: [...wide.manifest.ballots, ...seats.map((seat) => ({ seat, frame: 2, k: 2, path: `${DIRS[seat]}/panel-impl-s1-2.md` }))],
  }));
  wide.put('runtime/panel/impl-s1/frame-2.md', FRAME.replace('Frame 1', 'Frame 2'));
  for (const seat of seats) wide.put(`${DIRS[seat]}/panel-impl-s1-2.md`, record({ decision: 'impl-s1', frame: 2, ...vote(seat, ['O3', 'O1', 'O2']) }));
  const second = JSON.parse(cli('reduce', wide.manifestPath).stdout);
  assert.deepEqual([second.outcome, second.option, second.ask_reasons], ['adopt', 'O3', ['reframed']]);
  wide.put('build-state.md', '| PD-2 | adopt O3; adoption: impl streak 1; panel: runtime/panel/impl-s1/verdict-2.json |\n');
  wide.put('afk-adoptions.md', adoption('runtime/panel/impl-s1/verdict-2.json'));
  assert.deepEqual(checkSession(wide.session), { code: 0, out: ['OK: build-state.md:1 adoption: impl streak 1 — runtime/panel/impl-s1/verdict-2.json adopts O3 by unanimous, 4 hashes match', `OK: ${A1} — ${adopts('runtime/panel/impl-s1/verdict-2.json', 'O3')}`] });
});

test('check: a run-lane card with no Panel verdict fails: the adoption no panel saw', () => {
  // the form every run adoption took before the panel: a PD-n row with no marker and a card with no Panel field
  const delta = { gate: 'team-kit-run § Autonomy contract material contract delta — afk.md §Gates #19', written: 'build-state.md Orchestrator rulings PD-4; run A2 args' };
  const session = sessionWith([card(1, 'export-route'), card(2, 'idle-publish', delta)]);
  assert.deepEqual(checkSession(session), { code: 1, out: [`FAIL: ${A1} — ${NO_PANEL}`, `FAIL: afk-adoptions.md:17 A-2 idle-publish — ${NO_PANEL}`] });
  // a Panel cell left as the template prints it, or without its "by", names no verdict
  for (const panel of ['{verdict path} — by {by}', 'runtime/panel/impl-s1/verdict-1.json', 'runtime/panel/impl-s1/verdict-1.json - by unanimous', 'runtime/panel/impl-s1/verdict-1.json — by consensus', '']) {
    assert.deepEqual(checkSession(sessionWith([card(1, 'export-route', { panel })])), { code: 1, out: ['FAIL: afk-adoptions.md:14 A-1 export-route — the Panel field is outside the form "<verdict path> — by <by>": the card names no Panel verdict that can be checked'] }, panel);
  }
  // the lane fails closed: only a create or resume gate whose first written clause is not build-state.md is a create card
  const lanes = [
    { gate: 'team-kit-resume R2 continue the run — afk.md §Gates #19', written: 'build-state.md → Orchestrator rulings PD-9', why: IN_LEDGER },
    { gate: 'create Step 7a material delta (plan revision 2) — afk.md §Gates #14', written: '`build-state.md` → Orchestrator rulings PD-9; design.md §3', why: IN_LEDGER },
    // a gate that names no lane says so in its line
    { gate: 'Orchestrator rulings, LETTER re-read', written: 'design.md §3', why: NO_LANE },
    { gate: 'recreate the plan — afk.md §Gates #14', written: 'design.md §3', why: NO_LANE },
  ];
  for (const { why = '', ...lane } of lanes) assert.deepEqual(checkSession(sessionWith([card(1, 'export-route', lane)], { ledger: UNLINKED })), { code: 1, out: [`FAIL: ${A1} — ${NO_PANEL}${why}`] }, lane.gate);
  // an adoption written into the run's ledger is a run adoption whatever its gate says: build-state.md in any
  // clause, in prose, as a link or in another case
  const delta7a = 'create Step 7a material delta (plan revision 2) — afk.md §Gates #14';
  for (const written of ['coder/progress.md §T-4; build-state.md → Orchestrator rulings PD-9', 'the PD-9 row of build-state.md', '[build-state.md](build-state.md) PD-9', './Build-State.md PD-9', 'design.md (Slice cut, Next slices); build-state.md is not written yet']) {
    assert.deepEqual(checkSession(sessionWith([card(1, 'export-route', { gate: delta7a, written })], { ledger: UNLINKED })), { code: 1, out: [`FAIL: ${A1} — ${NO_PANEL}${IN_LEDGER}`] }, written);
  }
  // so is one a row of build-state.md links, whatever the card says of itself
  const selfSaid = [card(1, 'export-route', { gate: delta7a, written: 'design.md §3' })];
  assert.deepEqual(checkSession(sessionWith(selfSaid, { ledger: UNLINKED })), { code: 0, out: ['OK: build-state.md carries no adoption row'] });
  for (const link of ['afk-adoptions.md#a-1-export-route', '$S/afk-adoptions.md#a-1-export-route.', '[A-1](./afk-adoptions.md#a-1-export-route)']) {
    assert.deepEqual(checkSession(sessionWith(selfSaid, { ledger: `| PD-9 | adopt the delta; card: ${link} |\n` })), { code: 1, out: [`FAIL: ${A1} — ${NO_PANEL}${LINKED}`] }, link);
  }
  // a second Gate, Written under it, Panel or Status row would be a second reading of the card
  for (const [field, value] of [['Gate', 'create Step 2c clarify — afk.md §Gates #3'], ['Written under it', 'designer/clarify.md §7'], ['Panel', 'runtime/panel/impl-s1/verdict-1.json — by unanimous'], ['Status', 'PARKED (afk, 2026-12-12)']]) {
    const doubled = card(1, 'export-route', { panel: 'runtime/panel/impl-s1/verdict-1.json — by unanimous' }).replace('\n\nScope:', `\n| ${field} | ${value} |\n\nScope:`);
    const result = checkSession(sessionWith([doubled]));
    assert.equal(result.code, 1, field);
    assert.ok(result.out.includes(`FAIL: afk-adoptions.md:15 A-1 export-route — a second "${field}" row: the card cannot be checked`), result.out.join('\n'));
  }
  // a card with no field table has no gate to read
  const bare = sessionWith(null);
  writeFileSync(join(bare, 'afk-adoptions.md'), '# afk adoptions — panel\n\n## A-1 export-route\n\nScope: adopted on one reading\n');
  assert.deepEqual(checkSession(bare), { code: 1, out: [`FAIL: afk-adoptions.md:3 A-1 export-route — ${NO_PANEL}${NO_LANE}`] });
});

test('check: a create-lane card owes no Panel verdict', () => {
  const session = sessionWith([
    card(1, 'pass-bar', { gate: 'create Step 2c clarify question Q-1 — afk.md §Gates #3', written: 'designer/clarify.md §7, §9' }),
    // no clause of "Written under it" names the run's ledger
    card(2, 'slice-cut', { gate: 'team-kit-create Step 4c planner slice cut — afk.md §Gates #12', written: 'design.md (Slice cut, Next slices); team-plan.md is not written yet' }),
    card(3, 'destination-naming', { gate: 'resume R3 ratification follow-up — afk.md §Gates #5', written: 'map.md Destination and D-4 card ladder' }),
  ]);
  assert.deepEqual(checkSession(session), { code: 0, out: ['OK: build-state.md carries no adoption row'] });
  assert.deepEqual(tallySession(session).cards, { run: 0, legacy: 0, create: 3 });
  // a leading slash, a code span, a capital, bold or italics around the gate's first word is layout
  for (const gate of ['/team-kit-create Step 2c clarify question — afk.md §Gates #3', '`team-kit-create` Step 2c clarify', 'Create Step 2c clarify', '**create** Step 2c clarify', '_resume_ R3 ratify', '*create* Step 2c clarify', '_`team-kit-create`_ Step 2c clarify']) {
    const laid = sessionWith([card(1, 'pass-bar', { gate, written: 'designer/clarify.md §7' })]);
    assert.deepEqual(checkSession(laid), { code: 0, out: ['OK: build-state.md carries no adoption row'] }, gate);
    assert.deepEqual(tallySession(laid).cards, { run: 0, legacy: 0, create: 1 }, gate);
  }
  // a longer word that starts like a lane names none: the card is a run adoption
  for (const gate of ['create_draft Step 2c clarify', '_created_ at Step 2c', 'resumed after R3']) {
    const other = sessionWith([card(1, 'pass-bar', { gate, written: 'designer/clarify.md §7' })]);
    assert.deepEqual(checkSession(other), { code: 1, out: [`FAIL: afk-adoptions.md:5 A-1 pass-bar — ${NO_PANEL}${NO_LANE}`] }, gate);
  }
  // a session with no card store has no cards
  const none = sessionWith(null);
  assert.deepEqual(checkSession(none), { code: 0, out: ['OK: build-state.md carries no adoption row'] });
  assert.deepEqual(tallySession(none).cards, { run: 0, legacy: 0, create: 0 });
});

test('check: a card of the pre-panel list passes as legacy; any other run-lane card owes its verdict, in that session too', () => {
  // spelled here, never imported: the fifteen run adoptions made before the panel existed
  const listed = {
    '20261210-property-bundle-pt3-s2b-uk': ['A-1 t29-strict-watermark', 'A-2 core-connection-resilience'],
    '20261208-casecraft-attorney-playtest': ['A-1 stack-identity-skips-refused-lines', 'A-2 l2-cell-reads-lane-cluster', 'A-3 a6-lane-hba-module-form', 'A-4 a7-informational', 'A-5 door-rrsync-on-patched-rsync', 'A-6 kit-diff-base-spans-both-commits', 'A-7 ac8-event-label-every-user-named'],
    '20261209-dnd35-e2e-playtest-s3': ['A-1 strict-gate-narrow', 'A-2 probe-seat-r1', 'A-3 r5-lineage-reexport', 'A-4 faults-letter', 'A-5 v-o4-pipe-form', 'A-6 v-o8-signature-leaves'],
  };
  assert.deepEqual(PRE_PANEL, listed);
  assert.equal(Object.values(PRE_PANEL).flat().length, 15);
  assert.ok(Object.isFrozen(PRE_PANEL) && Object.values(PRE_PANEL).every((names) => Object.isFrozen(names)));
  for (const [name, names] of Object.entries(listed)) {
    const session = sessionWith(names.map((item, i) => card(i + 1, item.split(' ')[1])), { name });
    assert.deepEqual(checkSession(session), { code: 0, out: ['OK: build-state.md carries no adoption row'] }, name);
    assert.deepEqual(tallySession(session).cards, { run: 0, legacy: names.length, create: 0 }, name);
  }
  // the list names cards, not sessions: a third run adoption there owes its verdict
  const name = '20261210-property-bundle-pt3-s2b-uk';
  const cards = [card(1, 't29-strict-watermark'), card(2, 'core-connection-resilience')];
  const later = sessionWith([...cards, card(3, 'export-route')], { name });
  assert.deepEqual(checkSession(later), { code: 1, out: [`FAIL: afk-adoptions.md:29 A-3 export-route — ${NO_PANEL}`] });
  assert.deepEqual(tallySession(later).cards, { run: 1, legacy: 2, create: 0 });
  // a listed slug under another number, and the listed cards in a session the list does not name
  assert.deepEqual(checkSession(sessionWith([card(1, 'core-connection-resilience')], { name })), { code: 1, out: [`FAIL: afk-adoptions.md:5 A-1 core-connection-resilience — ${NO_PANEL}`] });
  // the list names the cards the store held: a second card under a listed name, or a card out of turn, is not one
  const twice = sessionWith([...cards, card(1, 't29-strict-watermark')], { name });
  assert.deepEqual(checkSession(twice), { code: 1, out: ['FAIL: afk-adoptions.md:29 A-1 t29-strict-watermark — a second card of this name (the first is afk-adoptions.md:5): one card per adoption'] });
  assert.deepEqual(checkSession(sessionWith([card(2, 'core-connection-resilience')], { name })), { code: 1, out: ['FAIL: afk-adoptions.md:5 A-2 core-connection-resilience — card 1 of the store: the ids run A-1, A-2, … in order'] });
  const other = sessionWith(cards, { name: `${name}-2` });
  assert.deepEqual(checkSession(other), { code: 1, out: [`FAIL: afk-adoptions.md:5 A-1 t29-strict-watermark — ${NO_PANEL}`, `FAIL: afk-adoptions.md:17 A-2 core-connection-resilience — ${NO_PANEL}`] });
  assert.deepEqual(tallySession(other).cards, { run: 2, legacy: 0, create: 0 });
});

test('check: the card and the marker row of one adoption cite the same verdict, each way', () => {
  const { session, put, manifestPath } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  assert.equal(cli('reduce', manifestPath).status, 0);
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  const row = `| PD-3 | adopt O1; adoption: impl streak 1; panel: ${cite} |\n`;
  const uncarded = `FAIL: build-state.md:1 adoption: impl streak 1 — no run-lane card of afk-adoptions.md cites ${cite} in its Panel field: the final message is built from cards`;
  // a marker row and no card: nothing the final message is built from names the adoption
  put('build-state.md', row);
  assert.deepEqual(checkSession(session), { code: 1, out: [uncarded] });
  // a create-lane card that names the verdict is no run adoption's card, and a run-lane card with no Panel names none
  put('afk-adoptions.md', store(card(1, 'export-route', { gate: 'create Step 7a material delta — afk.md §Gates #14', written: 'design.md §3', panel: `${cite} — by unanimous` })));
  assert.deepEqual(checkSession(session), { code: 1, out: [uncarded] });
  put('afk-adoptions.md', store(card(1, 'export-route')));
  assert.deepEqual(checkSession(session), { code: 1, out: [uncarded, `FAIL: ${A1} — ${NO_PANEL}`] });
  // a card and no marker row: the ledger does not carry the adoption
  put('afk-adoptions.md', adoption(cite));
  put('build-state.md', LEDGER);
  assert.deepEqual(checkSession(session), { code: 1, out: [`FAIL: ${A1} — no marker row of build-state.md cites ${cite}: the adoption's PD-n row carries "adoption: <stageKey> streak <k>" and "panel: <verdict path>"`] });
  // both there, compared by the file they resolve to: the card writes it absolute in a code span, the row from $S
  put('afk-adoptions.md', adoption(`\`${join(session, cite)}\``));
  put('build-state.md', `| PD-3 | adopt O1; adoption: impl streak 1; panel: $S/${cite} |\n`);
  assert.deepEqual(checkSession(session), { code: 0, out: [`OK: build-state.md:1 adoption: impl streak 1 — ${adopts(`$S/${cite}`)}`, `OK: ${A1} — ${adopts(join(session, cite))}`] });
});

test('check: one verdict backs one adoption: two cards that name it both fail', () => {
  const { session, put, manifestPath } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  assert.equal(cli('reduce', manifestPath).status, 0);
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  put('build-state.md', `| PD-3 | adopt O1; adoption: impl streak 1; panel: ${cite} |\n| PD-4 | adopt the flag too; card: afk-adoptions.md#a-2-export-flag |\n`);
  put('afk-adoptions.md', store(card(1, 'export-route', { panel: `${cite} — by unanimous` }), card(2, 'export-flag', { panel: `\`$S/${cite}\` — by unanimous` })));
  assert.deepEqual(checkSession(session), { code: 1, out: [
    `OK: build-state.md:1 adoption: impl streak 1 — ${adopts(cite)}`,
    `FAIL: ${A1} — ${cite} is also the Panel verdict of A-2 export-flag: one verdict backs one adoption`,
    `FAIL: afk-adoptions.md:18 A-2 export-flag — $S/${cite} is also the Panel verdict of A-1 export-route: one verdict backs one adoption`,
  ] });
});

test('check: the card store is read by its headings: a near-miss card heading fails, another h2 is named, a fenced block and an h3 are no card', () => {
  const body = '\n\n| Field | Value |\n|---|---|\n| Gate | team-kit-run Orchestrator rulings — afk.md §Gates #19 |\n| Written under it | build-state.md → Orchestrator rulings PD-3 |\n';
  const storeOf = (text) => {
    const session = sessionWith(null);
    writeFileSync(join(session, 'afk-adoptions.md'), `# afk adoptions — panel\n\n${text}`);
    return session;
  };
  // a run adoption under a heading the reader cannot take as a card would go unchecked
  // so would one that markdown still renders as an h1 or h2: a leading space, a tab, an h1, no hyphen, an en dash
  for (const heading of ['## A-1 Export_Route', '## A-1', '## A-01 export-route', '## **A-1** export-route', '## `A-1` export-route', '## a-1 export-route', '## A-1 export-route (amended)', ' ## A-1 export-route', '   ##  A-1 export-route', '##\tA-1 export-route', '# A-1 export-route', '## A1 export-route', '## A–1 export-route']) {
    assert.deepEqual(checkSession(storeOf(`${heading}${body}`)), { code: 1, out: ['FAIL: afk-adoptions.md:3 — a card heading outside the form "## A-{k} {slug}": the store cannot be checked'] }, heading);
  }
  // any other h2 is named and not checked; it ends the card above it
  const noted = storeOf(`${card(1, 'pass-bar', { gate: 'create Step 2c clarify — afk.md §Gates #3', written: 'designer/clarify.md §7' })}\n## Ratification log\n\n| Field | Value |\n|---|---|\n| Panel | none |\n`);
  assert.deepEqual(checkSession(noted), { code: 0, out: ['WARN: afk-adoptions.md:15 is an h2 that is no card heading "## A-{k} {slug}" — not checked', 'OK: build-state.md carries no adoption row'] });
  // the template in a fenced block is no card, and an h3 stays inside its card: a follow-up or amendment block, with a table that is not the field table
  const fenced = storeOf(`${FENCE}markdown\n## A-{k} {slug}\n\n## A-9 sample${body}### A-7 deep${body}A-6 setext\n---\n${FENCE}\n\n~~~\n## A-8 other${body}~~~\n\n${card(1, 'pass-bar', { gate: 'create Step 2c clarify — afk.md §Gates #3', written: 'designer/clarify.md §7' })}\n### A-1 follow-up (2026-12-12)\n\nThe lead looked again: the bar stands.\n\n| Seat | Choice |\n|---|---|\n| fidelity | O1 |\n`);
  assert.deepEqual(checkSession(fenced), { code: 0, out: ['OK: build-state.md carries no adoption row'] });
  assert.deepEqual(tallySession(fenced).cards, { run: 0, legacy: 0, create: 1 });
  // the same h3 text as an h2 is a card that cannot be read
  assert.equal(checkSession(storeOf(`${card(1, 'pass-bar')}\n## A-1 follow-up (2026-12-12)${body}`)).code, 1);
  // a line that opens and closes a code span is no fence, and a fence closes on its own character: the card below is read
  const created = card(1, 'pass-bar', { gate: 'create Step 2c clarify — afk.md §Gates #3', written: 'designer/clarify.md §7' });
  for (const [text, at] of [[`${FENCE}pnpm -F @scope/api test${FENCE} exited 1\n`, 16], [`${FENCE}\n~~~\nlog\n${FENCE}\n`, 19], [`~~~text\n${FENCE}\n~~~\n`, 18]]) {
    assert.deepEqual(checkSession(storeOf(`${created}${text}\n${card(2, 'export-route')}`)), { code: 1, out: [`FAIL: afk-adoptions.md:${at} A-2 export-route — ${NO_PANEL}`] }, text);
  }
  // a card markdown renders under an h3 or deeper heading over its field table, or under a setext heading, cannot be read either
  for (const heading of ['### A-2 export-route', '#### **A-2** export-route', 'A-2 export-route\n----------------', 'A-2 export-route\n===', '**A-2 export-route**\n---']) {
    assert.deepEqual(checkSession(storeOf(`${created}${heading}${body}`)), { code: 1, out: ['FAIL: afk-adoptions.md:14 — a card heading outside the form "## A-{k} {slug}": the store cannot be checked'] }, heading);
  }
  // a fence left open hides every card below it: the store cannot be checked
  for (const fence of [`${FENCE}json`, '~~~']) {
    assert.deepEqual(checkSession(storeOf(`${created}${fence}\n{ "log": 1 }\n\n${card(2, 'export-route')}`)), { code: 1, out: ['FAIL: afk-adoptions.md:14 — a code fence left open: the store cannot be checked'] }, fence);
  }
  // a row of build-state.md links a card the store does not hold: the line says what to do. the card may be there in a form the reader does not take: an h3 or a setext heading fails by itself too; a quote, a list item and a heading behind a byte order mark are not read
  const dangling = "FAIL: build-state.md:5 — afk-adoptions.md#a-1-export-route names no card of afk-adoptions.md: write the card, or link another effort's card by its path (team-session/<effort>/…)";
  const noForm = 'FAIL: afk-adoptions.md:3 — a card heading outside the form "## A-{k} {slug}": the store cannot be checked';
  for (const [heading, read] of [['### A-1 export-route', true], ['A-1 export-route\n----------------', true], ['> ## A-1 export-route', false], ['- ## A-1 export-route', false], ['\ufeff## A-1 export-route', false]]) {
    const hidden = storeOf(`${heading}${body}`);
    writeFileSync(join(hidden, 'build-state.md'), `${LEDGER}\n- 2026-12-12 adopted, see afk-adoptions.md#a-1-export-route.\n`);
    assert.deepEqual(checkSession(hidden), { code: 1, out: read ? [dangling, noForm] : [dangling] }, heading);
  }
  // a link into another folder's store is not a link to this one
  const elsewhere = storeOf('');
  writeFileSync(join(elsewhere, 'build-state.md'), '- as in ../20261209-other/afk-adoptions.md#a-1-export-route and team-session/x/afk-adoptions.md#a-2-other\n');
  assert.deepEqual(checkSession(elsewhere), { code: 0, out: ['OK: build-state.md carries no adoption row'] });
});

test('the CLI reduce appends one journal line per verdict it writes: ts, decision, n, outcome and the sha256 of the file', () => {
  const { session, dir, put, manifest, manifestPath } = onDisk(panel({ fidelity: null, risk: vote('risk', ['O1', 'O2']), progress: vote('progress', ['O1', 'O2']) }));
  const journal = () => readFileSync(join(session, JOURNAL), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(existsSync(join(session, JOURNAL)), false);
  assert.equal(JSON.parse(cli('reduce', manifestPath).stdout).outcome, 'redispatch');
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, ballots: [...manifest.ballots, { seat: 'fidelity', frame: 1, k: 2, path: 'goal-auditor/panel-impl-s1-2.md' }] }));
  put('goal-auditor/panel-impl-s1-2.md', record({ decision: 'impl-s1', frame: 1, ...vote('fidelity', ['O1', 'O2']) }));
  assert.equal(JSON.parse(cli('reduce', manifestPath).stdout).outcome, 'adopt');
  // a second decision of the session shares its one journal
  const second = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { stop: { ...CITED } } }), { decision: 'qual-s1' }), session);
  assert.equal(JSON.parse(cli('reduce', second.manifestPath).stdout).outcome, 'park');
  const lines = journal();
  assert.deepEqual(lines.map((line) => Object.keys(line)), Array(3).fill(['ts', 'decision', 'n', 'outcome', 'sha256']));
  assert.deepEqual(lines.map(({ ts, ...rest }) => rest), [
    { decision: 'impl-s1', n: 1, outcome: 'redispatch', sha256: sha(join(dir, 'verdict-1.json')) },
    { decision: 'impl-s1', n: 2, outcome: 'adopt', sha256: sha(join(dir, 'verdict-2.json')) },
    { decision: 'qual-s1', n: 1, outcome: 'park', sha256: sha(join(second.dir, 'verdict-1.json')) },
  ]);
  for (const { ts } of lines) assert.equal(new Date(ts).toISOString(), ts);
  // a refused reduce writes no verdict and no line
  assert.equal(cli('reduce', manifestPath).status, 1);
  assert.equal(journal().length, 3);
  // reduce itself writes nothing: the journal is the command's
  const pure = panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']));
  assert.equal(reduce({ ...pure.manifest, session }, pure.records).verdict.outcome, 'adopt');
  assert.equal(journal().length, 3);
});

test('check: every verdict file on disk is the one the journal recorded, once', () => {
  const { session, dir, put, manifestPath } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  assert.equal(cli('reduce', manifestPath).status, 0);
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  put('build-state.md', `| PD-3 | adopt O1; adoption: impl streak 1; panel: ${cite} |\n`);
  put('afk-adoptions.md', adoption(cite));
  const ok = [`OK: build-state.md:1 adoption: impl streak 1 — ${adopts(cite)}`, `OK: ${A1} — ${adopts(cite)}`];
  assert.deepEqual(checkSession(session), { code: 0, out: ok });
  const verdict = join(dir, 'verdict-1.json');
  const honest = readFileSync(verdict, 'utf8');
  const line = readFileSync(join(session, JOURNAL), 'utf8');
  const unjournaled = (path) => `FAIL: ${path} — not in the journal (${JOURNAL}): reduce records every verdict it writes`;
  const journal = (text) => writeFileSync(join(session, JOURNAL), text);

  // changed since: the same json with one more newline still parses, hashes and reduces the same
  writeFileSync(verdict, `${honest}\n`);
  assert.deepEqual(checkSession(session), { code: 1, out: [...ok, `FAIL: ${cite} — changed since the journal recorded it (${JOURNAL}:1)`] });
  writeFileSync(verdict, honest);

  // not in the journal: no journal, an empty one, or the line of another decision or number
  rmSync(join(session, JOURNAL));
  assert.deepEqual(checkSession(session), { code: 1, out: [...ok, unjournaled(cite)] });
  journal('\n');
  assert.deepEqual(checkSession(session), { code: 1, out: [...ok, unjournaled(cite)] });
  journal(line.replace('"n":1', '"n":2'));
  assert.deepEqual(checkSession(session), { code: 1, out: [...ok, unjournaled(cite), `FAIL: ${JOURNAL}:1 — runtime/panel/impl-s1/verdict-2.json is gone: the journal recorded it`] });

  // a line that is no json, and one that is no journal entry
  journal(`${line}{ torn\n\n{"decision":"impl-s1","n":1}\n[]\n`);
  const unreadable = (at) => `FAIL: ${JOURNAL}:${at} — not a json line of the form { ts, decision, n, outcome, sha256 }: only decision-panel.mjs writes the journal`;
  assert.deepEqual(checkSession(session), { code: 1, out: [...ok, unreadable(2), unreadable(4), unreadable(5)] });

  // written twice, whatever the second line says
  journal(`${line}${line}`);
  assert.deepEqual(checkSession(session), { code: 1, out: [...ok, `FAIL: ${cite} — written twice (${JOURNAL}:1, :2): a verdict is written once`] });
  journal(`${line}\n${line}${line}`);
  assert.deepEqual(checkSession(session), { code: 1, out: [...ok, `FAIL: ${cite} — written 3 times (${JOURNAL}:1, :3, :4): a verdict is written once`] });
  journal(line);
  assert.deepEqual(checkSession(session), { code: 0, out: ok });

  // a verdict past a numbering gap: reduce reads by number and would never see it
  put('runtime/panel/impl-s1/verdict-3.json', honest);
  put('runtime/panel/qual-s1/verdict-2.json', honest);
  const gap = (path, n) => `FAIL: ${path} — past a numbering gap (no verdict-${n}.json): reduce numbers the verdicts of a decision from 1 and reads none past a gap`;
  assert.deepEqual(checkSession(session), { code: 1, out: [
    ...ok,
    gap('runtime/panel/impl-s1/verdict-3.json', 2),
    unjournaled('runtime/panel/impl-s1/verdict-3.json'),
    gap('runtime/panel/qual-s1/verdict-2.json', 1),
    unjournaled('runtime/panel/qual-s1/verdict-2.json'),
  ] });
  rmSync(join(dir, 'verdict-3.json'));
  rmSync(join(session, 'runtime/panel/qual-s1'), { recursive: true });

  // a journal line whose file is gone: the verdict it recorded was deleted
  rmSync(verdict);
  assert.deepEqual(checkSession(session), { code: 1, out: [
    `FAIL: build-state.md:1 adoption: impl streak 1 — panel verdict not found: ${cite}`,
    `FAIL: ${A1} — panel verdict not found: ${cite}`,
    `FAIL: ${JOURNAL}:1 — ${cite} is gone: the journal recorded it`,
  ] });
  // a file in the panel folder that is no decision folder is not scanned
  writeFileSync(verdict, honest);
  put('runtime/panel/verdict-1.json', honest);
  put('runtime/panel/impl-s1/verdict-1.json.bak', honest);
  put('runtime/panel/impl-s1/verdict-01.json', honest);
  assert.deepEqual(checkSession(session), { code: 0, out: ok });
});

test('check: a verdict deleted and reduced again is written twice: a park does not become an adopt', () => {
  const { session, dir, put, manifestPath } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { stop: { ...CITED } } })));
  assert.equal(JSON.parse(cli('reduce', manifestPath).stdout).outcome, 'park');
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  // the park is deleted, the veto leaves the risk record and the manifest is reduced again
  rmSync(join(dir, 'verdict-1.json'));
  put('plan-reviewer/panel-impl-s1-1.md', record({ decision: 'impl-s1', frame: 1, ...vote('risk', ['O1', 'O2']) }));
  const again = cli('reduce', manifestPath);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).outcome, 'adopt');
  put('build-state.md', `| PD-3 | adopt O1; adoption: impl streak 1; panel: ${cite} |\n`);
  put('afk-adoptions.md', adoption(cite));
  // every check of the verdict passes: it adopts, its hashes match and it is what reduce gives for the files on disk
  const twice = `FAIL: ${cite} — written twice (${JOURNAL}:1, :2): a verdict is written once`;
  assert.deepEqual(checkSession(session), { code: 1, out: [`OK: build-state.md:1 adoption: impl streak 1 — ${adopts(cite)}`, `OK: ${A1} — ${adopts(cite)}`, twice] });
  assert.deepEqual(readFileSync(join(session, JOURNAL), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).outcome), ['park', 'adopt']);
  const checked = cli('check', session);
  assert.equal(checked.status, 1);
  assert.ok(checked.stdout.includes(`${twice}\n`));
  // the same verdict written again is written twice too
  const same = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  assert.equal(cli('reduce', same.manifestPath).status, 0);
  rmSync(join(same.dir, 'verdict-1.json'));
  assert.equal(cli('reduce', same.manifestPath).status, 0);
  same.put('build-state.md', '| PD-1 | a triage ruling; triage: impl streak 1 |\n');
  assert.deepEqual(checkSession(same.session), { code: 1, out: [twice] });
});

// one session, six decision folders: an adopt the ledger cites, a park, a seat still out after its re-dispatch
// verdict, an adopt after a reframe that nothing cites, a manifest with no verdict yet and a verdict that is no json
const busy = () => {
  const cited = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  const { session, put } = cited;
  const reduced = (fixture) => {
    const made = onDisk(fixture, session);
    return { ...made, verdict: JSON.parse(cli('reduce', made.manifestPath).stdout) };
  };
  assert.equal(cli('reduce', cited.manifestPath).status, 0);
  assert.equal(reduced(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { stop: { ...CITED } } }), { decision: 'qual-s1' })).verdict.outcome, 'park');
  assert.equal(reduced(panel({ fidelity: null, risk: vote('risk', ['O1', 'O2']), progress: vote('progress', ['O1', 'O2']) }, { decision: 'fix-s1' })).verdict.outcome, 'redispatch');
  const flag = { summary: 'Gate the new export behind the existing flag.', why: 'reversible' };
  const wide = reduced(panel(three(['O1', 'O2'], ['O2', 'O1'], ['O1', 'O2'], { risk: { prefer_missing: true, missing: [flag] } }), { decision: 'PD-5', trigger: 'material-delta' }));
  assert.equal(wide.verdict.outcome, 'reframe');
  const seats = Object.keys(DIRS);
  writeFileSync(wide.manifestPath, JSON.stringify({
    ...wide.manifest,
    frames: [...wide.manifest.frames, { v: 2, path: 'runtime/panel/PD-5/frame-2.md', options: ['O1', 'O2', 'O3'] }],
    ballots: [...wide.manifest.ballots, ...seats.map((seat) => ({ seat, frame: 2, k: 2, path: `${DIRS[seat]}/panel-PD-5-2.md` }))],
  }));
  put('runtime/panel/PD-5/frame-2.md', FRAME.replace('Frame 1', 'Frame 2'));
  for (const seat of seats) put(`${DIRS[seat]}/panel-PD-5-2.md`, record({ decision: 'PD-5', frame: 2, ...vote(seat, ['O3', 'O1', 'O2']) }));
  const second = JSON.parse(cli('reduce', wide.manifestPath).stdout);
  assert.deepEqual([second.outcome, second.ask_at_r3], ['adopt', true]);
  onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']), { decision: 'gate-deploy', trigger: 'declared-gate' }), session);
  put('runtime/panel/torn-s1/verdict-1.json', '{ torn');
  put('runtime/panel/notes.md', 'a file beside the decision folders\n');
  put('build-state.md', '| PD-3 | adopt O1; adoption: impl streak 1; panel: runtime/panel/impl-s1/verdict-1.json |\n| PD-4 | PARK; panel: runtime/panel/qual-s1/verdict-1.json |\n');
  put('afk-adoptions.md', store(card(1, 'export-route', { panel: 'runtime/panel/impl-s1/verdict-1.json — by unanimous' }), card(2, 'pass-bar', { gate: 'create Step 2c clarify — afk.md §Gates #3', written: 'designer/clarify.md §7' })));
  return session;
};
const BUSY = {
  decisions: 6,
  adopt: 2,
  park: 1,
  open: 3,
  redispatch: 1,
  reframe: 1,
  ask_at_r3: 1,
  uncited_adopt: 1,
  voided: 0,
  cards: { run: 1, legacy: 0, create: 1 },
  parks: ['qual-s1'],
  opens: ['fix-s1', 'gate-deploy', 'torn-s1'],
  voids: [],
};
const BUSY_LINE = 'TALLY: decisions=6 adopt=2 park=1 open=3 redispatch=1 reframe=1 ask_at_r3=1 uncited_adopt=1 voided=0 cards=run:1,legacy:0,create:1 parks=qual-s1 opens=fix-s1,gate-deploy,torn-s1 voids=none';
const EMPTY_LINE = 'TALLY: decisions=0 adopt=0 park=0 open=0 redispatch=0 reframe=0 ask_at_r3=0 uncited_adopt=0 voided=0 cards=run:0,legacy:0,create:0 parks=none opens=none voids=none';

test('tallySession counts what the panel did in a session and reads on past a bad file', () => {
  const session = busy();
  const counted = tallySession(session);
  assert.deepEqual(counted, BUSY);
  assert.deepEqual(Object.keys(counted), ['decisions', 'adopt', 'park', 'open', 'redispatch', 'reframe', 'ask_at_r3', 'uncited_adopt', 'voided', 'cards', 'parks', 'opens', 'voids']);
  assert.equal(tallyLine(counted), BUSY_LINE);
  // an adopt no row cites and a park are counted, never failed: the one FAIL is the verdict reduce did not write
  assert.deepEqual(checkSession(session).out.filter((line) => line.startsWith('FAIL: ')), [`FAIL: runtime/panel/torn-s1/verdict-1.json — not in the journal (${JOURNAL}): reduce records every verdict it writes`]);
  rmSync(join(session, 'runtime/panel/torn-s1'), { recursive: true });
  assert.equal(checkSession(session).code, 0);
  assert.deepEqual(tallySession(session), { ...BUSY, decisions: 5, open: 2, opens: ['fix-s1', 'gate-deploy'] });
  // nothing to read is a tally of zeros: no session, no panel, a ledger or a store that is a folder
  const empty = { decisions: 0, adopt: 0, park: 0, open: 0, redispatch: 0, reframe: 0, ask_at_r3: 0, uncited_adopt: 0, voided: 0, cards: { run: 0, legacy: 0, create: 0 }, parks: [], opens: [], voids: [] };
  const hollow = sessionWith(null, { ledger: null });
  mkdirSync(join(hollow, 'build-state.md'));
  mkdirSync(join(hollow, 'afk-adoptions.md'));
  writeFileSync(join(hollow, 'runtime'), 'a file where the folder would be\n');
  for (const dir of [hollow, sessionWith(null), join(hollow, 'no-such-dir'), 'relative/dir', '', undefined, null, 7]) assert.deepEqual(tallySession(dir), empty, String(dir));
  assert.equal(tallyLine(empty), EMPTY_LINE);
});

test('the CLI check prints the tally as its last stdout line; checkSession does not return it', () => {
  const session = busy();
  const failed = cli('check', session);
  assert.equal(failed.status, 1);
  assert.deepEqual(failed.stdout.split('\n').slice(0, -2), checkSession(session).out);
  assert.deepEqual(failed.stdout.split('\n').slice(-2), [BUSY_LINE, '']);
  assert.ok(!checkSession(session).out.some((line) => line.startsWith('TALLY')));
  // a clean check, through the run-lane symlink too
  const clean = sessionWith(null);
  for (const entry of [script, runLink]) {
    const passed = spawnSync(process.execPath, [entry, 'check', clean], { encoding: 'utf8' });
    assert.deepEqual([passed.status, passed.stdout, passed.stderr], [0, `OK: build-state.md carries no adoption row\n${EMPTY_LINE}\n`, '']);
  }
  // a run-lane card with no Panel: the FAIL line, then the tally
  const unpanelled = cli('check', sessionWith([card(1, 'export-route')]));
  assert.deepEqual([unpanelled.status, unpanelled.stdout], [1, `FAIL: ${A1} — ${NO_PANEL}\n${EMPTY_LINE.replace('run:0', 'run:1')}\n`]);
  // a session without build-state.md is still tallied; a usage error reads no session and prints none
  const ledgerless = cli('check', sessionWith([card(1, 'export-route')], { ledger: null }));
  assert.deepEqual([ledgerless.status, ledgerless.stdout], [1, `FAIL: build-state.md not found — the adoption rows live in its Orchestrator rulings\n${EMPTY_LINE.replace('run:0', 'run:1')}\n`]);
  assert.deepEqual([cli('check', 'relative/dir').status, cli('check', 'relative/dir').stdout], [2, '']);
});

test('check: a row that cites an adopt verdict without the marker is told the marker of that verdict\'s trigger', () => {
  const agree = three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']);
  const briefs = [
    ['impl-s1', 'failed-triage', agree, 'adoption: <stageKey> streak <k>'],
    ['gate-deploy', 'declared-gate', agree, 'adoption: gate-{slug} streak 1'],
    ['PD-3', 'material-delta', agree, 'adoption: PD-{n} streak 1'],
    ['PD-4', 'letter-reread', { fidelity: vote('fidelity', ['O1'], MET) }, 'adoption: PD-{n} streak 1'],
  ];
  const sessions = {};
  for (const [decision, trigger, seats, form] of briefs) {
    const made = onDisk(panel(seats, { decision, trigger, frames: [trigger === 'letter-reread' ? ['O1'] : ['O1', 'O2']] }));
    assert.equal(JSON.parse(cli('reduce', made.manifestPath).stdout).outcome, 'adopt', trigger);
    const cite = `runtime/panel/${decision}/verdict-1.json`;
    made.put('build-state.md', `| PD-9 | adopt O1; panel: ${cite} |\n`);
    assert.deepEqual(checkSession(made.session), { code: 1, out: [`FAIL: build-state.md:1 — the row cites the adopt verdict ${cite} and carries no "${form}" marker`] }, trigger);
    sessions[trigger] = made;
  }
  // the marker the line names passes for a gate; the PD-{n} form names another decision than the gate's
  const gate = sessions['declared-gate'];
  const cite = 'runtime/panel/gate-deploy/verdict-1.json';
  gate.put('afk-adoptions.md', adoption(cite));
  gate.put('build-state.md', `| PD-9 | adopt O1; adoption: gate-deploy streak 1; panel: ${cite} |\n`);
  assert.deepEqual(checkSession(gate.session), { code: 0, out: [`OK: build-state.md:1 adoption: gate-deploy streak 1 — ${adopts(cite)}`, `OK: ${A1} — ${adopts(cite)}`] });
  gate.put('build-state.md', `| PD-9 | adopt O1; adoption: PD-9 streak 1; panel: ${cite} |\n`);
  assert.deepEqual(checkSession(gate.session), { code: 1, out: [`FAIL: build-state.md:1 adoption: PD-9 streak 1 — panel verdict ${cite} decides gate-deploy, the marker names PD-9`, `OK: ${A1} — ${adopts(cite)}`] });
  // a card whose verdict no marker row cites is told the same form
  gate.put('build-state.md', LEDGER);
  assert.deepEqual(checkSession(gate.session), { code: 1, out: [`FAIL: ${A1} — no marker row of build-state.md cites ${cite}: the adoption's PD-n row carries "adoption: gate-{slug} streak 1" and "panel: <verdict path>"`] });
});

test('check: a marker written again refers to the sound row of that marker: a timeline line, a stage-table row, a park row that quotes it', () => {
  const conditions = ['The export keeps the v1 column order.'];
  const { session, put, manifestPath } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { fidelity: { on: { O1: { conditions } } } })));
  assert.equal(cli('reduce', manifestPath).status, 0);
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  put('afk-adoptions.md', adoption(cite));
  const quoted = `; conditions: "${conditions[0]}"`;
  const pd = (rest = quoted) => `| PD-3 | adopt O1; triage: impl streak 1; adoption: impl streak 1; panel: ${cite}${rest} |`;
  const rowOk = (at) => `OK: build-state.md:${at} adoption: impl streak 1 — ${adopts(cite)}`;
  const cardOk = `OK: ${A1} — ${adopts(cite)}`;
  const unquoted = (at) => `FAIL: build-state.md:${at} adoption: impl streak 1 — the row does not quote the verdict's condition verbatim: "${conditions[0]}" (${cite})`;
  const timeline = `- 2026-12-13 segment B: coder BLOCKED → triage failed → the brief adopted O1 (adoption: impl streak 1, panel: ${cite})`;
  const again = [
    timeline,
    `| 1 code | T-1 → T-2; BLOCKED → adoption brief \`${cite}\` (adoption: impl streak 1) |`,
    '| PD-5 | PARK impl: the same stop after the relaunch; the stage has an open `adoption: impl streak 1` row (Bound) |',
  ];
  for (const line of again) {
    put('build-state.md', `${pd()}\n\n${line}\n`);
    assert.deepEqual(checkSession(session), { code: 0, out: [rowOk(1), cardOk] }, line);
  }
  put('build-state.md', `${again[2]}\n${again[1]}\n\n${timeline}\n\n${pd()}\n`);
  assert.deepEqual(checkSession(session), { code: 0, out: [rowOk(6), cardOk] });
  // any row of the marker may be the sound one: here the timeline line quotes the conditions and the PD row does not
  put('build-state.md', `${pd('')}\n\n${timeline}${quoted}\n`);
  assert.deepEqual(checkSession(session), { code: 0, out: [rowOk(3), cardOk] });
  // no sound row: each row that cites the verdict fails on its own, a row that cites nothing leaves the say to them
  put('build-state.md', `${pd('')}\n\n${timeline}\n${again[2]}\n`);
  assert.deepEqual(checkSession(session), { code: 1, out: [unquoted(1), unquoted(3), cardOk] });
  // no row of the marker cites a verdict: the first one answers, once
  put('build-state.md', `| PD-3 | adopt O1; adoption: impl streak 1 |\n${again[2]}\n`);
  assert.deepEqual(checkSession(session), { code: 1, out: [
    'FAIL: build-state.md:1 adoption: impl streak 1 — the row names no "panel: <verdict path>" — an adoption rests on a panel verdict: cite it, or park the item',
    `FAIL: ${A1} — no marker row of build-state.md cites ${cite}: the adoption's PD-n row carries "adoption: <stageKey> streak <k>" and "panel: <verdict path>"`,
  ] });
  // a row that carries the marker again and cites another verdict is no reference: it is checked as an adoption row
  const other = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']), { decision: 'fix-s1' }), session);
  assert.equal(cli('reduce', other.manifestPath).status, 0);
  put('build-state.md', `${pd()}\n\n- then the fix stage (adoption: impl streak 1, panel: runtime/panel/fix-s1/verdict-1.json)\n`);
  assert.deepEqual(checkSession(session), { code: 1, out: [
    rowOk(1),
    'FAIL: build-state.md:3 adoption: impl streak 1 — panel verdict runtime/panel/fix-s1/verdict-1.json decides fix-s1, the marker names impl-s1',
    'FAIL: build-state.md:3 adoption: impl streak 1 — no run-lane card of afk-adoptions.md cites runtime/panel/fix-s1/verdict-1.json in its Panel field: the final message is built from cards',
    cardOk,
  ] });
});

test('check: the marker of a parked stage streak cites only that streak\'s own verdict', () => {
  const agree = three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']);
  const parked = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { stop: { ...CITED } } })));
  assert.equal(JSON.parse(cli('reduce', parked.manifestPath).stdout).outcome, 'park');
  const { session, put } = parked;
  // the parked question asked again as a material delta, and a gate: both adopt
  for (const [decision, trigger] of [['PD-7', 'material-delta'], ['gate-deploy', 'declared-gate']]) {
    assert.equal(JSON.parse(cli('reduce', onDisk(panel(agree, { decision, trigger }), session).manifestPath).stdout).outcome, 'adopt');
  }
  const cite = 'runtime/panel/PD-7/verdict-1.json';
  const gate = 'runtime/panel/gate-deploy/verdict-1.json';
  const row = (marker, path = cite) => put('build-state.md', `| PD-7 | adopt O1; triage: impl streak 1; adoption: ${marker}; panel: ${path} |\n`);
  put('afk-adoptions.md', adoption(cite));
  row('impl streak 1');
  assert.deepEqual(checkSession(session), { code: 1, out: [`FAIL: build-state.md:1 adoption: impl streak 1 — panel verdict ${cite} decides PD-7, the marker names impl`, `OK: ${A1} — ${adopts(cite)}`] });
  row('PD-7 streak 7');
  assert.deepEqual(checkSession(session), { code: 1, out: [`FAIL: build-state.md:1 adoption: PD-7 streak 7 — panel verdict ${cite} decides PD-7, the marker names PD-7 streak 7`, `OK: ${A1} — ${adopts(cite)}`] });
  put('afk-adoptions.md', adoption(gate));
  row('impl streak 2', gate);
  assert.deepEqual(checkSession(session), { code: 1, out: [`FAIL: build-state.md:1 adoption: impl streak 2 — panel verdict ${gate} decides gate-deploy, the marker names impl streak 2`, `OK: ${A1} — ${adopts(gate)}`] });
  // under its own marker the delta's verdict stands, and the park is still counted a park
  put('afk-adoptions.md', adoption(cite));
  row('PD-7 streak 1');
  assert.deepEqual(checkSession(session), { code: 0, out: [`OK: build-state.md:1 adoption: PD-7 streak 1 — ${adopts(cite)}`, `OK: ${A1} — ${adopts(cite)}`] });
  assert.deepEqual(tallySession(session).parks, ['impl-s1']);
});

test('check: a decision copied in from another session fails: the manifest beside the verdict is that session\'s', () => {
  const home = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']), { decision: 'PD-4', trigger: 'material-delta' }));
  assert.equal(cli('reduce', home.manifestPath).status, 0);
  const cite = 'runtime/panel/PD-4/verdict-1.json';
  const record = (session) => {
    writeFileSync(join(session, 'build-state.md'), `| PD-4 | adopt O1; adoption: PD-4 streak 1; panel: ${cite} |\n`);
    writeFileSync(join(session, 'afk-adoptions.md'), adoption(cite));
  };
  record(home.session);
  assert.equal(checkSession(home.session).code, 0);
  // the decision folder, its journal and the three seat folders, as they are
  const away = sessionWith(null, { ledger: null });
  for (const dir of ['runtime', ...Object.values(DIRS)]) cpSync(join(home.session, dir), join(away, dir), { recursive: true });
  record(away);
  const foreign = `panel verdict ${cite}: the manifest beside it is of another session`;
  assert.deepEqual(checkSession(away), { code: 1, out: [`FAIL: build-state.md:1 adoption: PD-4 streak 1 — ${foreign}`, `FAIL: ${A1} — ${foreign}`] });
});

test('the CLI reduce writes nothing when the journal cannot take its line', () => {
  const { session, dir, manifestPath } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  // the journal's path is a folder
  mkdirSync(join(session, JOURNAL));
  const refused = cli('reduce', manifestPath);
  assert.deepEqual([refused.status, refused.stdout], [1, '']);
  assert.match(refused.stderr, /^FAIL: journal not writable \(EISDIR[^)]*\): nothing written\n$/);
  assert.equal(existsSync(join(dir, 'verdict-1.json')), false);
  // once the journal takes a line, the same reduce writes the verdict and records it
  rmSync(join(session, JOURNAL), { recursive: true });
  assert.equal(cli('reduce', manifestPath).status, 0);
  assert.equal(JSON.parse(readFileSync(join(session, JOURNAL), 'utf8')).sha256, sha(join(dir, 'verdict-1.json')));
  // a line that fails to land after the journal proved writable: the verdict is taken back
  const late = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  const full = (_session, line = null) => {
    if (line !== null) throw new Error('ENOSPC: no space left on device, write');
  };
  assert.deepEqual(reduceCommand(late.manifestPath, full), { code: 1, err: ['FAIL: journal not writable (ENOSPC: no space left on device, write): nothing written'] });
  assert.equal(existsSync(join(late.dir, 'verdict-1.json')), false);
  // the same writer proves the journal first: one that takes nothing stops the reduce before the verdict
  const shut = () => {
    throw new Error('EACCES: permission denied, open');
  };
  assert.deepEqual(reduceCommand(late.manifestPath, shut), { code: 1, err: ['FAIL: journal not writable (EACCES: permission denied, open): nothing written'] });
  assert.equal(existsSync(join(late.dir, 'verdict-1.json')), false);
  assert.equal(existsSync(join(late.session, JOURNAL)), false);
});

// a session folder with the observability folder beside it, as team-session/ holds them
const COPY = '../_observability/panel-journal.ndjson';
const beside = () => {
  const root = mkdtempSync(join(tmpdir(), 'decision-panel-'));
  made.push(root);
  mkdirSync(join(root, '_observability'));
  mkdirSync(join(root, 'effort'));
  return { session: join(root, 'effort'), copyPath: join(root, '_observability', 'panel-journal.ndjson') };
};
// a park reduced in such a session, then turned: the park verdict deleted, the veto taken off the risk record
const turnable = () => {
  const { session, copyPath } = beside();
  const made = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'], { risk: { stop: { ...CITED } } })), session);
  assert.equal(JSON.parse(cli('reduce', made.manifestPath).stdout).outcome, 'park');
  const turn = () => {
    made.put('plan-reviewer/panel-impl-s1-1.md', record({ decision: 'impl-s1', frame: 1, ...vote('risk', ['O1', 'O2']) }));
    assert.equal(JSON.parse(cli('reduce', made.manifestPath).stdout).outcome, 'adopt');
    made.put('build-state.md', '| PD-3 | adopt O1; adoption: impl streak 1; panel: runtime/panel/impl-s1/verdict-1.json |\n');
    made.put('afk-adoptions.md', adoption('runtime/panel/impl-s1/verdict-1.json'));
  };
  return { ...made, copyPath, turn };
};

test('the journal has a copy beside the sessions: a journal line taken out, or a journal deleted with its verdict, still fails', () => {
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  const ok = [`OK: build-state.md:1 adoption: impl streak 1 — ${adopts(cite)}`, `OK: ${A1} — ${adopts(cite)}`];
  const twice = `FAIL: ${cite} — written twice (${COPY}:1, :2): a verdict is written once`;
  const lines = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

  // the copy holds the journal's line under the session folder's name; the journal keeps its form
  const first = turnable();
  assert.deepEqual(lines(first.copyPath).map((line) => Object.keys(line)), [['session', 'ts', 'decision', 'n', 'outcome', 'sha256']]);
  assert.deepEqual(lines(first.copyPath).map(({ session, ...rest }) => [session, rest]), [['effort', lines(join(first.session, JOURNAL))[0]]]);
  // the park verdict and the journal deleted, the decision reduced again: the journal now knows one verdict
  rmSync(join(first.dir, 'verdict-1.json'));
  rmSync(join(first.session, JOURNAL));
  first.turn();
  assert.deepEqual(lines(join(first.session, JOURNAL)).map((line) => line.outcome), ['adopt']);
  assert.deepEqual(checkSession(first.session), { code: 1, out: [...ok, twice] });

  // the verdict deleted and reduced again, then the park's line taken out of the journal
  const second = turnable();
  rmSync(join(second.dir, 'verdict-1.json'));
  second.turn();
  const journal = join(second.session, JOURNAL);
  assert.deepEqual(checkSession(second.session), { code: 1, out: [...ok, `FAIL: ${cite} — written twice (${JOURNAL}:1, :2): a verdict is written once`] });
  writeFileSync(journal, `${readFileSync(journal, 'utf8').split('\n')[1]}\n`);
  assert.deepEqual(checkSession(second.session), { code: 1, out: [...ok, twice] });

  // the whole runtime folder removed and the decision made again under its id
  const third = turnable();
  const frame = readFileSync(join(third.dir, 'frame-1.md'), 'utf8');
  rmSync(join(third.session, 'runtime'), { recursive: true });
  third.put('runtime/panel/impl-s1/frame-1.md', frame);
  third.put('runtime/panel/impl-s1/manifest.json', JSON.stringify(third.manifest));
  third.turn();
  assert.deepEqual(checkSession(third.session), { code: 1, out: [...ok, twice] });

  // a verdict removed with its journal: the copy recorded it. a verdict edited with its journal line: the copy has its hash
  const fourth = turnable();
  rmSync(join(fourth.session, 'runtime'), { recursive: true });
  fourth.put('build-state.md', '| PD-1 | a triage ruling; triage: impl streak 1 |\n');
  assert.deepEqual(checkSession(fourth.session), { code: 1, out: [`FAIL: ${COPY}:1 — ${cite} is gone: the journal recorded it`] });
  const fifth = turnable();
  fifth.put('build-state.md', '| PD-1 | a triage ruling; triage: impl streak 1 |\n');
  const verdict = join(fifth.dir, 'verdict-1.json');
  writeFileSync(verdict, `${readFileSync(verdict, 'utf8')}\n`);
  writeFileSync(join(fifth.session, JOURNAL), `${JSON.stringify({ ...lines(join(fifth.session, JOURNAL))[0], sha256: sha(verdict) })}\n`);
  assert.deepEqual(checkSession(fifth.session), { code: 1, out: [`FAIL: ${cite} — changed since the journal recorded it (${COPY}:1)`] });

  // the copy is read by session name: a line of another session, or a torn line, is not this session's
  const sixth = turnable();
  sixth.put('build-state.md', '| PD-1 | a triage ruling; triage: impl streak 1 |\n');
  writeFileSync(sixth.copyPath, `${JSON.stringify({ session: 'other', ts: 'x', decision: 'impl-s1', n: 1, outcome: 'adopt', sha256: 'x' })}\n{ torn\n${readFileSync(sixth.copyPath, 'utf8')}`);
  assert.deepEqual(checkSession(sixth.session), { code: 0, out: ['OK: build-state.md carries no adoption row'] });
  // sessions live in team-session/: there a reduce makes the copy's folder, as the hooks do; elsewhere no folder, no copy
  const root = mkdtempSync(join(tmpdir(), 'decision-panel-'));
  made.push(root);
  for (const [home, kept] of [['team-session', true], ['sessions', false]]) {
    mkdirSync(join(root, home, 'effort'), { recursive: true });
    const housed = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])), join(root, home, 'effort'));
    assert.equal(cli('reduce', housed.manifestPath).status, 0);
    assert.equal(existsSync(join(root, home, '_observability', 'panel-journal.ndjson')), kept, home);
    assert.equal(lines(join(housed.session, JOURNAL)).length, 1, home);
  }
  // a copy that cannot take the line refuses the reduce like the journal does
  const seventh = beside();
  mkdirSync(seventh.copyPath);
  const refused = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])), seventh.session);
  assert.equal(cli('reduce', refused.manifestPath).status, 1);
  assert.equal(existsSync(join(refused.dir, 'verdict-1.json')), false);
});

test('check: a parked card is no adoption and a card the user ratified rests on the user: neither owes a Panel verdict', () => {
  const status = (to, more = '') => card(1, 'export-route').replace('| Status | UNRATIFIED (afk, 2026-12-11) |', `| Status | ${to} |${more}`);
  const ratifiedRow = '\n| Ratified | user turn 2026-12-12, "ratify A-1" |';
  const none = 'OK: build-state.md carries no adoption row';
  // the item parked after its card was written: the store is append-only, the card says so in its Status
  for (const to of ['PARKED (afk, 2026-12-12) — Blocked on you: export route', '**PARKED** (afk, 2026-12-12)', '_PARKED_ (afk, 2026-12-12)']) {
    const session = sessionWith([status(to)]);
    assert.deepEqual(checkSession(session), { code: 0, out: [`WARN: ${A1} — Status PARKED: no adoption — not checked`, none] }, to);
    assert.deepEqual(tallySession(session).cards, { run: 1, legacy: 0, create: 0 });
  }
  assert.deepEqual(checkSession(sessionWith([status('RATIFIED (user, 2026-12-12)', ratifiedRow)])), { code: 0, out: [`WARN: ${A1} — ratified by the user with no Panel verdict — not checked`, none] });
  // any other Status owes the verdict: a ratification with no Ratified row or not the user's, another word
  for (const [to, more] of [['RATIFIED (user, 2026-12-12)', ''], ['RATIFIED (afk, 2026-12-12)', ratifiedRow], ['RATIFIED (user, 2026-12-12)', '\n| Ratified | — |'], ['Parked', ''], ['UNRATIFIED (afk, 2026-12-11), PARKED later', '']]) {
    assert.deepEqual(checkSession(sessionWith([status(to, more)])), { code: 1, out: [`FAIL: ${A1} — ${NO_PANEL}`] }, to + more);
  }

  // with a verdict: a parked card answers no marker row, a ratified one still answers its row and is not checked again
  const { session, put, manifestPath } = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  assert.equal(cli('reduce', manifestPath).status, 0);
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  const withPanel = (to, more = '') => put('afk-adoptions.md', adoption(cite).replace('| Status | UNRATIFIED (afk, 2026-12-11) |', `| Status | ${to} |${more}`));
  const rowOk = `OK: build-state.md:1 adoption: impl streak 1 — ${adopts(cite)}`;
  put('build-state.md', `| PD-3 | adopt O1; adoption: impl streak 1; panel: ${cite} |\n`);
  withPanel('PARKED (afk, 2026-12-12)');
  assert.deepEqual(checkSession(session), { code: 1, out: [
    `FAIL: build-state.md:1 adoption: impl streak 1 — no run-lane card of afk-adoptions.md cites ${cite} in its Panel field: the final message is built from cards`,
    `WARN: ${A1} — Status PARKED: no adoption — not checked`,
  ] });
  // parked on both sides: the row loses its marker and may keep the citation only for a verdict that adopts nothing
  put('build-state.md', '| PD-3 | PARK impl: the same stop after the relaunch |\n');
  assert.deepEqual(checkSession(session), { code: 0, out: [`WARN: ${A1} — Status PARKED: no adoption — not checked`, none] });
  put('build-state.md', `| PD-3 | adopt O1; adoption: impl streak 1; panel: ${cite} |\n`);
  withPanel('RATIFIED (user, 2026-12-12)', ratifiedRow);
  assert.deepEqual(checkSession(session), { code: 0, out: [rowOk] });
});

test('the CLI void journals that a faulted decision backs no adoption: check reads past its journal faults and fails what still cites it', () => {
  const made = turnable();
  const { session, put, copyPath } = made;
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  rmSync(join(made.dir, 'verdict-1.json'));
  made.turn();
  const twice = `FAIL: ${cite} — written twice (${JOURNAL}:1, :2): a verdict is written once`;
  assert.deepEqual(checkSession(session).out.filter((line) => line.startsWith('FAIL: ')), [twice]);
  // nothing records a journal fault away: the decision is voided, in the journal and in its copy
  const voided = cli('void', session, 'impl-s1');
  assert.deepEqual([voided.status, voided.stderr], [0, '']);
  assert.equal(voided.stdout, "voided: impl-s1 — its verdicts back no adoption. PARK the item: take the adoption marker off its row (the row may still cite a verdict of this decision) and set its card's Status to PARKED\n");
  const last = (path) => JSON.parse(readFileSync(path, 'utf8').trim().split('\n').at(-1));
  const { ts, ...line } = last(join(session, JOURNAL));
  assert.deepEqual(line, { decision: 'impl-s1', n: 0, outcome: 'void', sha256: '' });
  assert.equal(new Date(ts).toISOString(), ts);
  assert.deepEqual(last(copyPath), { session: 'effort', ts, ...line });
  // the journal fault is read past; the row and the card that still cite the decision's verdict fail
  const gone = `panel verdict ${cite} is of the voided decision impl-s1: a voided decision backs no adoption; park the item`;
  assert.deepEqual(checkSession(session), { code: 1, out: [`FAIL: build-state.md:1 adoption: impl streak 1 — ${gone}`, `FAIL: ${A1} — ${gone}`] });
  // parked: the row loses its marker and may still cite the verdict, the card reads PARKED. the check is clean
  put('build-state.md', `| PD-3 | PARK impl: journal fault; panel: ${cite} |\n`);
  put('afk-adoptions.md', adoption(cite).replace('UNRATIFIED (afk, 2026-12-11)', 'PARKED (afk, 2026-12-12)'));
  const clean = { code: 0, out: [`WARN: ${A1} — Status PARKED: no adoption — not checked`, 'OK: build-state.md carries no adoption row'] };
  assert.deepEqual(checkSession(session), clean);
  // the void holds where the session's journal is deleted: the copy has it
  rmSync(join(session, JOURNAL));
  assert.deepEqual(checkSession(session), clean);
  // a decision is voided once; an id no folder and no journal line names, or no id at all, voids nothing
  for (const [decision, why] of [['impl-s1', /^FAIL: decision impl-s1 is voided already\n$/], ['qual-s9', /^FAIL: no decision qual-s9: /], ['../impl-s1', /^FAIL: decision must be a file-name-safe id\n$/]]) {
    const refused = cli('void', session, decision);
    assert.deepEqual([refused.status, refused.stdout], [1, ''], decision);
    assert.match(refused.stderr, why);
  }
  // a decision the journal alone still names (its folder is gone) is voided too
  const lost = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  assert.equal(cli('reduce', lost.manifestPath).status, 0);
  lost.put('build-state.md', '| PD-1 | a triage ruling; triage: impl streak 1 |\n');
  rmSync(lost.dir, { recursive: true });
  assert.deepEqual(checkSession(lost.session), { code: 1, out: [`FAIL: ${JOURNAL}:1 — ${cite} is gone: the journal recorded it`] });
  assert.equal(cli('void', lost.session, 'impl-s1').status, 0);
  assert.deepEqual(checkSession(lost.session), { code: 0, out: ['OK: build-state.md carries no adoption row'] });
});

test('the park steps the stop block and the void output name, done as written, end with a clean check', () => {
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  // a sound adoption: its verdict, the row that cites it and the card that names it
  const sound = () => {
    const made = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
    assert.equal(cli('reduce', made.manifestPath).status, 0);
    made.put('afk-adoptions.md', adoption(cite));
    made.put('build-state.md', `| PD-3 | adopt O1; adoption: impl streak 1; panel: ${cite} |\n`);
    assert.equal(checkSession(made.session).code, 0);
    return made;
  };
  const fails = (session) => checkSession(session).out.filter((line) => line.startsWith('FAIL: '));
  // what the run's Stop hook tells the lead to do: the last line of its block text
  const told = (session) => panelBlockText([{ effort: 'e1', dir: session, code: 1, fails: fails(session) }]).split('\n').at(-1);
  const parked = adoption(cite).replace('UNRATIFIED (afk, 2026-12-11)', 'PARKED (afk, 2026-12-12)');
  const clean = { code: 0, out: [`WARN: ${A1} — Status PARKED: no adoption — not checked`, 'OK: build-state.md carries no adoption row'] };

  // a ballot edited after the verdict: the row and the card fail
  const { session, put, manifest } = sound();
  const ballot = join(session, manifest.ballots[0].path);
  writeFileSync(ballot, `${readFileSync(ballot, 'utf8')}\n`);
  assert.equal(fails(session).length, 2);
  assert.ok(told(session).includes("PARK the item into Blocked on you and say so in the final message: its row loses the marker and the adopt verdict's panel: cite, its card takes Status PARKED, a journal fault is voided ("));
  // "its row loses the marker and the adopt verdict's panel: cite": the marker alone leaves a row that cites an adopt verdict
  put('build-state.md', `| PD-3 | PARK impl: a ballot changed after the verdict; panel: ${cite} |\n`);
  assert.match(fails(session)[0], /^FAIL: build-state\.md:1 — the row cites the adopt verdict \S+ and carries no "adoption: <stageKey> streak <k>" marker$/);
  put('build-state.md', '| PD-3 | PARK impl: a ballot changed after the verdict |\n');
  assert.ok(fails(session).length > 0 && fails(session).every((line) => line.startsWith(`FAIL: ${A1} — `)));
  // "its card takes Status PARKED"
  put('afk-adoptions.md', parked);
  assert.deepEqual(checkSession(session), clean);

  // a journal fault: the verdict changed since the journal recorded it. "a journal fault is voided (<command>)"
  const faulted = sound();
  const verdict = join(faulted.dir, 'verdict-1.json');
  writeFileSync(verdict, `${readFileSync(verdict, 'utf8')}\n`);
  assert.deepEqual(fails(faulted.session), [`FAIL: ${cite} — changed since the journal recorded it (${JOURNAL}:1)`]);
  const command = /a journal fault is voided \(node \.claude\/skills\/team-kit-run\/scripts\/decision-panel\.mjs (void) <abs session> <decisionId>\)/.exec(told(faulted.session));
  const voided = spawnSync(process.execPath, [runLink, command[1], faulted.session, 'impl-s1'], { encoding: 'utf8' });
  // the void output names the rest: the marker off the row, which may still cite the voided verdict, and the card PARKED
  assert.deepEqual([voided.status, voided.stdout], [0, "voided: impl-s1 — its verdicts back no adoption. PARK the item: take the adoption marker off its row (the row may still cite a verdict of this decision) and set its card's Status to PARKED\n"]);
  assert.equal(fails(faulted.session).length, 2);
  faulted.put('build-state.md', `| PD-3 | PARK impl: journal fault; panel: ${cite} |\n`);
  assert.ok(fails(faulted.session).length > 0 && fails(faulted.session).every((line) => line.startsWith(`FAIL: ${A1} — `)));
  faulted.put('afk-adoptions.md', parked);
  assert.deepEqual(checkSession(faulted.session), clean);
});

test('a voided decision takes no further verdict and no prompt: reduce and prompt exit 1 and write nothing', () => {
  const made = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  assert.equal(cli('void', made.session, 'impl-s1').status, 0);
  const journal = readFileSync(join(made.session, JOURNAL), 'utf8');
  // every ballot is in and agrees: without the void this reduce writes an adopt verdict the check then refuses
  for (const args of [['reduce', made.manifestPath], ['prompt', made.manifestPath, 'risk']]) {
    const refused = cli(...args);
    assert.deepEqual([refused.status, refused.stdout, refused.stderr], [1, '', 'FAIL: decision impl-s1 is voided: park the item\n'], args[0]);
  }
  assert.ok(!existsSync(join(made.dir, 'verdict-1.json')));
  assert.equal(readFileSync(join(made.session, JOURNAL), 'utf8'), journal);
  // the void is the decision's own: another decision of the session still reduces
  const other = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2']), { decision: 'qual-s1' }), made.session);
  assert.equal(cli('reduce', other.manifestPath).status, 0);
  assert.equal(cli('prompt', other.manifestPath, 'risk').status, 0);
});

test('the tally shows a voided decision: its count and its id, and its verdict files still count', () => {
  const made = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  assert.equal(cli('reduce', made.manifestPath).status, 0);
  const before = tallySession(made.session);
  assert.deepEqual([before.adopt, before.voided, before.voids], [1, 0, []]);
  assert.equal(cli('void', made.session, 'impl-s1').status, 0);
  const counted = tallySession(made.session);
  assert.deepEqual(counted, { ...before, voided: 1, voids: ['impl-s1'] });
  assert.equal(tallyLine(counted), 'TALLY: decisions=1 adopt=1 park=0 open=0 redispatch=0 reframe=0 ask_at_r3=0 uncited_adopt=1 voided=1 cards=run:0,legacy:0,create:0 parks=none opens=none voids=impl-s1');
});

test('check: a row that records an adoption with no marker and no card fails: nothing else brings it under the check', () => {
  const NO_RECORD = 'the row records an adoption with no marker and no card: an adoption rests on a panel verdict; record its card and marker, or park the item';
  const ledgerOf = (ledger, cards = null, name = 'session') => sessionWith(cards, { name, ledger });
  // the adoption no panel saw, as a ledger holds it with no card store: before this rule both read "carries no adoption row"
  for (const row of ['| PD-9 | orchestrator adopts O2 on its own reading; UNRATIFIED (afk) |', "| PD-3 | (a) adopt the worker's option … (d) grade T-4 against it; UNRATIFIED (afk, 2026-12-13) |", '- PD-9: adopt O2, **UNRATIFIED** (afk, 2026-12-13)', 'PD-9 adopt O2 on the lead\'s reading. _UNRATIFIED_ (afk).']) {
    assert.deepEqual(checkSession(ledgerOf(`# Build state\n\n${row}\n`)), { code: 1, out: [`FAIL: build-state.md:3 — ${NO_RECORD}`] }, row);
  }
  // a card the row does not link answers nothing for it: the row fails beside the card
  assert.deepEqual(checkSession(ledgerOf(BARE, [card(1, 'export-route')])), { code: 1, out: [`FAIL: build-state.md:5 — ${NO_RECORD}`, `FAIL: ${A1} — ${NO_PANEL}`] });
  // a PD-n section is one row: one line for it, at the first line that says so
  const section = (body) => `# Build state\n\n### PD-9 widen-export — UNRATIFIED (afk, 2026-12-13)\n\n- adopted on the lead's reading, UNRATIFIED (afk, 2026-12-13)\n${body}\n## Timeline\n`;
  assert.deepEqual(checkSession(ledgerOf(section(''))), { code: 1, out: [`FAIL: build-state.md:3 — ${NO_RECORD}`] });
  // a row that links its card comes under the card rules: the card owes its Panel verdict
  assert.deepEqual(checkSession(ledgerOf(section('- card: afk-adoptions.md#a-1-export-route\n'), [card(1, 'export-route')])), { code: 1, out: [`FAIL: ${A1} — ${NO_PANEL}`] });
  // and passes where the card is sound: a card of the pre-panel list, as the real ledgers of those runs link theirs
  const legacy = ledgerOf(section('- card: afk-adoptions.md#a-1-t29-strict-watermark\n'), [card(1, 't29-strict-watermark')], '20261210-property-bundle-pt3-s2b-uk');
  assert.deepEqual(checkSession(legacy), { code: 0, out: ['OK: build-state.md carries no adoption row'] });
  // a row with the marker comes under the marker rules: it owes its verdict there
  assert.deepEqual(checkSession(ledgerOf('| PD-3 | adopt O1; UNRATIFIED (afk, 2026-12-13); adoption: impl streak 1 |\n')), { code: 1, out: ['FAIL: build-state.md:1 adoption: impl streak 1 — the row names no "panel: <verdict path>" — an adoption rests on a panel verdict: cite it, or park the item'] });
  // the whole record passes: the row says it adopted, links its card and carries the marker and the verdict
  const cite = 'runtime/panel/impl-s1/verdict-1.json';
  const made = onDisk(panel(three(['O1', 'O2'], ['O1', 'O2'], ['O1', 'O2'])));
  assert.equal(cli('reduce', made.manifestPath).status, 0);
  made.put('afk-adoptions.md', adoption(cite));
  made.put('build-state.md', `| PD-3 | adopt O1; UNRATIFIED (afk, 2026-12-13); card: afk-adoptions.md#a-1-export-route; adoption: impl streak 1; panel: ${cite} |\n`);
  assert.deepEqual(checkSession(made.session), { code: 0, out: [`OK: build-state.md:1 adoption: impl streak 1 — ${adopts(cite)}`, `OK: ${A1} — ${adopts(cite)}`] });
  // a row that records no adoption is no such row: a park, a user ruling, a ratified item that says what it was
  for (const row of ['| PD-9 | PARK: the export route has two readers; Blocked on you |', '| PD-9 | user ruling 2026-12-13: O2 |', '| PD-9 | no UNRATIFIED gate is left |']) {
    assert.deepEqual(checkSession(ledgerOf(`${row}\n`)), { code: 0, out: ['OK: build-state.md carries no adoption row'] }, row);
  }
});
