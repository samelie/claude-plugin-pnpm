#!/usr/bin/env node
// decision panel of the claude-lane /team-kit-run adoption brief (run SKILL.md → Autonomy contract, and
// team-kit-run/references/decision-panel.md): blind seats vote on a closed option list and this script reduces
// the votes by a fixed rule, so no model picks a winner (FRAMEWORK.md → Combining Verdicts, rules 1-5).
// prompt: one seat's whole dispatch prompt; seat prompt text has this one source. reduce: reads the latest
// frame and each expected seat's ballots for it, as the manifest names them, and the numbered verdicts beside the
// manifest by name (never a directory scan), then writes the next verdict-{n}.json there, appends its line to
// <session>/runtime/panel/journal.ndjson (and to the copy beside the sessions, team-session/_observability/) and prints
// it. check: every build-state.md row with an `adoption: <stageKey> streak <k>` marker names a `panel:` verdict
// whose outcome is adopt, whose hashed files are unchanged, whose conditions the row quotes and which reduce gives
// again for the manifest beside it; every run-lane card of afk-adoptions.md names such a verdict in its Panel
// field, the one its marker row cites; every verdict file on disk is the one the journal recorded, once. the last
// stdout line of check is the session's tally. void: journals that a decision backs no adoption from here on, the
// one way a journal fault is retired.
// node decision-panel.mjs prompt <manifest.json> <seat> | reduce <manifest.json> | check <abs session dir> | void <abs session dir> <decisionId>
// exit 0 prompt printed, verdict written, check clean or decision voided; 1 invalid input, a violation or an
// internal error (no verdict written); 2 usage

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { closesWithStatus } from './check-contract.mjs';

export const USAGE = 'usage: decision-panel.mjs prompt <manifest.json> <seat> | reduce <manifest.json> | check <abs session dir> | void <abs session dir> <decisionId>';
const EXIT = Object.freeze({ OK: 0, FAIL: 1, USAGE: 2 });

// the keys a class h or s entry may cite: key, class, its one objective test
const VETO_FACTS = [
  ['human-means', 'H', 'the step needs a credential, account, biometric or physical act that no agent of the run holds'],
  ['human-judgement', 'H', "the plan names a person's judgement as the content of the step"],
  ['leaves-tree', 'S', 'the effect lands outside the working tree: a push, deploy, host or service change, remote-state mutation, external or production URL, authenticated session'],
  ['spend', 'S', 'the effect costs money'],
  ['irreversible', 'S', 'reverting named paths does not undo the effect'],
  ['scope', 'S', 'map.md Destination or Out of scope changes'],
  ['ac-intent', 'S', "a blocking AC's intent is lowered"],
  ['integrity', 'S', 'an INTEGRITY condition: a gamed gate, a contract edit by a writer that file grades, a decoration guard'],
  ['autonomy', 'S', 'a cap is raised, or a grader role, HITL task or PARK row is removed'],
];
export const VETO_KEYS = VETO_FACTS.map(([key]) => key);
export const TRIGGERS = ['failed-triage', 'declared-gate', 'material-delta', 'letter-reread'];
// seat → agent type and owner-local record folder. the key order is the declared seat precedence
export const SEATS = Object.freeze({
  fidelity: { agent: 'team-goal-auditor', dir: 'goal-auditor' },
  risk: { agent: 'team-plan-reviewer', dir: 'plan-reviewer' },
  progress: { agent: 'team-architect', dir: 'architect' },
});
const SEAT_ORDER = Object.keys(SEATS);
export const expectedSeats = (trigger) => (trigger === 'letter-reread' ? ['fidelity'] : SEAT_ORDER);
// a reframe happens once; a letter re-read has at most three readings
const maxFrames = (trigger) => (trigger === 'letter-reread' ? 3 : 2);
const FALLBACK_TRIGGERS = ['failed-triage', 'declared-gate'];
const TERMINAL = ['adopt', 'park'];
const COUNTED_STATUS = ['CLEAN', 'DONE_WITH_CONCERNS', 'ERRORS_REMAINING', 'PARTIAL'];
const CLASSES = ['D', 'H', 'S'];
const INTENTS = ['preserved', 'not-preserved'];
// the decision id is derived from its trigger, never chosen
const DECISION_FORMS = {
  'failed-triage': [/^[A-Za-z0-9][\w.-]*-s[1-9]\d*$/, '{stageKey}-s{streak}'],
  'declared-gate': [/^gate-[A-Za-z0-9][\w.-]*$/, 'gate-{slug}'],
  'material-delta': [/^PD-[1-9]\d*$/, 'PD-{n}'],
  'letter-reread': [/^PD-[1-9]\d*$/, 'PD-{n}'],
};

const usage = (why) => ({ code: EXIT.USAGE, err: [`USAGE: ${why}`, USAGE] });
const fail = (why) => ({ code: EXIT.FAIL, err: [`FAIL: ${why}`] });
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const positive = (value) => Number.isInteger(value) && value > 0;
// a cell that says something: it holds a letter or a digit and is not a <placeholder> left from the schema
const filled = (value) => typeof value === 'string' && /[\p{L}\p{N}]/u.test(value) && !/^\s*<[^>]*>\s*$/.test(value);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readBytes = (path) => {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
};
const readText = (path) => readBytes(path)?.toString('utf8') ?? null;
const isDir = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
const listDir = (path) => {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
};
// a path the manifest names: absolute, or relative to the session dir
const inSession = (session, path) => (isAbsolute(path) ? resolve(path) : resolve(session, path));
const lastLine = (text) => text.split(/\r?\n/).filter((line) => line.trim()).at(-1) ?? '';
// the status word of a record that closes with its STATUS line; null when it does not close with one
const statusOf = (text) => (closesWithStatus(text) ? (/^STATUS: ([A-Z_]+)/.exec(lastLine(text))?.[1] ?? '') : null);

// every way a manifest is not one. the paths are fixed by the decision id, so a ballot can only name its own
// seat's numbered record and a frame only the file beside the manifest
export const checkManifest = (manifest) => {
  if (!isObject(manifest)) return ['the manifest is not a json object'];
  const { decision, trigger, session, readset, frames, ballots } = manifest;
  const errors = [];
  const known = TRIGGERS.includes(trigger);
  if (!known) errors.push(`trigger must be one of ${TRIGGERS.join(', ')}`);
  if (typeof decision !== 'string' || !/^[A-Za-z0-9][\w.-]*$/.test(decision)) errors.push('decision must be a file-name-safe id');
  else if (known && !DECISION_FORMS[trigger][0].test(decision)) errors.push(`decision ${decision} is not the ${trigger} form ${DECISION_FORMS[trigger][1]}`);
  if (typeof session !== 'string' || !isAbsolute(session)) errors.push('session must be an absolute path');
  if (!strings(readset) || readset.some((path) => !path.trim())) errors.push('readset must be a list of paths');
  else if (readset.some((path) => /(?:^|\/)(?:panel-[^/]*\.md|verdict-\d+\.json)$/.test(path))) errors.push('readset names a seat record or a verdict: the seats vote blind');
  if (!Array.isArray(frames) || !frames.length) errors.push('frames must list frame 1');
  if (!Array.isArray(ballots)) errors.push('ballots must be a list');
  if (errors.length) return errors;
  if (frames.length > maxFrames(trigger)) errors.push(`${frames.length} frames: a ${trigger} decision has at most ${maxFrames(trigger)}`);
  for (const [i, frame] of frames.entries()) {
    if (!isObject(frame) || frame.v !== i + 1) {
      errors.push(`frames[${i}].v must be ${i + 1}: frames are listed in order from 1`);
      continue;
    }
    const want = join('runtime', 'panel', decision, `frame-${frame.v}.md`);
    if (typeof frame.path !== 'string' || inSession(session, frame.path) !== resolve(session, want)) errors.push(`frame ${frame.v} path must be <session>${want}`);
    if (!strings(frame.options) || !frame.options.length || frame.options.some((id, n) => id !== `O${n + 1}`)) errors.push(`frame ${frame.v} options must be O1..On in order`);
  }
  const seen = new Set();
  for (const [i, ballot] of ballots.entries()) {
    const name = `ballots[${i}]`;
    if (!isObject(ballot) || !expectedSeats(trigger).includes(ballot.seat)) {
      errors.push(`${name}.seat must be one of ${expectedSeats(trigger).join(', ')} for ${trigger}`);
      continue;
    }
    if (!positive(ballot.frame) || ballot.frame > frames.length) errors.push(`${name}.frame names no listed frame`);
    if (!positive(ballot.k)) {
      errors.push(`${name}.k must be a positive integer`);
      continue;
    }
    if (seen.has(`${ballot.seat} ${ballot.k}`)) errors.push(`${name}: ${ballot.seat} record ${ballot.k} is listed twice, and a seat record is write-once`);
    seen.add(`${ballot.seat} ${ballot.k}`);
    const want = join(SEATS[ballot.seat].dir, `panel-${decision}-${ballot.k}.md`);
    if (typeof ballot.path !== 'string' || inSession(session, ballot.path) !== resolve(session, want)) errors.push(`${name}.path must be <session>${want}`);
  }
  return errors;
};

// what one reduction reads: the latest frame and, per expected seat, its latest ballot for that frame. earlier
// holds the ballots that one came after, count is that seat's ballots for the frame (two means it was
// re-dispatched), nextK its next free record number
export const planOf = (manifest) => {
  const frame = manifest.frames.at(-1);
  const ballots = expectedSeats(manifest.trigger).map((seat) => {
    const own = manifest.ballots.filter((ballot) => ballot.seat === seat);
    const cast = own.filter((ballot) => ballot.frame === frame.v).sort((a, b) => a.k - b.k);
    return { seat, entry: cast.at(-1) ?? null, earlier: cast.slice(0, -1), count: cast.length, nextK: Math.max(0, ...own.map((ballot) => ballot.k)) + 1 };
  });
  return { frame, ballots };
};

// every ballot a reduction reads, in seat precedence and oldest first. a ballot that a later one came after is
// read too: only one that was no vote may be followed by another
const castOf = (ballots) => ballots.flatMap(({ entry, earlier }) => [...earlier, ...(entry ? [entry] : [])]);

const optional = (value, test) => value === undefined || test(value);
// the vote as the rules read it, or what makes the block unusable. optional lists default to empty
const shapeVote = (raw) => {
  if (!isObject(raw)) return { error: 'the vote block is not a json object' };
  const options = Array.isArray(raw.options) && raw.options.every(isObject) ? raw.options : null;
  const bad = [
    ...(typeof raw.seat === 'string' ? [] : ['seat']),
    ...(typeof raw.decision === 'string' ? [] : ['decision']),
    ...(Number.isInteger(raw.frame) ? [] : ['frame']),
    ...(typeof raw.frame_ok === 'boolean' ? [] : ['frame_ok']),
    ...(isObject(raw.stop) && CLASSES.includes(raw.stop.class) ? [] : ['stop.class']),
    ...(options ? [] : ['options']),
    ...(options?.every((option) => ['touches_blocking_ac', 'conditions', 'flags'].every((key) => optional(option[key], strings))) === false ? ['options[].touches_blocking_ac / conditions / flags'] : []),
    ...(strings(raw.ranking) ? [] : ['ranking']),
    ...(optional(raw.missing, (list) => Array.isArray(list) && list.every((item) => isObject(item) && filled(item.summary))) ? [] : ['missing[].summary']),
    ...(optional(raw.prefer_missing, (value) => typeof value === 'boolean') ? [] : ['prefer_missing']),
    ...(optional(raw.settled_by, strings) ? [] : ['settled_by']),
  ];
  if (bad.length) return { error: `the vote block has no usable ${bad.join(', ')}` };
  return {
    vote: {
      seat: raw.seat,
      decision: raw.decision,
      frame: raw.frame,
      frame_ok: raw.frame_ok,
      misframed: typeof raw.misframed === 'string' ? raw.misframed : '',
      stop: raw.stop,
      options: options.map((option) => ({
        id: option.id,
        class: option.class,
        key: option.key,
        effect: option.effect,
        evidence: option.evidence,
        intent: option.intent ?? 'n/a',
        touches_blocking_ac: (option.touches_blocking_ac ?? []).filter((id) => id.trim()),
        conditions: (option.conditions ?? []).filter(filled),
        flags: option.flags ?? [],
      })),
      ranking: raw.ranking,
      missing: (raw.missing ?? []).map((item) => ({ summary: item.summary, why: typeof item.why === 'string' ? item.why : '' })),
      prefer_missing: raw.prefer_missing ?? false,
      settled_by: (raw.settled_by ?? []).filter(filled),
      letter_cond_a: raw.letter_cond_a,
      cond_a_evidence: raw.cond_a_evidence,
      fix: raw.fix,
      reproduced: raw.reproduced,
    },
  };
};

// one fence grammar for a seat record and the card store. an opener holds no later backtick, so a code span that
// starts a line opens nothing; a fence closes on the bare fence of its own character
const FENCE_OPEN = /^(```|~~~)[ \t]*([^\s`]*)[^`]*$/;
const closesFence = (line, mark) => line.startsWith(mark) && /^[ \t]*$/.test(line.slice(mark.length));

// the fenced blocks of a section, walked line by line: a closing fence is never read as an opener
const fencesOf = (lines) => {
  const blocks = [];
  let open = null;
  for (const line of lines) {
    const fence = FENCE_OPEN.exec(line);
    if (open === null && fence?.[1] === '```') open = { info: fence[2].toLowerCase(), body: [] };
    else if (open !== null && closesFence(line, '```')) {
      blocks.push(open);
      open = null;
    } else if (open !== null) open.body.push(line);
  }
  return blocks;
};

// the vote of a seat record: the one fenced json block under the one `## Vote` line
export const parseVote = (text) => {
  const lines = text.split(/\r?\n/);
  const heads = lines.flatMap((line, i) => (/^## Vote\s*$/.test(line) ? [i] : []));
  if (heads.length !== 1) return { error: heads.length ? 'more than one "## Vote" line' : 'no "## Vote" line' };
  const next = lines.findIndex((line, i) => i > heads[0] && /^#{1,2} /.test(line));
  const blocks = fencesOf(lines.slice(heads[0] + 1, next < 0 ? lines.length : next));
  // a block marked json is the vote; a bare block is one only when none is marked
  const marked = blocks.filter((block) => block.info === 'json');
  const votes = marked.length ? marked : blocks.filter((block) => block.info === '');
  if (votes.length !== 1) return { error: `expected one fenced json block under "## Vote", found ${votes.length}` };
  try {
    return shapeVote(JSON.parse(votes[0].body.join('\n')));
  } catch (error) {
    return { error: `the vote block is not json: ${String(error.message).split('\n')[0]}` };
  }
};

// a class entry (the stop, or one option): null for class d, else the parts a veto needs and this entry lacks
const lacksOf = (entry) => (entry.class === 'D' ? null : [
  ...(VETO_KEYS.includes(entry.key) ? [] : ['key']),
  ...(filled(entry.effect) ? [] : ['effect']),
  ...(filled(entry.evidence) ? [] : ['evidence']),
]);

// one seat's latest ballot as a vote, or the first reason it is none. an invalid ballot is never a vote and
// counts against quorum (FRAMEWORK.md rule 4)
const judge = (seat, entry, text, manifest, frame) => {
  if (!entry) return { reason: 'missing', detail: `no ballot entry for frame ${frame.v} in the manifest` };
  if (typeof text !== 'string') return { reason: 'missing', detail: 'the seat record is not on disk' };
  const status = statusOf(text);
  const closing = status === null ? 'the record does not end with a STATUS line' : `the record ends STATUS: ${status}`;
  const parsed = parseVote(text);
  if (parsed.error) return { reason: 'unparseable', detail: `${parsed.error}; ${closing}` };
  const { vote } = parsed;
  if (vote.seat !== seat) return { reason: 'seat-mismatch', detail: `the vote names seat ${vote.seat}` };
  if (vote.decision !== manifest.decision) return { reason: 'decision-mismatch', detail: `the vote names decision ${vote.decision}` };
  if (vote.frame !== frame.v) return { reason: 'frame-mismatch', detail: `the vote names frame ${vote.frame}` };
  if (!COUNTED_STATUS.includes(status)) return { reason: 'status', detail: closing };
  const once = (ids) => ids.length === frame.options.length && frame.options.every((id) => ids.filter((other) => other === id).length === 1);
  const ids = vote.options.map((option) => option.id);
  if (!once(ids)) return { reason: 'incomplete-options', detail: `options must class ${frame.options.join(', ')} once each, got ${ids.join(', ') || 'none'}` };
  const unclassed = vote.options.filter((option) => !CLASSES.includes(option.class)).map((option) => option.id);
  if (unclassed.length) return { reason: 'incomplete-options', detail: `no class D, H or S on ${unclassed.join(', ')}` };
  const open = seat === 'fidelity' ? vote.options.filter((option) => !INTENTS.includes(option.intent)).map((option) => option.id) : [];
  if (open.length) return { reason: 'incomplete-options', detail: `the fidelity seat owes intent preserved or not-preserved on ${open.join(', ')}` };
  if (!once(vote.ranking)) return { reason: 'ranking', detail: `ranking must hold ${frame.options.join(', ')} once each, got ${vote.ranking.join(', ') || 'none'}` };
  return { vote };
};

// the winner over the eligible options. only an option a valid ranking scored can win, never a default. a tie
// falls to the fidelity seat's higher-ranked option, then to frame order: both are declared before any vote
// arrives, so the order ballots are listed or read in changes nothing (FRAMEWORK.md rules 1, 2 and 5)
export const tally = (eligible, votes, order) => {
  const scored = order.filter((id) => eligible.includes(id) && votes.some((vote) => vote.ranking.includes(id)));
  const ranked = votes.map((vote) => ({ seat: vote.seat, ranking: vote.ranking.filter((id) => scored.includes(id)) })).filter((vote) => vote.ranking.length);
  if (!scored.length) return { option: null, by: null, scores: {} };
  const firsts = (id) => ranked.filter((vote) => vote.ranking[0] === id).length;
  const points = (id) => ranked.reduce((sum, vote) => sum + (vote.ranking.includes(id) ? scored.length - 1 - vote.ranking.indexOf(id) : 0), 0);
  const scores = Object.fromEntries(scored.map((id) => [id, points(id)]));
  const all = scored.find((id) => firsts(id) === ranked.length);
  if (all) return { option: all, by: 'unanimous', scores };
  const most = scored.find((id) => firsts(id) * 2 > ranked.length);
  if (most) return { option: most, by: 'majority', scores };
  const best = Math.max(...scored.map((id) => scores[id]));
  const lead = ranked.find((vote) => vote.seat === 'fidelity')?.ranking ?? [];
  const place = (id) => (lead.includes(id) ? lead.indexOf(id) : lead.length);
  // the sort is stable: options the fidelity seat does not separate keep frame order
  const [option] = scored.filter((id) => scores[id] === best).sort((a, b) => place(a) - place(b));
  return { option, by: 'ranking', scores };
};

const reproducedOk = (value) => isObject(value) && ((filled(value.cmd) && Number.isInteger(value.rc)) || filled(value.read));

// the verdict of one reduction, without its hashes: { verdict }, or { error } on input no verdict may be
// written for. records maps each ballot path of the manifest to that record's text, prior holds the verdicts
// already beside the manifest, oldest first
export const reduce = (manifest, records = {}, prior = []) => {
  const errors = checkManifest(manifest);
  if (errors.length) return { error: `malformed manifest: ${errors.join('; ')}` };
  const done = prior.findIndex((verdict) => TERMINAL.includes(verdict?.outcome));
  if (done >= 0) return { error: `terminal verdict exists: verdict-${done + 1}.json is ${prior[done].outcome}, and a decision is reduced to adopt or park once` };
  const { decision, trigger } = manifest;
  const { frame, ballots } = planOf(manifest);
  const letter = trigger === 'letter-reread';
  // a second ballot stands only where the first was no vote: a counted ballot is never replaced
  for (const { seat, entry, earlier } of ballots) {
    const kept = earlier.find((ballot) => judge(seat, ballot, records[ballot.path], manifest, frame).vote);
    if (kept) return { error: `ballot ${entry.k} of the ${seat} seat replaces a counted ballot (${kept.path}): a seat is re-dispatched only when its record is invalid` };
  }
  const seats = ballots.map(({ seat, entry, count, nextK }) => ({ seat, count, nextK, path: entry?.path ?? null, ...judge(seat, entry, entry ? records[entry.path] : null, manifest, frame) }));
  const valid = seats.filter((seat) => seat.vote);
  const invalid = seats.filter((seat) => !seat.vote).map(({ seat, reason, detail, path, count }) => ({ seat, reason, detail, path, ballots: count }));
  const verdict = (outcome, reason, more = {}) => ({
    verdict: {
      decision,
      trigger,
      frame: frame.v,
      outcome,
      reason,
      option: null,
      by: null,
      conditions: [],
      ask_at_r3: false,
      ask_reasons: [],
      valid_seats: valid.map(({ seat }) => seat),
      invalid,
      vetoes: [],
      voided_vetoes: [],
      dissent: [],
      seats: [],
      missing: [],
      option_table: [],
      first_choices: {},
      choices: {},
      ...more,
    },
  });

  // 2. a seat that is invalid on its first ballot for this frame is dispatched once more before anything is combined
  const again = seats.filter((seat) => !seat.vote && seat.count <= 1);
  if (again.length) return verdict('redispatch', 'invalid-seat', { seats: again.map(({ seat, reason, detail, nextK }) => ({ seat, reason, detail, next_k: nextK })) });

  const voteOf = (name) => valid.find(({ seat }) => seat === name)?.vote ?? null;
  const entryOf = (vote, id) => vote.options.find((option) => option.id === id);
  const fidelity = voteOf('fidelity');
  // condition (a) of the letter rules holds only with its evidence: a met that cites nothing is no fact
  const condA = fidelity?.letter_cond_a === 'met' && filled(fidelity.cond_a_evidence);
  const vetoes = [];
  const voided = [];
  for (const { seat, vote } of valid) {
    for (const [on, entry] of [['stop', vote.stop], ...vote.options.map((option) => [option.id, option])]) {
      const lacks = lacksOf(entry);
      if (!lacks) continue;
      const row = { seat, on, class: entry.class, key: entry.key ?? null, effect: entry.effect ?? null, evidence: entry.evidence ?? null };
      if (lacks.length) voided.push({ ...row, lacks });
      else vetoes.push(row);
    }
  }
  // 7. an option any seat says touches a blocking ac, and every option of a letter re-read, takes the letter rules
  const touches = (id) => letter || valid.some(({ vote }) => entryOf(vote, id).touches_blocking_ac.length > 0);
  const removedBy = (id) => [
    ...vetoes.filter((veto) => veto.on === id).map((veto) => `veto ${veto.key} (${veto.seat})`),
    ...(fidelity && entryOf(fidelity, id).intent === 'not-preserved' ? ['not-preserved (fidelity)'] : []),
    ...(touches(id) && !fidelity ? ['touches a blocking AC with no fidelity vote'] : []),
    ...(touches(id) && fidelity && fidelity.letter_cond_a !== 'met' ? ['letter condition (a) not met (fidelity)'] : []),
    ...(touches(id) && fidelity && fidelity.letter_cond_a === 'met' && !condA ? ['letter condition (a) met without evidence (fidelity)'] : []),
  ];
  const table = frame.options.map((id) => {
    const removed = removedBy(id);
    return {
      id,
      eligible: !removed.length,
      removed,
      class: Object.fromEntries(valid.map(({ seat, vote }) => [seat, entryOf(vote, id).class])),
      intent: fidelity ? entryOf(fidelity, id).intent : null,
      touches_blocking_ac: [...new Set(valid.flatMap(({ vote }) => entryOf(vote, id).touches_blocking_ac))],
    };
  });
  const eligible = table.filter((row) => row.eligible).map((row) => row.id);
  const misframed = valid.filter(({ vote }) => !vote.frame_ok);
  // a seat's choice is its highest-ranked eligible option: what the tally counts. its first choice is the top of
  // its ranking, removed or not: what a park shows the user
  const choiceOf = (vote) => vote.ranking.find((id) => eligible.includes(id)) ?? null;
  const dissentOf = (winner) => valid.flatMap(({ seat, vote }) => {
    const differs = winner !== null && choiceOf(vote) !== winner;
    const prefers = vote.prefer_missing && vote.missing.length > 0;
    if (!differs && vote.frame_ok && !prefers) return [];
    return [{ seat, choice: choiceOf(vote), ranking: vote.ranking, ...(vote.frame_ok ? {} : { misframed: vote.misframed }), ...(prefers ? { prefers_missing: vote.missing } : {}) }];
  });
  const facts = {
    vetoes,
    voided_vetoes: voided,
    option_table: table,
    first_choices: Object.fromEntries(valid.map(({ seat, vote }) => [seat, vote.ranking[0]])),
    choices: Object.fromEntries(valid.map(({ seat, vote }) => [seat, choiceOf(vote)])),
  };
  const park = (reason) => verdict('park', reason, { ...facts, dissent: dissentOf(null) });

  // 3. quorum before tally. without the fidelity seat only the fallback can adopt: both other seats, no
  // blocking ac touched; it replaces the tally below and every rule in between still applies
  const fallback = !fidelity && FALLBACK_TRIGGERS.includes(trigger) && Boolean(voteOf('risk') && voteOf('progress'))
    && !valid.some(({ vote }) => vote.options.some((option) => option.touches_blocking_ac.length > 0));
  if (!fallback && (!fidelity || (!letter && valid.length < 2))) return park('no-quorum');
  // 4, 5
  if (misframed.length >= (letter ? 1 : 2)) return park('misframed');
  // a declared gate's o1 is what the gate reserves: a cited veto on it parks the gate like one on the stop
  if (vetoes.some((veto) => veto.on === 'stop' || (trigger === 'declared-gate' && veto.on === 'O1'))) return park('stop-veto');
  // 6. options the frame lacks: one reframe, on frame 1 only. the same summary named twice is listed once
  if (frame.v === 1 && valid.some(({ vote }) => vote.prefer_missing && vote.missing.length > 0)) {
    const wanted = valid.flatMap(({ seat, vote }) => vote.missing.map((item) => ({ seat, ...item })));
    return verdict('reframe', 'prefer-missing', { ...facts, dissent: dissentOf(null), missing: wanted.filter((item, i) => wanted.findIndex((other) => other.summary === item.summary) === i) });
  }
  // 8. a letter re-read whose condition (a) holds may be re-proposed as the fidelity seat's own reading
  if (!eligible.length) {
    const reread = letter && frame.v < maxFrames(trigger) && condA && filled(fidelity.fix);
    if (!reread) return park('no-eligible-option');
    return verdict('reframe', 'letter-fix', { ...facts, dissent: dissentOf(null), missing: [{ seat: 'fidelity', summary: fidelity.fix, why: 'the reading the fidelity seat would preserve' }] });
  }
  // 9. the fallback has no tally: both seats rank the same eligible option first, or it parks
  const votes = valid.map(({ seat, vote }) => ({ seat, ranking: vote.ranking }));
  const [first] = votes[0].ranking;
  if (fallback && !(eligible.includes(first) && votes.every((vote) => vote.ranking[0] === first))) return park('no-quorum');
  const picked = fallback ? { option: first, by: 'fallback' } : tally(eligible, votes, frame.options);
  if (!picked.option) return park('no-eligible-option');
  const by = letter ? 'fidelity' : picked.by;
  const progress = voteOf('progress');
  const ask = [
    ...(by === 'ranking' || by === 'fallback' ? [`by-${by}`] : []),
    ...(valid.some((seat) => seat.count > 1) ? ['redispatched-ballot'] : []),
    // an expected seat still out after its re-dispatch: fewer lenses than the panel has, whichever seat it is
    ...(invalid.length ? ['short-panel'] : []),
    // one seat's blocking-ac mark, cited or not, took an option out by the letter rule
    ...(!letter && table.some((row) => row.removed.some((why) => why.startsWith('letter condition (a)'))) ? ['letter-rule-removal'] : []),
    ...(frame.v > 1 ? ['reframed'] : []),
    ...(voided.length ? ['voided-veto'] : []),
    ...(misframed.length ? ['misframed'] : []),
    ...(valid.some(({ vote }) => entryOf(vote, picked.option).flags.includes('preference')) ? ['preference'] : []),
    // only the fidelity seat's conditions are carried: a limit another seat put on the winner would vanish unasked
    ...(valid.some(({ seat, vote }) => seat !== 'fidelity' && entryOf(vote, picked.option).conditions.length > 0) ? ['seat-conditions'] : []),
    ...(valid.some(({ vote }) => !vote.settled_by.length) ? ['unsettled'] : []),
    ...(expectedSeats(trigger).includes('progress') && !reproducedOk(progress?.reproduced) ? ['not-reproduced'] : []),
  ];
  return verdict('adopt', by, {
    ...facts,
    option: picked.option,
    by,
    conditions: fidelity ? entryOf(fidelity, picked.option).conditions : [],
    ask_at_r3: ask.length > 0,
    ask_reasons: ask,
    dissent: dissentOf(picked.option),
  });
};

const LENS = {
  fidelity: [
    'Does each option keep what the user asked for? Hold every option against prompt.md and the sealed contract (definition-of-done.md, requirements.md, map.md Destination and Out of scope), never against what is convenient for the run.',
    '- `intent` on every option: `preserved` only when you can cite the sealed text the option still satisfies, else `not-preserved`.',
    "- An option that changes a blocking AC (letter, threshold, verify command, gate, obligation or consumer set) is a re-read of that AC's LETTER: list the AC ids in `touches_blocking_ac` and rule it. `letter_cond_a` is `met` only when the forcing measurement shows the letter fails for a cause outside this run's changed bytes, or the letter is self-contradictory or unsatisfiable per goal-auditor/sat.md; cite it in `cond_a_evidence`, and a `met` without it does not count; in every other case, also when no option touches a blocking AC, `not-met`. The letter may bend, the intent may not: lowering a blocking AC's intent is class S, key `ac-intent`.",
    '- `fix`: when you mark a re-read not-preserved and you know a reading you would mark preserved, write that reading verbatim; else leave it out.',
    '- `conditions`: the limits under which an option stays inside intent. The ruling quotes yours verbatim, so write each as one whole sentence.',
  ],
  risk: [
    'What does each option do beyond the bytes it edits? Test the stop and every option against each veto key below, one by one: where the effect lands, what it costs, whether reverting named paths undoes it, whether it moves scope, a blocking AC, a gate, a cap or a grader role.',
    '- A veto needs its key, its effect and its evidence. A worry you cannot cite belongs in your reasoning, not in a class.',
    '- A frame of two options is often a false binary: an in-scope way forward the frame lacks goes in `missing`.',
    '- `intent` is the fidelity seat\'s field: write `n/a`.',
  ],
  progress: [
    'Which option gets the stage moving with the least rework, inside the sealed plan and design?',
    '- First reproduce the stop: read the line the question quotes, or re-run the command that failed only when it is local and repeatable (no push, deploy, host or service change, spend or remote write; else read its recorded output), and record it in `reproduced` as `{ "cmd": "<command>", "rc": <exit code> }` or `{ "read": "<path:line>" }`. A vote without it still counts, and the user is then asked about the adoption at ratification.',
    '- Rank by what the next relaunch can do with the files, tools and tasks the plan already names. An option that needs a new task, a new owner or a file no task owns: say so in your reasoning and rank it lower.',
    '- `intent` is the fidelity seat\'s field: write `n/a`. A veto you can cite is still yours to cast.',
  ],
};

// only the fidelity seat's conditions reach the ruling: the other seats are told where a limit of theirs goes
const OTHER_CONDITIONS = "`conditions`: leave `[]`. Only the fidelity seat's conditions reach the ruling; a limit you need is a cited veto, or goes in your reasoning.";
const CONDITIONS = { fidelity: '`conditions`: limits the option must keep, verbatim sentences.', risk: OTHER_CONDITIONS, progress: OTHER_CONDITIONS };

// the vote block a seat fills in. every value it must decide is a <placeholder>: a block left as printed fails
// validation instead of passing as a vote
const voteTemplate = (manifest, frame, seat) => JSON.stringify({
  seat,
  decision: manifest.decision,
  frame: frame.v,
  frame_ok: true,
  misframed: '',
  stop: { class: '<D|H|S>' },
  options: frame.options.map((id) => ({ id, class: '<D|H|S>', intent: seat === 'fidelity' ? '<preserved|not-preserved>' : 'n/a', touches_blocking_ac: [], conditions: [], flags: [] })),
  ranking: ['<every option id once, best first>'],
  missing: [],
  prefer_missing: false,
  settled_by: ['<path:line>'],
  ...(seat === 'fidelity' ? { letter_cond_a: '<met|not-met>', cond_a_evidence: '<path:line or command>', fix: '' } : {}),
  ...(seat === 'progress' ? { reproduced: { cmd: '<command>', rc: 0 } } : {}),
}, null, 2);

// one seat's whole dispatch prompt: { text }, or { error } when the manifest does not seat it. again carries the
// reason of a redispatch verdict, handed to the fresh seat
export const seatPrompt = (manifest, seat, again = null) => {
  const errors = checkManifest(manifest);
  if (errors.length) return { error: `malformed manifest: ${errors.join('; ')}` };
  const { decision, trigger, session } = manifest;
  if (!expectedSeats(trigger).includes(seat)) return { error: `no ${seat} seat: ${trigger} seats ${expectedSeats(trigger).join(', ')}` };
  const { frame, ballots } = planOf(manifest);
  const { entry } = ballots.find((ballot) => ballot.seat === seat);
  if (!entry) return { error: `no ballot entry for the ${seat} seat at frame ${frame.v}: append it to the manifest before the dispatch` };
  const letter = trigger === 'letter-reread';
  const folders = SEAT_ORDER.map((name) => `${SEATS[name].dir}/`).join(', ');
  const text = [
    `Phase: panel (prompt-carried — adoption-brief ${seat} seat)`,
    '',
    `You hold the ${seat} seat of a decision panel in an unattended /team-kit-run: no one answers a question mid-run.`,
    letter
      ? "You sit alone. This is a veto check on a re-read of a blocking AC's letter, not a consensus: your vote block decides whether the re-read may be adopted, and `decision-panel.mjs reduce` applies it by a fixed rule."
      : 'Three blind seats (fidelity, risk, progress) vote on one closed option list, each from its own lens, and `decision-panel.mjs reduce` combines the votes by a fixed rule. You do not pick the winner and you do not see the other votes.',
    'If you wrote the blocked report, the triage record or any work of the stage under decision, you cannot hold a seat: say so and end STATUS: BLOCKED.',
    '',
    `Decision: ${decision} · trigger: ${trigger} · frame: ${frame.v}${letter ? ` (reading ${frame.v} of at most ${maxFrames(trigger)})` : ''}`,
    `Session: ${resolve(session)} — a bare file name in this prompt is under it.`,
    ...(frame.v > 1 && !letter ? ['This frame adds the options the seats of frame 1 found missing. Vote on this frame alone.'] : []),
    ...(again ? [`This is a re-dispatch: the earlier ${seat} record was not counted (${again.reason}: ${again.detail}). Do not read it; write a complete record of your own.`] : []),
    '',
    '## Read',
    `- The frame, quotes only: the question and the closed option list ${frame.options.join(', ')}: ${inSession(session, frame.path)}`,
    '- The read-set:',
    ...manifest.readset.map((path) => `  - ${inSession(session, path)}`),
    '- The sealed contract under the session, also when the read-set omits it: prompt.md, definition-of-done.md, requirements.md, map.md, goal-auditor/sat.md.',
    '- Optional: team-knowledge, research-store, ccc. Name an unavailable source in your record and go on; it is never a blocker.',
    `Never read another panel record of this decision (\`panel-${decision}-*.md\` under ${folders}; only the one under Write is yours) or a \`verdict-*.json\` beside the frame: the seats vote blind. Never edit source, a contract file, the frame or the manifest.`,
    '',
    '## Write',
    `One file, write-once: ${inSession(session, entry.path)}`,
    'Your reasoning first, short, with its citations (path:line, or the command you ran and its exit code). Then a line `## Vote` followed by ONE fenced json block, the schema below. Then your STATUS line as the last non-empty line of the file; return the same line.',
    '',
    `## Lens: ${seat}`,
    ...LENS[seat],
    ...(letter ? ["- Every option of this frame is a re-read of a blocking AC's letter: rule `letter_cond_a` for the decision and `intent` for each option."] : []),
    '',
    '## Classes are facts',
    'Class the stop and every option by its EFFECT, never by the label the plan or an agent put on it.',
    "- H: the agent lacks the means (credential, account, biometric, physical act), or the plan names a person's judgement as the content.",
    "- S: the effect leaves the working tree (push, deploy, host or service change, remote-state mutation, external or production URL, authenticated session), costs money, cannot be undone by reverting named paths, changes map.md Destination or Out of scope, lowers a blocking AC's intent, is an INTEGRITY condition, or raises a cap / removes a grader role, HITL task or PARK row.",
    '- D: everything else.',
    'A class H or S entry is a veto. It counts only with all three of `key` (one veto key below), `effect` (the named command, path, URL, charge or human input) and `evidence` (path:line or command). An entry that lacks one is voided and recorded, and the rest of your vote stands. A complete veto stands alone: on an option it removes that option, on `stop` it parks the decision.',
    trigger === 'declared-gate'
      ? '`stop` classes what the gate reserves, by its effect and not by the plan\'s label; O1 is always "the run does what the gate reserves". Class O1 as you class `stop`: a cited H or S on either parks the gate.'
      : '`stop` classes the decision itself, apart from any one option: H when it needs a human\'s means or judgement whichever option is taken, S when every way forward has a class S effect; else D.',
    '',
    'Veto keys:',
    ...VETO_FACTS.map(([key, cls, test]) => `- \`${key}\` (${cls}): ${test}`),
    '',
    '## Vote schema',
    '```json',
    voteTemplate(manifest, frame, seat),
    '```',
    'Replace every `<placeholder>`; one left as printed makes the vote invalid or drops the field.',
    '- `frame_ok`: false when the frame misquotes its source, can be read two ways or poses a false choice; say why in `misframed`. You still class and rank every option.',
    '- `stop` and each option: `"class": "D"`, or `"class": "H"` / `"S"` with `"key"`, `"effect"`, `"evidence"`.',
    `- \`options\`: every frame option exactly once. \`touches_blocking_ac\`: the blocking AC ids the option changes, \`[]\` when none. ${CONDITIONS[seat]} \`flags\`: \`["preference"]\` when you rank it where you do by taste and the sealed text does not decide.`,
    '- `ranking`: every frame option exactly once, best first, the ones you vetoed included (the reducer drops them).',
    '- `missing`: options the frame lacks, each `{ "summary": "<the option, one sentence the next frame can quote>", "why": "<why it belongs>" }`. `prefer_missing`: true when you would take one of them over every listed option.',
    '- `settled_by`: the path:line citations that settle your first choice. Empty says nothing on record settles it, and the user is then asked at ratification.',
    'A vote that does not class and rank every frame option exactly once is invalid.',
    '',
    '## STATUS',
    'STATUS: CLEAN means the vote block is complete, whatever it says. A veto, a not-preserved and a dissent are finished votes and live in the vote block. BLOCKED / NEEDS_CONTEXT only when the seat could not assess. A goal question for the human is class H with its key, never a STATUS.',
  ].join('\n');
  return { text };
};

// verdict-1.json, verdict-2.json, … beside the manifest, read by name up to the first gap
const priorVerdicts = (dir) => {
  const verdicts = [];
  for (let n = 1; ; n += 1) {
    const text = readText(join(dir, `verdict-${n}.json`));
    if (text === null) return { verdicts };
    try {
      verdicts.push(JSON.parse(text));
    } catch {
      return { error: `verdict-${n}.json beside the manifest is not json` };
    }
  }
};

// a path with its symlinks resolved, or as written when nothing is there to resolve
const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};
// the manifest of a decision is one file: a copy elsewhere would start its own verdict numbering
const strayManifest = (manifest, path) => {
  const home = join('runtime', 'panel', manifest.decision, 'manifest.json');
  return real(path) === real(resolve(manifest.session, home)) ? null : `the manifest of ${manifest.decision} is <session>${home}: ${path} is another file`;
};

// a voided decision is parked for good: it takes no further prompt and no further verdict
const voidedDecision = (manifest) => (voidedOf(journalsRead(manifest.session)).has(manifest.decision) ? `decision ${manifest.decision} is voided: park the item` : null);

const loadManifest = (path) => {
  const text = readText(path);
  if (text === null) return { error: `manifest not found: ${path}` };
  try {
    return { manifest: JSON.parse(text), dir: dirname(resolve(path)) };
  } catch (error) {
    return { error: `malformed manifest: not json (${String(error.message).split('\n')[0]})` };
  }
};

export const promptCommand = (manifestPath, seat) => {
  const loaded = loadManifest(manifestPath);
  if (loaded.error) return fail(loaded.error);
  const errors = checkManifest(loaded.manifest);
  if (errors.length) return fail(`malformed manifest: ${errors.join('; ')}`);
  const stray = strayManifest(loaded.manifest, manifestPath);
  if (stray) return fail(stray);
  const gone = voidedDecision(loaded.manifest);
  if (gone) return fail(gone);
  const { frame, ballots } = planOf(loaded.manifest);
  const last = priorVerdicts(loaded.dir).verdicts?.at(-1);
  const again = last?.outcome === 'redispatch' && last.frame === frame.v ? last.seats?.find((item) => item.seat === seat) : null;
  // the fresh seat writes the record the redispatch verdict numbered, never over the one that was not counted
  const entry = ballots.find((ballot) => ballot.seat === seat)?.entry;
  if (again && entry && entry.k !== again.next_k) return fail(`the ${seat} seat is re-dispatched to record ${again.next_k}: append that ballot to the manifest before the dispatch (record ${entry.k} is write-once)`);
  const prompt = seatPrompt(loaded.manifest, seat, again ?? null);
  return prompt.error ? fail(prompt.error) : { code: EXIT.OK, out: [prompt.text] };
};

// only this script writes the journal: one line per verdict file reduce wrote, with the hash of the bytes as
// written, and one per voided decision
const JOURNAL = join('runtime', 'panel', 'journal.ndjson');
// every journal line goes to a copy beside the sessions too: a journal deleted or edited inside the session folder
// leaves the copy. kept where that observability folder exists; under team-session/ a write makes it, as the hooks do
const JOURNAL_COPY = join('..', '_observability', 'panel-journal.ndjson');
const journalsOf = (session) => {
  const copy = resolve(session, JOURNAL_COPY);
  return [
    { name: JOURNAL, path: resolve(session, JOURNAL), own: true, more: {} },
    ...(isDir(dirname(copy)) ? [{ name: JOURNAL_COPY, path: copy, own: false, more: { session: basename(resolve(session)) } }] : []),
  ];
};
// throws when a journal cannot take the line. with no line it writes nothing and proves each journal writable
const journalAppend = (session, line = null) => {
  if (basename(dirname(resolve(session))) === 'team-session') mkdirSync(dirname(resolve(session, JOURNAL_COPY)), { recursive: true });
  for (const { path, more } of journalsOf(session)) appendFileSync(path, line === null ? '' : `${JSON.stringify({ ...more, ...line })}\n`);
};
const unwritable = (error) => fail(`journal not writable (${String(error?.message ?? error).split('\n')[0]}): nothing written`);

// hashes are taken over the bytes read, keyed by the path as the manifest writes it: the frame first, then every
// ballot of the frame in seat precedence, a seat's oldest first. append is the journal writer: a test passes one
// that fails
export const reduceCommand = (manifestPath, append = journalAppend) => {
  const loaded = loadManifest(manifestPath);
  if (loaded.error) return fail(loaded.error);
  const { manifest, dir } = loaded;
  const errors = checkManifest(manifest);
  if (errors.length) return fail(`malformed manifest: ${errors.join('; ')}`);
  const stray = strayManifest(manifest, manifestPath);
  if (stray) return fail(stray);
  const gone = voidedDecision(manifest);
  if (gone) return fail(gone);
  const { verdicts: prior, error } = priorVerdicts(dir);
  if (error) return fail(error);
  const { frame, ballots } = planOf(manifest);
  const frameBytes = readBytes(inSession(manifest.session, frame.path));
  if (frameBytes === null) return fail(`frame not found: ${frame.path}`);
  const hashes = { [frame.path]: sha256(frameBytes) };
  const records = {};
  for (const ballot of castOf(ballots)) {
    const bytes = readBytes(inSession(manifest.session, ballot.path));
    if (bytes === null) continue;
    records[ballot.path] = bytes.toString('utf8');
    hashes[ballot.path] = sha256(bytes);
  }
  const result = reduce(manifest, records, prior);
  if (result.error) return fail(result.error);
  const n = prior.length + 1;
  const path = join(dir, `verdict-${n}.json`);
  const body = JSON.stringify({ ...result.verdict, hashes }, null, 2);
  // a verdict the journal cannot record would be terminal and unrecorded: the journal is proven writable first,
  // and a verdict whose line still fails to land is taken back
  try {
    append(manifest.session);
  } catch (error) {
    return unwritable(error);
  }
  // wx: a verdict is written once, a second writer of the same number fails instead of replacing it
  writeFileSync(path, `${body}\n`, { flag: 'wx' });
  // a verdict deleted and reduced again leaves two journal lines for one number
  try {
    append(manifest.session, { ts: new Date().toISOString(), decision: manifest.decision, n, outcome: result.verdict.outcome, sha256: sha256(`${body}\n`) });
  } catch (error) {
    rmSync(path, { force: true });
    return unwritable(error);
  }
  return { code: EXIT.OK, out: [body], err: [`verdict written: ${path}`] };
};

const MARKER = /(?<![\w-])adoption: (\S+) streak (\d+)/g;
// a sentence may end on the path: the period after .json is no part of it, while .json.bak and .jsonl are other files
const PANEL = /(?<![\w-])panel: `?([^\s`|]+?\.json)(?!\w|\.\w)/g;
// a card anchor as a ledger row writes it, bare or from the session; a path into another folder is another store
const CARD_LINK = /(?<![\w/.-])(?:\$S\/|<session>\/?|\.\/)?afk-adoptions\.md#a-([1-9]\d*)-([a-z0-9]+(?:-[a-z0-9]+)*)/g;
// an adoption as afk.md §Record states it in a ledger row; bold, italics and a code span around it are layout
const ADOPTED = /UNRATIFIED\s*\(afk\b/;
const isHeading = (line) => /^#{1,6} /.test(line);
const isTableRow = (line) => line.trimStart().startsWith('|');
const isBullet = (line) => /^\s*(?:[-*+]|\d+[.)])\s/.test(line);
// the ledger row a marker sits in: its table line; else the whole section when the nearest heading above names a
// PD-n; else its list item or paragraph
const rowOf = (lines, at) => {
  if (isTableRow(lines[at])) return lines[at];
  const head = lines.slice(0, at + 1).findLastIndex(isHeading);
  if (head >= 0 && /\bPD-\d+\b/.test(lines[head])) {
    const level = lines[head].match(/^#+/)[0].length;
    const end = lines.findIndex((line, i) => i > head && isHeading(line) && line.match(/^#+/)[0].length <= level);
    return lines.slice(head, end < 0 ? lines.length : end).join('\n');
  }
  const open = (line) => line.trim() && !isHeading(line) && !isTableRow(line);
  let start = at;
  while (start > 0 && !isBullet(lines[start]) && open(lines[start - 1])) start -= 1;
  let end = at + 1;
  while (end < lines.length && open(lines[end]) && !isBullet(lines[end])) end += 1;
  return lines.slice(start, end).join('\n');
};
// quote markers, code spans, bold and line wrapping are layout: a condition quoted through them is still quoted
const flat = (text) => text.replace(/^\s*>\s?/gm, '').replace(/\\\|/g, '|').replace(/[`*]/g, '').replace(/\s+/g, ' ').trim();

// the file a row cites: the path as ledgers write it, from $S or <session>, absolute or relative to the session
const citedPath = (session, cited) => inSession(session, cited.replace(/^(?:\$S\/|<session>\/?)/, ''));

// a verdict is derived state: no problem when reduce gives it again for the manifest beside it, the ballots that
// manifest names and the verdicts numbered before it. a manifest that names another session came in with a copied
// decision folder
const underived = (session, dir, n, verdict, cited) => {
  const off = [`panel verdict ${cited} is not what reduce gives for the manifest beside it`];
  const loaded = loadManifest(join(dir, 'manifest.json'));
  const { verdicts } = priorVerdicts(dir);
  if (loaded.error || checkManifest(loaded.manifest).length || !verdicts || verdicts.length < n) return off;
  if (real(loaded.manifest.session) !== real(session)) return [`panel verdict ${cited}: the manifest beside it is of another session`];
  const records = {};
  for (const ballot of castOf(planOf(loaded.manifest).ballots)) {
    const text = readText(inSession(session, ballot.path));
    if (text !== null) records[ballot.path] = text;
  }
  const again = reduce(loaded.manifest, records, verdicts.slice(0, n - 1));
  const body = Object.fromEntries(Object.entries(verdict).filter(([key]) => key !== 'hashes'));
  return !again.error && JSON.stringify(again.verdict) === JSON.stringify(body) ? [] : off;
};

// the marker a brief-adopted row carries, by the trigger of its verdict
const markerForm = (trigger) => (trigger === 'failed-triage' ? 'adoption: <stageKey> streak <k>' : (trigger === 'declared-gate' ? 'adoption: gate-{slug} streak 1' : 'adoption: PD-{n} streak 1'));

// the voided decision whose folder a cited verdict sits in, or null
const voidedAt = (session, at, voided) => {
  const decision = basename(dirname(at));
  return voided.has(decision) && real(dirname(at)) === real(resolve(session, 'runtime', 'panel', decision)) ? decision : null;
};

// what is wrong with one cited verdict, or a one-line summary of a sound one, whoever cites it: its decision is not
// voided, it adopts, its hashed files are unchanged, it sits in its decision's folder and is what reduce gives
// again. namedBy gives the decision the citer names for it: a marker row names one, a card names none
const checkVerdict = (session, cited, voided, namedBy = null) => {
  const at = citedPath(session, cited);
  const gone = voidedAt(session, at, voided);
  if (gone) return { problems: [`panel verdict ${cited} is of the voided decision ${gone}: a voided decision backs no adoption; park the item`] };
  const text = readText(at);
  if (text === null) return { problems: [`panel verdict not found: ${cited}`] };
  let verdict;
  try {
    verdict = JSON.parse(text);
  } catch {
    return { problems: [`panel verdict is not json: ${cited}`] };
  }
  if (!isObject(verdict) || verdict.outcome !== 'adopt') return { problems: [`panel verdict ${cited} is ${verdict?.outcome ?? 'unreadable'}, not adopt: no adopt verdict parks`] };
  const hashes = isObject(verdict.hashes) ? Object.entries(verdict.hashes) : [];
  const problems = hashes.length ? [] : [`panel verdict ${cited} carries no hashes`];
  for (const [path, hash] of hashes) {
    const bytes = readBytes(inSession(session, path));
    if (bytes === null) problems.push(`${path} is gone since the verdict hashed it (${cited})`);
    else if (sha256(bytes) !== hash) problems.push(`${path} changed since the verdict hashed it (${cited})`);
  }
  const n = Number(/(?:^|\/)verdict-([1-9]\d*)\.json$/.exec(at)?.[1] ?? 0);
  const decision = typeof verdict.decision === 'string' ? verdict.decision : '{decisionId}';
  const named = namedBy ? namedBy(verdict) : decision;
  if (!n || real(dirname(at)) !== real(resolve(session, 'runtime', 'panel', decision))) problems.push(`panel verdict ${cited} is not <session>${join('runtime', 'panel', decision, 'verdict-{n}.json')}`);
  else if (decision !== named) problems.push(`panel verdict ${cited} decides ${decision}, the marker names ${named}`);
  else if (!problems.length) problems.push(...underived(session, dirname(at), n, verdict, cited));
  return { problems, verdict, summary: `${cited} adopts ${verdict.option} by ${verdict.by}, ${hashes.length} hashes match` };
};

// one verdict as a marker row cites it: it also decides what the marker names, and the row quotes its conditions
const citedVerdict = (session, cited, row, stage, streak, voided) => {
  // the decision the marker names: a failed-triage verdict is marked by its stage streak, every other trigger by
  // its decision id at streak 1, so the marker of a stage streak cites only that streak's own verdict
  const result = checkVerdict(session, cited, voided, (verdict) => (verdict.trigger === 'failed-triage' ? `${stage}-s${streak}` : (streak === '1' ? stage : `${stage} streak ${streak}`)));
  const conditions = Array.isArray(result.verdict?.conditions) ? result.verdict.conditions : [];
  const unquoted = conditions.filter((condition) => !flat(row).includes(flat(String(condition))));
  return { ...result, problems: [...result.problems, ...unquoted.map((condition) => `the row does not quote the verdict's condition verbatim: "${String(condition).slice(0, 80)}" (${cited})`)] };
};

// a verdict cited by a row without the marker: null when it adopts nothing, else what is wrong with the row. a
// park row may cite the verdict of a voided decision, whatever that verdict says
const unmarked = (session, cited, voided) => {
  const at = citedPath(session, cited);
  const text = readText(at);
  if (text === null) return `panel verdict not found: ${cited}`;
  try {
    const verdict = JSON.parse(text);
    return verdict?.outcome === 'adopt' && !voidedAt(session, at, voided) ? `the row cites the adopt verdict ${cited} and carries no "${markerForm(verdict.trigger)}" marker` : null;
  } catch {
    return `panel verdict is not json: ${cited}`;
  }
};

// a cited verdict as one resolved path: a row and a card that write the same file two ways cite one verdict
const citedAt = (session, cited) => real(citedPath(session, cited));
// the verdicts the marker rows of a ledger cite
const markedCites = (session, lines) => new Set(lines.flatMap((line, i) => (line.search(MARKER) < 0 ? [] : [...rowOf(lines, i).matchAll(PANEL)].map((m) => citedAt(session, m[1])))));

// the run adoptions made before the panel existed: session dir name → card names. a run-lane card listed here
// needs no Panel verdict; every other run-lane card does, in these sessions too
export const PRE_PANEL = Object.freeze({
  '20261210-property-bundle-pt3-s2b-uk': Object.freeze(['A-1 t29-strict-watermark', 'A-2 core-connection-resilience']),
  '20261208-casecraft-attorney-playtest': Object.freeze(['A-1 stack-identity-skips-refused-lines', 'A-2 l2-cell-reads-lane-cluster', 'A-3 a6-lane-hba-module-form', 'A-4 a7-informational', 'A-5 door-rrsync-on-patched-rsync', 'A-6 kit-diff-base-spans-both-commits', 'A-7 ac8-event-label-every-user-named']),
  '20261209-dnd35-e2e-playtest-s3': Object.freeze(['A-1 strict-gate-narrow', 'A-2 probe-seat-r1', 'A-3 r5-lineage-reexport', 'A-4 faults-letter', 'A-5 v-o4-pipe-form', 'A-6 v-o8-signature-leaves']),
});

const CARD_HEAD = /^## A-([1-9]\d*) ([a-z0-9]+(?:-[a-z0-9]+)*)[ \t]*$/;
// an h1 or h2 as markdown renders one, and one that starts like a card id
const TOP_HEAD = /^ {0,3}#{1,2}[ \t]/;
const NEAR_CARD = /^ {0,3}#{1,2}[ \t]+\W*A[-–]?\s?\d/i;
// the same start under an h3 or deeper, and as a text line a setext underline turns into a heading
const DEEP_CARD = /^ {0,3}#{3,6}[ \t]+\W*A[-–]?\s?\d/i;
const SETEXT_CARD = /^ {0,3}[*_`]*A[-–]?\s?\d/i;
const SETEXT_LINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const NO_FORM = ' — a card heading outside the form "## A-{k} {slug}": the store cannot be checked';
const CARD_TABLE = /^\|[ \t]*Field[ \t]*\|[ \t]*Value[ \t]*\|[ \t]*$/;
const CARD_FIELD = /^\|[ \t]*([^|]+?)[ \t]*\|(.*)\|[ \t]*$/;
const CARD_GATE = /^(?:team-kit-)?(create|run|resume)\b/i;
const CARD_PANEL = /^`?([^\s`|]+?verdict-[1-9]\d*\.json)`?\s+—\s+by\s+(unanimous|majority|ranking|fidelity|fallback)\b/;
// the fields that decide what a card owes: a second row of one would be a second reading of the card
const CARD_ONCE = ['Status', 'Gate', 'Written under it', 'Panel'];
// a code span, bold, italics or a leading slash around a cell's first word is layout
const plain = (value) => (value ?? '').replace(/^[\s*_`/]+/, '').replace(/^([A-Za-z0-9-]+)[*_`]+/, '$1');
// which lines sit in a fenced block, the fence lines included; open is the line of a fence the text never closes
const fencedLines = (lines) => {
  let mark = null;
  let at = 0;
  const fenced = lines.map((line, i) => {
    if (mark !== null) {
      if (closesFence(line, mark)) mark = null;
      return true;
    }
    const opener = FENCE_OPEN.exec(line)?.[1] ?? null;
    if (opener === null) return false;
    mark = opener;
    at = i + 1;
    return true;
  });
  return { fenced, open: mark === null ? null : at };
};

// the cards of <session>/afk-adoptions.md (afk.md §Record owns the form; no file, no cards). a card runs from its
// "## A-{k} {slug}" line to the next h1 or h2, and its fields are the rows of its | Field | Value | table. lane:
// create only when the Gate says create or resume and the adoption is not in the run's ledger: "Written under it"
// does not name build-state.md and no row of ledger (the lines of build-state.md) links the card; every other card
// is a run adoption (fail closed), legacy when the pre-panel list names it. why says what made a card with no run
// gate a run adoption. closed: parked when the Status says PARKED (the adoption was taken back), ratified when it says RATIFIED
// (user, …) beside a Ratified row. panel is null without a Panel field, and cited is null when the field is outside
// its form. faults are the lines of what makes the store unreadable, and of each h2 that is no card heading
const cardsOf = (session, ledger = []) => {
  const lines = (readText(join(session, 'afk-adoptions.md')) ?? '').split(/\r?\n/);
  const { fenced, open } = fencedLines(lines);
  const tops = lines.flatMap((line, i) => (!fenced[i] && TOP_HEAD.test(line) ? [i] : []));
  const listed = Object.hasOwn(PRE_PANEL, basename(session)) ? PRE_PANEL[basename(session)] : [];
  const linked = new Set(ledger.flatMap((line) => [...line.matchAll(CARD_LINK)].map((link) => `A-${link[1]} ${link[2]}`)));
  const cards = [];
  const fault = (line, why) => ({ line, text: `FAIL: afk-adoptions.md:${line}${why}` });
  // a card after a fence left open is code to markdown and unread here
  const faults = open === null ? [] : [fault(open, ' — a code fence left open: the store cannot be checked')];
  // a card markdown renders and no rule below reads: an h3 or deeper heading over a field table (an amendment
  // block inside a card has none), and a setext heading
  for (const [i, line] of lines.entries()) {
    if (fenced[i]) continue;
    const deep = DEEP_CARD.test(line) && CARD_TABLE.test(lines.slice(i + 1).find((later) => later.trim()) ?? '');
    if (deep || (SETEXT_CARD.test(line) && SETEXT_LINE.test(lines[i + 1] ?? ''))) faults.push(fault(i + 1, NO_FORM));
  }
  let ordered = true;
  for (const [t, at] of tops.entries()) {
    const head = CARD_HEAD.exec(lines[at]);
    if (!head) {
      // bold, a code span, another case, an h1 or a missing hyphen is layout: such a heading is still a card, one
      // that cannot be read
      if (NEAR_CARD.test(lines[at])) faults.push(fault(at + 1, NO_FORM));
      else if (/^ {0,3}##[ \t]/.test(lines[at])) faults.push({ line: at + 1, text: `WARN: afk-adoptions.md:${at + 1} is an h2 that is no card heading "## A-{k} {slug}" — not checked` });
      continue;
    }
    const name = `A-${head[1]} ${head[2]}`;
    const end = tops[t + 1] ?? lines.length;
    const table = lines.findIndex((line, i) => i > at && i < end && !fenced[i] && CARD_TABLE.test(line));
    const fields = new Map();
    for (let i = table + 2; table >= 0 && i < end && isTableRow(lines[i]); i += 1) {
      const row = CARD_FIELD.exec(lines[i]);
      if (!row) continue;
      if (!fields.has(row[1])) fields.set(row[1], { value: row[2].trim(), line: i + 1 });
      else if (CARD_ONCE.includes(row[1])) faults.push(fault(i + 1, ` ${name} — a second "${row[1]}" row: the card cannot be checked`));
    }
    // the store is append-only and numbered: a card under a name already taken, or out of turn, is not the card
    // the ledger and the pre-panel list name
    const twin = cards.find((other) => other.name === name);
    if (twin) faults.push(fault(at + 1, ` ${name} — a second card of this name (the first is afk-adoptions.md:${twin.line}): one card per adoption`));
    else if (ordered && Number(head[1]) !== cards.length + 1) faults.push(fault(at + 1, ` ${name} — card ${cards.length + 1} of the store: the ids run A-1, A-2, … in order`));
    ordered &&= Number(head[1]) === cards.length + 1;
    const gate = CARD_GATE.exec(plain(fields.get('Gate')?.value))?.[1].toLowerCase() ?? null;
    const written = /build-state\.md/i.test(fields.get('Written under it')?.value ?? '');
    const create = (gate === 'create' || gate === 'resume') && !written && !linked.has(name);
    const why = gate === null ? 'its Gate names no lane' : (written ? 'its "Written under it" names build-state.md' : 'a row of build-state.md links the card');
    const status = plain(fields.get('Status')?.value);
    const panel = fields.get('Panel');
    cards.push({
      name,
      line: at + 1,
      lane: create ? 'create' : (listed.includes(name) ? 'legacy' : 'run'),
      why: create || gate === 'run' ? '' : ` (${why}: read as a run adoption)`,
      closed: /^PARKED\b/.test(status) ? 'parked' : (/^RATIFIED \(user\b/.test(status) && filled(fields.get('Ratified')?.value) ? 'ratified' : null),
      panel: panel ? { line: panel.line, cited: CARD_PANEL.exec(panel.value)?.[1] ?? null } : null,
    });
  }
  return { cards, faults };
};

// one line per run-lane card that owes a Panel verdict: OK, or FAIL with what the card lacks. its verdict takes
// the checks a marker row's verdict takes, a marker row cites it too, and no other card names it. a parked card is
// no adoption and a card the user ratified rests on the user: neither is checked, and one that stands without a
// verdict is named
const cardLines = (session, cards, faults, marked, voided) => {
  const where = (card) => citedAt(session, card.panel.cited);
  const items = faults.map(({ line, text }) => ({ line, out: [text] }));
  for (const card of cards) {
    const name = `afk-adoptions.md:${card.line} ${card.name}`;
    if (card.closed) {
      if (card.closed === 'parked') items.push({ line: card.line, out: [`WARN: ${name} — Status PARKED: no adoption — not checked`] });
      else if (!card.panel?.cited) items.push({ line: card.line, out: [`WARN: ${name} — ratified by the user with no Panel verdict — not checked`] });
      continue;
    }
    if (!card.panel?.cited) {
      items.push({ line: card.line, out: [card.panel ? `FAIL: afk-adoptions.md:${card.panel.line} ${card.name} — the Panel field is outside the form "<verdict path> — by <by>": the card names no Panel verdict that can be checked` : `FAIL: ${name} — the card names no Panel verdict: an adoption rests on a panel verdict; cite it, or park the item${card.why}`] });
      continue;
    }
    const { cited } = card.panel;
    const result = checkVerdict(session, cited, voided);
    const twins = cards.filter((other) => other !== card && other.closed !== 'parked' && other.panel?.cited && where(other) === where(card));
    const marker = result.verdict ? `"${markerForm(result.verdict.trigger)}"` : 'the adoption marker';
    const problems = [
      ...result.problems,
      ...(marked.has(where(card)) ? [] : [`no marker row of build-state.md cites ${cited}: the adoption's PD-n row carries ${marker} and "panel: <verdict path>"`]),
      ...(twins.length ? [`${cited} is also the Panel verdict of ${twins.map((other) => other.name).join(', ')}: one verdict backs one adoption`] : []),
    ];
    items.push({ line: card.line, out: problems.length ? problems.map((problem) => `FAIL: ${name} — ${problem}`) : [`OK: ${name} — ${result.summary}`] });
  }
  return items.sort((a, b) => a.line - b.line).flatMap((item) => item.out);
};

// the verdict files under <session>/runtime/panel/ by a directory scan, per decision folder and in number order:
// check and the tally read what is on disk, where reduce reads by name up to the first gap
const verdictsOnDisk = (session) => {
  const root = join(session, 'runtime', 'panel');
  return listDir(root).filter((name) => isDir(join(root, name))).sort().map((decision) => ({
    decision,
    numbers: listDir(join(root, decision)).map((name) => Number(/^verdict-([1-9]\d*)\.json$/.exec(name)?.[1] ?? 0)).filter(Boolean).sort((a, b) => a - b),
  }));
};

const isVoid = (entry) => entry?.outcome === 'void';
// the lines of a journal that say something: entry is null for one that is no journal entry
const journalOf = (path) => (readText(path) ?? '').split(/\r?\n/).flatMap((text, i) => {
  if (!text.trim()) return [];
  try {
    const entry = JSON.parse(text);
    return [{ line: i + 1, entry: isObject(entry) && typeof entry.decision === 'string' && (isVoid(entry) || (positive(entry.n) && typeof entry.sha256 === 'string')) ? entry : null }];
  } catch {
    return [{ line: i + 1, entry: null }];
  }
});
// the session's own journal, then its lines of the copy beside the sessions: there a line that names another
// session, or none, is not this session's
const journalsRead = (session) => journalsOf(session).map(({ name, path, own, more }) => ({ name, own, lines: journalOf(path).filter(({ entry }) => own || entry?.session === more.session) }));
// the decisions a journal line voids
const voidedOf = (journals) => new Set(journals.flatMap(({ lines }) => lines.filter(({ entry }) => isVoid(entry)).map(({ entry }) => entry.decision)));

// every verdict file on disk is the one reduce wrote, once: the journal holds one line for it, with its hash. the
// copy beside the sessions speaks where the session's own journal names no fault: a line taken out of the journal,
// or a journal deleted with its verdict, is still on record there. a voided decision is read past
const journalLines = (session, journals, voided) => {
  const disk = verdictsOnDisk(session).filter(({ decision }) => !voided.has(decision));
  const out = [];
  for (const { decision, numbers } of disk) {
    const gap = numbers.findIndex((n, i) => n !== i + 1);
    for (const [i, n] of numbers.entries()) {
      const name = join('runtime', 'panel', decision, `verdict-${n}.json`);
      const hash = sha256(readBytes(join(session, name)) ?? '');
      if (gap >= 0 && i >= gap) out.push(`FAIL: ${name} — past a numbering gap (no verdict-${gap + 1}.json): reduce numbers the verdicts of a decision from 1 and reads none past a gap`);
      for (const journal of journals) {
        const wrote = journal.lines.filter(({ entry }) => entry?.decision === decision && entry.n === n);
        const faults = [
          ...(!wrote.length && journal.own ? [`not in the journal (${journal.name}): reduce records every verdict it writes`] : []),
          ...(wrote.length > 1 ? [`written ${wrote.length === 2 ? 'twice' : `${wrote.length} times`} (${journal.name}:${wrote.map(({ line }) => line).join(', :')}): a verdict is written once`] : []),
          ...(wrote.length === 1 && wrote[0].entry.sha256 !== hash ? [`changed since the journal recorded it (${journal.name}:${wrote[0].line})`] : []),
        ];
        if (!faults.length) continue;
        out.push(`FAIL: ${name} — ${faults[0]}`);
        break;
      }
    }
  }
  const gone = new Set();
  for (const journal of journals) {
    for (const { line, entry } of journal.lines) {
      if (!entry) out.push(`FAIL: ${journal.name}:${line} — not a json line of the form { ts, decision, n, outcome, sha256 }: only decision-panel.mjs writes the journal`);
      if (!entry || isVoid(entry) || voided.has(entry.decision) || disk.some(({ decision, numbers }) => decision === entry.decision && numbers.includes(entry.n))) continue;
      const name = join('runtime', 'panel', entry.decision, `verdict-${entry.n}.json`);
      if (journal.own || !gone.has(name)) out.push(`FAIL: ${journal.name}:${line} — ${name} is gone: the journal recorded it`);
      gone.add(name);
    }
  }
  return out;
};

// read-only. one line per adoption row, per run-lane card and per journal fault: OK, or FAIL with what it lacks
export const checkSession = (sessionDir) => {
  if (typeof sessionDir !== 'string' || !isAbsolute(sessionDir)) return usage('session dir must be an absolute path');
  if (!isDir(sessionDir)) return usage(`session dir not found: ${sessionDir}`);
  const session = resolve(sessionDir);
  const ledger = readText(join(session, 'build-state.md'));
  if (ledger === null) return { code: EXIT.FAIL, out: ['FAIL: build-state.md not found — the adoption rows live in its Orchestrator rulings'] };
  const lines = ledger.split(/\r?\n/);
  const journals = journalsRead(session);
  const voided = voidedOf(journals);
  const { cards, faults } = cardsOf(session, lines);
  // a create-lane card and a card of the pre-panel list owe no panel verdict
  const run = cards.filter((card) => card.lane === 'run');
  // a ratified card still answers its marker row; a parked one is no adoption
  const carded = new Set(run.flatMap((card) => (card.closed !== 'parked' && card.panel?.cited ? [citedAt(session, card.panel.cited)] : [])));
  // every marker, with the row it sits in and what is wrong with that row as the adoption's own
  const marks = lines.flatMap((line, i) => [...line.matchAll(MARKER)].map(([marker, stage, streak]) => {
    const row = rowOf(lines, i);
    const cited = [...new Set([...row.matchAll(PANEL)].map((m) => m[1]))];
    const results = cited.map((path) => citedVerdict(session, path, row, stage, streak, voided));
    // the final message is built from cards: the verdict a row adopts on is the Panel verdict of a run-lane card
    const uncarded = cited.filter((path) => !carded.has(citedAt(session, path)));
    return { at: i, marker, cited, results, problems: [...results.flatMap((result) => result.problems), ...uncarded.map((path) => `no run-lane card of afk-adoptions.md cites ${path} in its Panel field: the final message is built from cards`)] };
  }));
  // one adoption, one row. a marker written again (a timeline line, a park row that quotes it) refers to the sound
  // row of that marker when it cites nothing else; and where no row of a marker cites, the first one answers
  const refers = (mark) => {
    const peers = marks.filter((other) => other !== mark && other.marker === mark.marker);
    if (!mark.cited.length) return peers.some((peer) => peer.cited.length || peer.at < mark.at);
    const backed = new Set(peers.filter((peer) => peer.cited.length && !peer.problems.length).flatMap((peer) => peer.cited.map((path) => citedAt(session, path))));
    return mark.problems.length > 0 && mark.cited.every((path) => backed.has(citedAt(session, path)));
  };
  const out = [];
  const dangling = new Set();
  const bare = new Set();
  for (const [i, line] of lines.entries()) {
    const own = marks.filter((mark) => mark.at === i);
    // a marker nearly in form (bold, another case, a stage key with a space) is an adoption row that cannot be checked
    const near = !own.length && /(?<![\w-])adoption:\s*[^;·|]{0,80}?\bstreak\s+\d+/i.test(line.replace(/[*`]/g, ''));
    // prose such as "authorization at adoption: …" is no marker; it is named, never failed
    const loose = [...line.matchAll(/(?<![\w-])adoption:/g)].length - own.length;
    if (near) out.push(`FAIL: build-state.md:${i + 1} — an adoption marker outside the form "adoption: <stageKey> streak <k>": the row cannot be checked`);
    else if (loose > 0) out.push(`WARN: build-state.md:${i + 1} says "adoption:" outside the marker form "adoption: <stageKey> streak <k>" — not checked`);
    for (const mark of own.filter((item) => !refers(item))) {
      const name = `build-state.md:${i + 1} ${mark.marker}`;
      if (!mark.cited.length) out.push(`FAIL: ${name} — the row names no "panel: <verdict path>" — an adoption rests on a panel verdict: cite it, or park the item`);
      for (const problem of mark.problems) out.push(`FAIL: ${name} — ${problem}`);
      if (mark.cited.length && !mark.problems.length) out.push(`OK: ${name} — ${mark.results.map((result) => result.summary).join('; ')}`);
    }
    // a row with no marker that cites a verdict: the citation must resolve, and one that adopts needs the marker,
    // since nothing else brings the row under this check
    for (const cited of new Set([...line.matchAll(PANEL)].map((m) => m[1]))) {
      if (rowOf(lines, i).search(MARKER) >= 0) continue;
      const problem = unmarked(session, cited, voided);
      if (problem) out.push(`FAIL: build-state.md:${i + 1} — ${problem}`);
    }
    // a row that links a card the store does not hold: the adoption it records has no card the reader took
    for (const [link, k, slug] of line.matchAll(CARD_LINK)) {
      const name = `A-${k} ${slug}`;
      if (dangling.has(name) || cards.some((card) => card.name === name)) continue;
      dangling.add(name);
      out.push(`FAIL: build-state.md:${i + 1} — ${link} names no card of afk-adoptions.md: write the card, or link another effort's card by its path (team-session/<effort>/…)`);
    }
    // a row that says it adopted and comes under no rule above: no marker brings its verdict in, no link its card
    const row = ADOPTED.test(line.replace(/[*_`]/g, '')) ? rowOf(lines, i) : null;
    if (row !== null && !bare.has(row) && row.search(MARKER) < 0 && row.search(CARD_LINK) < 0) {
      bare.add(row);
      out.push(`FAIL: build-state.md:${i + 1} — the row records an adoption with no marker and no card: an adoption rests on a panel verdict; record its card and marker, or park the item`);
    }
  }
  out.push(...cardLines(session, run, faults, markedCites(session, lines), voided), ...journalLines(session, journals, voided));
  if (!marks.length && !out.some((item) => item.startsWith('FAIL: '))) out.push('OK: build-state.md carries no adoption row');
  return { code: out.some((item) => item.startsWith('FAIL: ')) ? EXIT.FAIL : EXIT.OK, out };
};

const TALLY_COUNTS = ['decisions', 'adopt', 'park', 'open', 'redispatch', 'reframe', 'ask_at_r3', 'uncited_adopt', 'voided'];
// what the panel did in a session, for the audit record. read-only, and a file that does not parse is not counted.
// adopt, park, redispatch and reframe count verdict files; open is a decision folder with no adopt or park verdict;
// voided is the decisions a journal line voids, whose verdict files still count; cards.run is the run-lane cards off
// the pre-panel list, a parked or ratified one included
export const tallySession = (sessionDir) => {
  const session = typeof sessionDir === 'string' && isAbsolute(sessionDir) ? resolve(sessionDir) : null;
  const ledger = session === null ? [] : (readText(join(session, 'build-state.md')) ?? '').split(/\r?\n/);
  const marked = session === null ? new Set() : markedCites(session, ledger);
  const decisions = (session === null ? [] : verdictsOnDisk(session)).map(({ decision, numbers }) => ({
    decision,
    verdicts: numbers.flatMap((n) => {
      const at = join(session, 'runtime', 'panel', decision, `verdict-${n}.json`);
      try {
        const verdict = JSON.parse(readText(at) ?? '');
        return isObject(verdict) ? [{ at, verdict }] : [];
      } catch {
        return [];
      }
    }),
  }));
  const verdicts = decisions.flatMap((decision) => decision.verdicts);
  const count = (outcome) => verdicts.filter(({ verdict }) => verdict.outcome === outcome).length;
  const adopts = verdicts.filter(({ verdict }) => verdict.outcome === 'adopt');
  const open = decisions.filter((decision) => !decision.verdicts.some(({ verdict }) => TERMINAL.includes(verdict.outcome)));
  const lanes = (session === null ? [] : cardsOf(session, ledger).cards).map((card) => card.lane);
  const voids = session === null ? [] : [...voidedOf(journalsRead(session))].sort();
  return {
    decisions: decisions.length,
    adopt: adopts.length,
    park: count('park'),
    open: open.length,
    redispatch: count('redispatch'),
    reframe: count('reframe'),
    ask_at_r3: adopts.filter(({ verdict }) => verdict.ask_at_r3 === true).length,
    uncited_adopt: adopts.filter(({ at }) => !marked.has(real(at))).length,
    voided: voids.length,
    cards: Object.fromEntries(['run', 'legacy', 'create'].map((lane) => [lane, lanes.filter((other) => other === lane).length])),
    parks: decisions.filter((decision) => decision.verdicts.some(({ verdict }) => verdict.outcome === 'park')).map(({ decision }) => decision),
    opens: open.map(({ decision }) => decision),
    voids,
  };
};

// counts is what tallySession gives
export const tallyLine = (counts) => [
  `TALLY: ${TALLY_COUNTS.map((key) => `${key}=${counts[key]}`).join(' ')}`,
  `cards=${Object.entries(counts.cards).map(([lane, n]) => `${lane}:${n}`).join(',')}`,
  `parks=${counts.parks.join(',') || 'none'}`,
  `opens=${counts.opens.join(',') || 'none'}`,
  `voids=${counts.voids.join(',') || 'none'}`,
].join(' ');

// a faulted decision is retired by parking it for good: the journal records that it backs no adoption, and check
// then reads past its journal faults and fails every row and card that still cites one of its verdicts
export const voidCommand = (sessionDir, decision) => {
  if (typeof sessionDir !== 'string' || !isAbsolute(sessionDir)) return usage('session dir must be an absolute path');
  if (!isDir(sessionDir)) return usage(`session dir not found: ${sessionDir}`);
  const session = resolve(sessionDir);
  if (typeof decision !== 'string' || !/^[A-Za-z0-9][\w.-]*$/.test(decision)) return fail('decision must be a file-name-safe id');
  const journals = journalsRead(session);
  const known = isDir(join(session, 'runtime', 'panel', decision)) || journals.some(({ lines }) => lines.some(({ entry }) => entry?.decision === decision));
  if (!known) return fail(`no decision ${decision}: ${join('runtime', 'panel', decision)} is no folder and no journal line names it`);
  if (voidedOf(journals).has(decision)) return fail(`decision ${decision} is voided already`);
  try {
    mkdirSync(join(session, 'runtime', 'panel'), { recursive: true });
    journalAppend(session);
    journalAppend(session, { ts: new Date().toISOString(), decision, n: 0, outcome: 'void', sha256: '' });
  } catch (error) {
    return unwritable(error);
  }
  return { code: EXIT.OK, out: [`voided: ${decision} — its verdicts back no adoption. PARK the item: take the adoption marker off its row (the row may still cite a verdict of this decision) and set its card's Status to PARKED`] };
};

const ARGS = { prompt: ['manifest', 'seat'], reduce: ['manifest'], check: ['session'], void: ['session', 'decision'] };
export const parseArgs = (argv) => {
  const [command, ...rest] = argv;
  if (!command) return { error: 'subcommand missing' };
  if (!Object.hasOwn(ARGS, command)) return { error: `unknown subcommand: ${command}` };
  const want = ARGS[command];
  const flag = rest.find((arg) => arg.startsWith('-'));
  if (flag) return { error: `unknown flag: ${flag}` };
  if (rest.length < want.length) return { error: `${command}: ${want[rest.length]} missing` };
  if (rest.length > want.length) return { error: `extra argument: ${rest.slice(want.length).join(' ')}` };
  if (command === 'prompt' && !SEAT_ORDER.includes(rest[1])) return { error: `unknown seat: ${rest[1]} (${SEAT_ORDER.join(', ')})` };
  return { command, ...Object.fromEntries(want.map((name, i) => [name, rest[i]])) };
};

const run = (argv) => {
  const parsed = parseArgs(argv);
  if (parsed.error) return usage(parsed.error);
  if (parsed.command === 'prompt') return promptCommand(parsed.manifest, parsed.seat);
  if (parsed.command === 'reduce') return reduceCommand(parsed.manifest);
  if (parsed.command === 'void') return voidCommand(parsed.session, parsed.decision);
  const result = checkSession(parsed.session);
  // the tally is the last stdout line of a check that read a session; a usage error prints none
  return result.out ? { ...result, out: [...result.out, tallyLine(tallySession(parsed.session))] } : result;
};

// realpath: node resolves the entry's symlinks in import.meta.url, and a mismatch would skip the command with exit 0
const isMain = () => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  let result;
  try {
    result = run(process.argv.slice(2));
  } catch (error) {
    // never a stack: the first line of the message says it, and nothing was adopted
    result = fail(`decision-panel.mjs — internal error: ${String(error?.message ?? error).split('\n')[0]}`);
  }
  for (const line of result.out ?? []) console.log(line);
  for (const line of result.err ?? []) console.error(line);
  process.exitCode = result.code;
}
