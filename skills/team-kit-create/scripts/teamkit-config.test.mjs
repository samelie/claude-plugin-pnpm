import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  BANNER_GATE_EXEMPT, CONFIG_REL, activeLane, afkMdPath, askGateOutput, bannerGateReason, denyReason, latestLoadIsRun, localDate, nudgeText, openNudgeText, panelBlockText, parseConfigText, pendingBannerLoad, renderBanner, resolveConfig, runDenyReason, runNudgeText, sessionsOf, stopNudgeOutput,
} from './teamkit-config.mjs';
import { checkSession, tallySession } from './decision-panel.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'teamkit-config.mjs');
const example = join(here, '../../../team-kit.local.example.json');

const AFK_EVERY = 'mode: AFK — every decision gate adopts the orchestrator recommendation, recorded UNRATIFIED (ratify later: /team-kit-resume R3); safety seams park; sealed plan enters /team-kit-run';
const AFK_DECISION = 'mode: AFK — decision gates adopt the recommendation, recorded UNRATIFIED; create stops at the Step 7 seal';
const INTERACTIVE_SEALED = 'mode: interactive — gates ask you; sealed plan enters /team-kit-run without a launch prompt';
const INTERACTIVE_SHORT = 'mode: interactive — gates ask you';
const INTERACTIVE_LONG = 'mode: interactive — gates ask you; Step 7 ends with the launch handoff';
const NOTE = 'note: afk removes TeamKit questions, not permission prompts — unattended runs need auto mode + one earlier approved Workflow launch';
const RUN_NOTE = 'note: a run removes TeamKit questions, not Claude Code permission prompts — unattended runs need auto mode + one earlier approved Workflow launch';
const RUN_MODE = 'mode: run unattended — no mid-run questions; decisions adopt the recommendation UNRATIFIED, safety seams park; afk governs create and resume only';
const lines = (...rows) => `${rows.join('\n')}\n`;

// doc-d2 texts spelled out independently of the reader so a drift in either fails
const docDeny = (afkMd, date) => `TeamKit afk=true (.claude/team-kit.local.json): no questions this session. If this session's banner line 1 showed afk=false, or the banner did not run, this does not apply: ask in plain text and end the turn. Inside a TeamKit pipeline: adopt your recommended option (none marked → the option you would recommend), record it per ${afkMd} §Record — UNRATIFIED (afk, ${date}) — and continue. Never pick a missing target (no task, ambiguous session dir, unresolved run field): end with the notice ${afkMd} defines. Safety seams park (${afkMd} §Seams); never present-and-wait. Outside a TeamKit pipeline: ask in plain text and end the turn. To restore questions: set afk=false (read live) or open a new session.`;
const docNudge = (afkMd) => `TeamKit afk=true: if this session's banner line 1 showed afk=false, or the banner did not run, this does not apply: ask in plain text (if not yet asked) and end the turn. Otherwise, if this turn ended awaiting a human decision inside a TeamKit pipeline, adopt your recommendation (none marked → the option you would recommend) per ${afkMd} and continue. Stopping is correct when the plan is sealed, the run ended, the remainder is parked in Blocked on you, a missing-target notice ended the turn, or this turn was not TeamKit pipeline work.`;
// run-lane texts, spelled out the same way; both carry the park rows as one clause
const docParkRows = "HITL / prod / paid / irreversible work, a sign-off surface, an INTEGRITY finding, a reached cap (never raised), a refused dispatch, a spent transport auto-resume, a paid second attempt, NEEDS_HUMAN_EVIDENCE, a Destination or Out of scope change, lowering a blocking AC's intent or changing one outside the LETTER re-read rule, restoring an effect, removing or softening a gate, seam, grader role or park row, a HELD slice, a coverage gap open after its retry, a human act or human-only input";
const docRunDeny = (afkMd, date) => `TeamKit run is unattended by default: no questions during /team-kit-run work, whatever .claude/team-kit.local.json says. Adopt or park per ${afkMd} §Run and the run skill's Autonomy contract. A park row (${docParkRows}) parks with its dependents into Blocked on you while independent work continues. A BLOCKED / NEEDS_CONTEXT / stall stop goes to triage first. A decision outside the park rows is adopted, never asked: after a failed triage or at a direct gate only through the adoption brief (a decision panel: blind seats reduced by decision-panel.mjs; no adopt verdict parks), recorded per ${afkMd} §Record — UNRATIFIED (afk, ${date}) — and its stage relaunches once (the same stop again parks). A missing run field is inferred from the request, the sealed contract or the field's stated default, else the turn ends with the ${afkMd} §Missing target run notice, never a guessed value. Never present-and-wait. Exceptions — ask or answer in plain text and end the turn: a live user message that asks to be consulted or tells the run to stop or hold is obeyed; a ratification exchange (a reply to the final message, or /team-kit-resume R3), create or resume work and non-TeamKit work are not run work, and only the user ratifies.`;
const docRunNudge = (afkMd) => `TeamKit run is unattended by default. Stopping is correct when the run ended with its final message, everything left is parked in Blocked on you, a missing-target notice ended the turn, a Workflow launch was denied or cancelled, a live user message asked to be consulted or told the run to stop or hold and still stands, or the turn is not run work: a ratification exchange (a reply to the final message, or /team-kit-resume R3; only the user ratifies), create or resume work, or non-TeamKit work. Otherwise, if this turn ended awaiting a human decision inside /team-kit-run work, or stopped with independent work left, do not wait. A park row (${docParkRows}) parks with its dependents into Blocked on you. A BLOCKED / NEEDS_CONTEXT / stall stop goes to triage first. A decision outside the park rows is adopted: after a failed triage or at a direct gate only through the adoption brief (a decision panel: blind seats reduced by decision-panel.mjs; no adopt verdict parks) per ${afkMd} §Run, recorded UNRATIFIED per ${afkMd} §Record, and its stage relaunches once (the same stop again parks). Then continue every independent step.`;

// the suite may run inside a claude session; strip every variable the reader reads
const baseEnv = () => {
  const env = { ...process.env };
  for (const name of ['CLAUDE_PROJECT_DIR', 'TEAMKIT_CONFIG_LOG', 'HITL_RELAY']) delete env[name];
  return env;
};

const withDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'teamkit-config-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};

const writeConfig = async (dir, text) => {
  await mkdir(join(dir, '.claude'), { recursive: true });
  await writeFile(join(dir, CONFIG_REL), text);
};

const cli = (args, { input = '', env = {}, cwd } = {}) => spawnSync(process.execPath, [script, ...args], { input, env: { ...baseEnv(), ...env }, cwd, encoding: 'utf8' });

const bannerFor = async (text) => withDir(async (dir) => {
  if (text !== null) await writeConfig(dir, text);
  return renderBanner(resolveConfig(dir));
});

const resolveConfigFrom = (text) => ({ ...parseConfigText(text), file: 'present' });

// the child's process.cwd() is the realpath (macos tmpdir sits behind /var → /private/var)
const childCwd = (dir) => spawnSync(process.execPath, ['-e', 'process.stdout.write(process.cwd())'], { cwd: dir, encoding: 'utf8' }).stdout;

const collapsedParseMessage = (text) => {
  try { JSON.parse(text); } catch (error) { return error.message.replace(/\s+/g, ' '); }
  throw new Error('expected a parse failure');
};

test('banner: absent file renders the approved absent state', async () => {
  assert.equal(await bannerFor(null), lines(
    'TeamKit config v1 · afk=false · autoRun=false',
    'source: .claude/team-kit.local.json (absent — defaults)',
    INTERACTIVE_LONG,
  ));
});

test('banner: both true renders the approved both-true state', async () => {
  assert.equal(await bannerFor('{"afk": true, "autoRun": true}'), lines(
    'TeamKit config v1 · afk=true · autoRun=true',
    'source: .claude/team-kit.local.json',
    AFK_EVERY,
    NOTE,
  ));
});

test('banner: afk only renders the approved afk-only state with the autoRun-absent suffix', async () => {
  assert.equal(await bannerFor('{"afk": true}'), lines(
    'TeamKit config v1 · afk=true · autoRun=false',
    'source: .claude/team-kit.local.json (autoRun absent — default false)',
    AFK_DECISION,
    NOTE,
  ));
});

test('banner: autoRun only renders the approved autoRun-only state', async () => {
  assert.equal(await bannerFor('{"afk": false, "autoRun": true}'), lines(
    'TeamKit config v1 · afk=false · autoRun=true',
    'source: .claude/team-kit.local.json',
    INTERACTIVE_SEALED,
  ));
});

test('banner: malformed JSON warns with the parser message and forces both false', async () => {
  const text = '{"afk": true,}';
  assert.equal(await bannerFor(text), lines(
    'TeamKit config v1 · afk=false · autoRun=false',
    'source: .claude/team-kit.local.json',
    `WARNING: not valid JSON (${collapsedParseMessage(text)}) — both flags forced false`,
    INTERACTIVE_SHORT,
  ));
  const multiline = '{\n  "afk":\n  yes\n}';
  const { warnings } = parseConfigText(multiline);
  assert.deepEqual(warnings, [`WARNING: not valid JSON (${collapsedParseMessage(multiline)}) — both flags forced false`]);
  assert.doesNotMatch(warnings[0], /\s{2}|\n/);
});

test('banner: non-boolean value warns with value and type and forces both false', async () => {
  assert.equal(await bannerFor('{"afk": "yes"}'), lines(
    'TeamKit config v1 · afk=false · autoRun=false',
    'source: .claude/team-kit.local.json',
    'WARNING: "afk" is "yes" (string), expected true or false — both flags forced false',
    INTERACTIVE_SHORT,
  ));
  assert.equal(await bannerFor('{"afk": true, "autoRun": null}'), lines(
    'TeamKit config v1 · afk=false · autoRun=false',
    'source: .claude/team-kit.local.json',
    'WARNING: "autoRun" is null (null), expected true or false — both flags forced false',
    INTERACTIVE_SHORT,
  ));
  assert.deepEqual(parseConfigText('{"autoRun": [1], "afk": 1}').warnings, [
    'WARNING: "autoRun" is [1] (array), expected true or false — both flags forced false',
    'WARNING: "afk" is 1 (number), expected true or false — both flags forced false',
  ]);
  assert.deepEqual(parseConfigText('{"zz": 1, "afk": "on"}'), {
    afk: false, autoRun: false, missing: ['autoRun'],
    warnings: ['WARNING: unknown key "zz" ignored', 'WARNING: "afk" is "on" (string), expected true or false — both flags forced false'],
  });
});

test('banner: unknown key warns with did-you-mean, is ignored, known keys keep values', async () => {
  assert.equal(await bannerFor('{"afk": true, "autorun": true}'), lines(
    'TeamKit config v1 · afk=true · autoRun=false',
    'source: .claude/team-kit.local.json',
    'WARNING: unknown key "autorun" ignored — did you mean "autoRun"?',
    AFK_DECISION,
  ));
});

test('banner: "//" key is silent; an unknown key with no case-insensitive match has no suggestion', async () => {
  assert.equal(await bannerFor('{"//": "x"}'), lines(
    'TeamKit config v1 · afk=false · autoRun=false',
    'source: .claude/team-kit.local.json (afk, autoRun absent — default false)',
    INTERACTIVE_LONG,
  ));
  assert.equal(await bannerFor('{}'), await bannerFor('{"//": "x"}'));
  assert.equal(await bannerFor('{"//": {"nested": 1}, "autoRun": true}'), lines(
    'TeamKit config v1 · afk=false · autoRun=true',
    'source: .claude/team-kit.local.json (afk absent — default false)',
    INTERACTIVE_SEALED,
  ));
  assert.deepEqual(parseConfigText('{"afk": false, "autoRun": false, "afkk": true}').warnings, ['WARNING: unknown key "afkk" ignored']);
  assert.deepEqual(parseConfigText('{"AFK": true, "autoRun": true}'), {
    afk: false, autoRun: true, missing: ['afk'], warnings: ['WARNING: unknown key "AFK" ignored — did you mean "afk"?'],
  });
});

test('banner: top-level non-object and an unreadable config warn and force both false', async () => {
  for (const [text, kind] of [['[]', 'array'], ['null', 'null'], ['"afk"', 'string'], ['7', 'number'], ['true', 'boolean']]) {
    assert.equal(await bannerFor(text), lines(
      'TeamKit config v1 · afk=false · autoRun=false',
      'source: .claude/team-kit.local.json',
      `WARNING: top level is ${kind}, expected an object — both flags forced false`,
      INTERACTIVE_SHORT,
    ));
  }
  await withDir(async (dir) => {
    await mkdir(join(dir, CONFIG_REL), { recursive: true });
    const config = resolveConfig(dir);
    assert.deepEqual(config, { afk: false, autoRun: false, file: 'present', missing: [], warnings: ['WARNING: unreadable (EISDIR) — both flags forced false'] });
    assert.equal(renderBanner(config), lines(
      'TeamKit config v1 · afk=false · autoRun=false',
      'source: .claude/team-kit.local.json',
      'WARNING: unreadable (EISDIR) — both flags forced false',
      INTERACTIVE_SHORT,
    ));
  });
  await withDir(async (dir) => {
    await writeFile(join(dir, '.claude'), 'not a dir');
    assert.equal(resolveConfig(dir).file, 'absent');
  });
  assert.deepEqual(parseConfigText('﻿{"afk": true, "autoRun": true}'), { afk: true, autoRun: true, missing: [], warnings: [] });
});

test('banner: example file resolves both false with no warning', () => {
  const config = { ...parseConfigText(readFileSync(example, 'utf8')), file: 'present' };
  assert.deepEqual(config, { afk: false, autoRun: false, file: 'present', missing: [], warnings: [] });
  assert.equal(renderBanner(config), lines(
    'TeamKit config v1 · afk=false · autoRun=false',
    'source: .claude/team-kit.local.json',
    INTERACTIVE_LONG,
  ));
});

test('example file: the comment scopes afk to create and resume and says the run is unattended', () => {
  const comment = JSON.parse(readFileSync(example, 'utf8'))['//'];
  assert.match(comment, /afk: create\+resume /);
  assert.match(comment, /\/team-kit-run is unattended whatever this file says/);
});

test('banner: bytes are stable across runs and carry no timestamp or absolute path', async () => {
  await withDir(async (dir) => {
    for (const text of [null, '{"afk": true, "autoRun": true}', '{"afk": true,}', '{"afk": "yes"}']) {
      if (text !== null) await writeConfig(dir, text);
      const first = cli(['banner', dir]);
      const second = cli(['banner', dir]);
      assert.equal(first.status, 0);
      assert.equal(first.stdout, second.stdout);
      assert.equal(first.stdout, renderBanner(resolveConfig(dir)));
      assert.ok(!first.stdout.includes(dir), first.stdout);
      assert.ok(!first.stdout.includes(here), first.stdout);
      assert.doesNotMatch(first.stdout, /\d{4}-\d{2}-\d{2}|\d{2}:\d{2}/);
    }
  });
});

test('cli banner: exit 0 for absent and malformed configs; project dir falls back to CLAUDE_PROJECT_DIR then cwd; an import with no argv[1] runs no main and does not throw', async () => {
  const absent = lines('TeamKit config v1 · afk=false · autoRun=false', 'source: .claude/team-kit.local.json (absent — defaults)', INTERACTIVE_LONG);
  const afkOnly = renderBanner(resolveConfigFrom('{"afk": true}'));
  await withDir(async (root) => {
    const absentDir = join(root, 'absent');
    const malformedDir = join(root, 'malformed');
    const envDir = join(root, 'env');
    const cwdDir = join(root, 'cwd');
    for (const dir of [absentDir, malformedDir, envDir, cwdDir]) await mkdir(dir, { recursive: true });
    await writeConfig(malformedDir, '{"afk": true,}');
    await writeConfig(envDir, '{"afk": true}');
    await writeConfig(cwdDir, '{"afk": false, "autoRun": true}');

    const absentRun = cli(['banner', absentDir]);
    assert.equal(absentRun.status, 0);
    assert.equal(absentRun.stdout, absent);
    const malformedRun = cli(['banner', malformedDir]);
    assert.equal(malformedRun.status, 0);
    assert.match(malformedRun.stdout, /^WARNING: not valid JSON \(.+\) — both flags forced false$/m);

    const fromEnv = cli(['banner'], { env: { CLAUDE_PROJECT_DIR: envDir }, cwd: cwdDir });
    assert.equal(fromEnv.status, 0);
    assert.equal(fromEnv.stdout, afkOnly);
    const blankArg = cli(['banner', '  '], { env: { CLAUDE_PROJECT_DIR: envDir }, cwd: cwdDir });
    assert.equal(blankArg.stdout, afkOnly);
    const argWins = cli(['banner', absentDir], { env: { CLAUDE_PROJECT_DIR: envDir }, cwd: cwdDir });
    assert.equal(argWins.stdout, absent);
    const fromCwd = cli(['banner'], { env: { CLAUDE_PROJECT_DIR: '' }, cwd: cwdDir });
    assert.equal(fromCwd.status, 0);
    assert.equal(fromCwd.stdout, lines('TeamKit config v1 · afk=false · autoRun=true', 'source: .claude/team-kit.local.json', INTERACTIVE_SEALED));

    for (const args of [[], ['nope']]) {
      const other = cli(args, { cwd: envDir });
      assert.equal(other.status, 0);
      assert.equal(other.stdout, '');
    }
  });
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(script).href)}); process.stdout.write('IMPORTED')`], { env: baseEnv(), encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, 'IMPORTED');
});

test('ask-gate: afk=true denies with the DOC-D2 reason naming the absolute afk.md path and the date', async () => {
  const afkMd = afkMdPath();
  const date = '2026-11-01';
  assert.equal(denyReason(afkMd, date), docDeny(afkMd, date));
  assert.doesNotMatch(denyReason(afkMd, date), /\n/);
  const config = resolveConfigFrom('{"afk": true}');
  const expected = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: docDeny(afkMd, date) } };
  for (const input of [{ tool_name: 'AskUserQuestion' }, {}, null]) {
    const out = askGateOutput(config, input, afkMd, date);
    assert.ok(out.endsWith('}\n'));
    assert.deepEqual(JSON.parse(out), expected);
  }
  await withDir(async (dir) => {
    await writeConfig(dir, '{"afk": true}');
    const run = cli(['ask-gate'], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' }), env: { CLAUDE_PROJECT_DIR: dir } });
    assert.equal(run.status, 0);
    const reason = JSON.parse(run.stdout).hookSpecificOutput.permissionDecisionReason;
    const today = localDate(new Date());
    assert.ok(isAbsolute(afkMd));
    assert.ok(reason === docDeny(afkMd, today) || reason === docDeny(afkMd, localDate(new Date(Date.now() - 60_000))), reason);
    assert.ok(reason.includes(`${afkMd} §Record — UNRATIFIED (afk, `));
  });
  assert.equal(localDate(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
});

test('ask-gate: afk false, absent, malformed, or a non-AskUserQuestion tool emits nothing', async () => {
  const afkMd = afkMdPath();
  const absent = { afk: false, autoRun: false, file: 'absent', missing: [], warnings: [] };
  for (const config of [absent, resolveConfigFrom('{"afk": false, "autoRun": true}'), resolveConfigFrom('{"afk": true,}'), resolveConfigFrom('{"afk": "yes"}')]) {
    assert.equal(askGateOutput(config, { tool_name: 'AskUserQuestion' }, afkMd, '2026-11-01'), '');
  }
  assert.equal(askGateOutput(resolveConfigFrom('{"afk": true}'), { tool_name: 'Bash' }, afkMd, '2026-11-01'), '');
  await withDir(async (dir) => {
    const ask = JSON.stringify({ tool_name: 'AskUserQuestion' });
    assert.equal(cli(['ask-gate'], { input: ask, env: { CLAUDE_PROJECT_DIR: dir } }).stdout, '');
    for (const text of ['{"afk": false}', '{"afk": true,}']) {
      await writeConfig(dir, text);
      const run = cli(['ask-gate'], { input: ask, env: { CLAUDE_PROJECT_DIR: dir } });
      assert.equal(run.status, 0);
      assert.equal(run.stdout, '');
    }
    await writeConfig(dir, '{"afk": true}');
    assert.equal(cli(['ask-gate'], { input: JSON.stringify({ tool_name: 'Write' }), env: { CLAUDE_PROJECT_DIR: dir } }).stdout, '');
  });
});

test('ask-gate: reads the config live on every call', async () => {
  await withDir(async (dir) => {
    const ask = JSON.stringify({ tool_name: 'AskUserQuestion' });
    const gate = () => cli(['ask-gate'], { input: ask, env: { CLAUDE_PROJECT_DIR: dir } }).stdout;
    await writeConfig(dir, '{"afk": true}');
    assert.equal(JSON.parse(gate()).hookSpecificOutput.permissionDecision, 'deny');
    await writeConfig(dir, '{"afk": false}');
    assert.equal(gate(), '');
    await writeConfig(dir, '{"afk": true, "autoRun": false}');
    assert.equal(JSON.parse(gate()).hookSpecificOutput.permissionDecision, 'deny');
    await rm(join(dir, CONFIG_REL));
    assert.equal(gate(), '');
  });
});

test('stop-nudge: afk=true, no background task, stop_hook_active false, HITL_RELAY unset emits the DOC-D2 nudge', async () => {
  const afkMd = afkMdPath();
  assert.equal(nudgeText(afkMd), docNudge(afkMd));
  assert.doesNotMatch(nudgeText(afkMd), /\n/);
  const expected = { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: docNudge(afkMd) } };
  const config = resolveConfigFrom('{"afk": true}');
  for (const input of [{ hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [] }, {}, { background_tasks: 'none' }]) {
    const out = stopNudgeOutput(config, input, {}, afkMd);
    assert.ok(out.endsWith('}\n'));
    assert.deepEqual(JSON.parse(out), expected);
  }
  assert.deepEqual(JSON.parse(stopNudgeOutput(config, {}, { HITL_RELAY: '0' }, afkMd)), expected);
  await withDir(async (dir) => {
    await writeConfig(dir, '{"afk": true, "autoRun": true}');
    const run = cli(['stop-nudge'], { input: JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false }), env: { CLAUDE_PROJECT_DIR: dir } });
    assert.equal(run.status, 0);
    assert.deepEqual(JSON.parse(run.stdout), expected);
  });
});

test('stop-nudge: silent when stop_hook_active, a background task is listed, HITL_RELAY=1, afk false, or stdin is unparsable', async () => {
  const afkMd = afkMdPath();
  const on = resolveConfigFrom('{"afk": true}');
  assert.equal(stopNudgeOutput(on, { stop_hook_active: true }, {}, afkMd), '');
  assert.equal(stopNudgeOutput(on, { background_tasks: [{ id: 'b1' }] }, {}, afkMd), '');
  assert.equal(stopNudgeOutput(on, {}, { HITL_RELAY: '1' }, afkMd), '');
  assert.equal(stopNudgeOutput(resolveConfigFrom('{"afk": false}'), {}, {}, afkMd), '');
  assert.equal(stopNudgeOutput({ afk: false, autoRun: false, file: 'absent', missing: [], warnings: [] }, {}, {}, afkMd), '');
  assert.equal(stopNudgeOutput(on, null, {}, afkMd), '');
  await withDir(async (dir) => {
    await writeConfig(dir, '{"afk": true}');
    const stop = (input, env = {}) => cli(['stop-nudge'], { input, env: { CLAUDE_PROJECT_DIR: dir, ...env } });
    for (const input of ['', 'not json', '[1]', '"x"', JSON.stringify({ stop_hook_active: true }), JSON.stringify({ background_tasks: [{}] })]) {
      const run = stop(input);
      assert.equal(run.status, 0);
      assert.equal(run.stdout, '', input);
    }
    assert.equal(stop('{}', { HITL_RELAY: '1' }).stdout, '');
    await writeConfig(dir, '{"afk": false}');
    assert.equal(stop('{}').stdout, '');
  });
});

test('cli hooks: exit 0 with valid JSON stdout; project dir from CLAUDE_PROJECT_DIR then stdin cwd', async () => {
  await withDir(async (root) => {
    const envDir = join(root, 'env');
    const stdinDir = join(root, 'stdin');
    const cwdDir = join(root, 'cwd');
    for (const dir of [envDir, stdinDir, cwdDir]) await mkdir(dir, { recursive: true });
    await writeConfig(envDir, '{"afk": true}');
    await writeConfig(stdinDir, '{"afk": true}');
    await writeConfig(cwdDir, '{"afk": true}');
    const hook = (mode, input, env, cwd) => {
      const run = cli([mode], { input: JSON.stringify(input), env, cwd });
      assert.equal(run.status, 0, run.stderr);
      return run.stdout;
    };
    for (const [mode, input] of [['ask-gate', { tool_name: 'AskUserQuestion' }], ['stop-nudge', { stop_hook_active: false }]]) {
      const out = hook(mode, { ...input, cwd: join(root, 'missing') }, { CLAUDE_PROJECT_DIR: envDir }, root);
      assert.ok(out.endsWith('\n'));
      assert.ok(JSON.parse(out).hookSpecificOutput);
      assert.ok(JSON.parse(hook(mode, { ...input, cwd: stdinDir }, { CLAUDE_PROJECT_DIR: '' }, root)).hookSpecificOutput);
      assert.ok(JSON.parse(hook(mode, input, {}, cwdDir)).hookSpecificOutput);
      assert.equal(hook(mode, { ...input, cwd: envDir }, { CLAUDE_PROJECT_DIR: join(root, 'missing') }, cwdDir), '');
      assert.equal(hook(mode, { ...input, cwd: join(root, 'missing') }, {}, cwdDir), '');
    }
    await writeConfig(envDir, '{"afk": false}');
    assert.equal(hook('ask-gate', { tool_name: 'AskUserQuestion', cwd: stdinDir }, { CLAUDE_PROJECT_DIR: envDir }, root), '');
  });
});

test('debug log: TEAMKIT_CONFIG_LOG appends one JSON line per invocation without changing stdout or exit code', async () => {
  await withDir(async (dir) => {
    await writeConfig(dir, '{"afk": true}');
    const log = join(dir, 'log', 'teamkit-log.jsonl');
    await mkdir(dirname(log), { recursive: true });
    const calls = [
      [['banner', dir], ''],
      [['ask-gate'], JSON.stringify({ tool_name: 'AskUserQuestion', tool_use_id: 'tu-1', session_id: 's-1' })],
      [['stop-nudge'], JSON.stringify({ stop_hook_active: true, background_tasks: [], session_id: 's-1' })],
      [['stop-nudge'], JSON.stringify({ stop_hook_active: false, background_tasks: [{}, {}] })],
      [['stop-nudge'], 'garbage'],
      [['nope'], ''],
    ];
    for (const [args, input] of calls) {
      const plain = cli(args, { input, env: { CLAUDE_PROJECT_DIR: dir }, cwd: dir });
      const logged = cli(args, { input, env: { CLAUDE_PROJECT_DIR: dir, TEAMKIT_CONFIG_LOG: log }, cwd: dir });
      assert.equal(logged.status, 0);
      assert.equal(logged.status, plain.status);
      assert.equal(logged.stdout, plain.stdout);
    }
    const entries = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(entries.length, calls.length);
    const keys = ['t', 'mode', 'lane', 'projectDir', 'afk', 'autoRun', 'emitted', 'stopHookActive', 'backgroundTasks', 'hitlRelay', 'toolUseId', 'sessionId', 'pid'];
    for (const entry of entries) {
      assert.deepEqual(Object.keys(entry), keys);
      assert.equal(entry.lane, null);
      assert.ok(!Number.isNaN(Date.parse(entry.t)));
      assert.equal(typeof entry.pid, 'number');
      assert.equal(entry.hitlRelay, false);
    }
    const pick = ({ mode, projectDir, afk, autoRun, emitted, stopHookActive, backgroundTasks, toolUseId, sessionId }) => ({ mode, projectDir, afk, autoRun, emitted, stopHookActive, backgroundTasks, toolUseId, sessionId });
    const base = { projectDir: dir, afk: true, autoRun: false, stopHookActive: null, backgroundTasks: null, toolUseId: null, sessionId: null };
    assert.deepEqual(entries.map(pick), [
      { ...base, mode: 'banner', emitted: 'banner' },
      { ...base, mode: 'ask-gate', emitted: 'deny', toolUseId: 'tu-1', sessionId: 's-1' },
      { ...base, mode: 'stop-nudge', emitted: 'none', stopHookActive: true, backgroundTasks: 0, sessionId: 's-1' },
      { ...base, mode: 'stop-nudge', emitted: 'none', stopHookActive: false, backgroundTasks: 2 },
      { ...base, mode: 'stop-nudge', emitted: 'none' },
      { ...base, projectDir: childCwd(dir), mode: 'unknown', emitted: 'none' },
    ]);
    const relay = cli(['stop-nudge'], { input: '{}', env: { CLAUDE_PROJECT_DIR: dir, TEAMKIT_CONFIG_LOG: log, HITL_RELAY: '1' } });
    assert.equal(relay.stdout, '');
    const last = JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1));
    assert.equal(last.hitlRelay, true);
    assert.equal(last.emitted, 'none');

    const relative = cli(['banner', dir], { env: { TEAMKIT_CONFIG_LOG: 'rel-log.jsonl' }, cwd: dir });
    assert.equal(relative.status, 0);
    assert.equal(existsSync(join(dir, 'rel-log.jsonl')), false);
    const unwritable = cli(['banner', dir], { env: { TEAMKIT_CONFIG_LOG: join(dir, 'no-such-dir', 'log.jsonl') } });
    assert.equal(unwritable.status, 0);
    assert.equal(unwritable.stdout, renderBanner(resolveConfig(dir)));
  });
});

test('afkMdPath resolves to team-kit-create/references/afk.md', () => {
  const path = afkMdPath();
  assert.ok(isAbsolute(path));
  assert.equal(path, resolve(here, '..', 'references', 'afk.md'));
  assert.ok(path.endsWith(join('team-kit-create', 'references', 'afk.md')));
});

test('symlinked run and resume readers print the same banner and resolve the same afk.md path', async () => {
  const afkMd = afkMdPath();
  await withDir(async (dir) => {
    await writeConfig(dir, '{"afk": true}');
    const env = { ...baseEnv(), CLAUDE_PROJECT_DIR: dir };
    const run = (file, args, input = '') => spawnSync(process.execPath, [file, ...args], { input, env, encoding: 'utf8' });
    const askInput = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' });
    for (const skill of ['team-kit-run', 'team-kit-resume']) {
      const link = join(here, '..', '..', skill, 'scripts', 'teamkit-config.mjs');
      assert.ok(lstatSync(link).isSymbolicLink(), link);
      assert.equal(readlinkSync(link), '../../team-kit-create/scripts/teamkit-config.mjs');

      const banner = run(link, ['banner', dir]);
      assert.equal(banner.status, 0, banner.stderr);
      assert.equal(banner.stdout, run(script, ['banner', dir]).stdout);
      assert.equal(banner.stdout, renderBanner(resolveConfig(dir)));

      // the deny reason carries the local date; a midnight rollover between the two runs gets one rerun of the real reader
      const realAsk = run(script, ['ask-gate'], askInput);
      const linkAsk = run(link, ['ask-gate'], askInput);
      const realAgain = linkAsk.stdout === realAsk.stdout ? realAsk : run(script, ['ask-gate'], askInput);
      assert.equal(linkAsk.status, 0, linkAsk.stderr);
      assert.equal(linkAsk.stdout, realAgain.stdout);
      const reason = JSON.parse(linkAsk.stdout).hookSpecificOutput.permissionDecisionReason;
      assert.ok(reason.includes(`${afkMd} §Record — UNRATIFIED (afk, `), reason);
    }
  });
});

// entry keys follow a dry-run lead transcript (shape only): a skill load is an ismeta user text entry, a hook deny a tool_result with is_error
const BANNER_BLOCK = 'TeamKit config v1 · afk=true · autoRun=true\nsource: .claude/team-kit.local.json';
const SKILL_PROSE = 'Echo the block above verbatim as the first\nlines of your first message. It must start `TeamKit config v1`; anything else means injection did not run.';
const GATE_DENY_REASON = 'TeamKit banner-gate: echo the injected banner verbatim as the first lines of your next text, then retry the tool.';

const entryBase = (id) => ({ parentUuid: 'p', isSidechain: false, uuid: id, timestamp: '2026-11-03T00:00:00.000Z', userType: 'external', entrypoint: 'cli', cwd: '/x', sessionId: 's', version: '2', gitBranch: 'main' });
const t = {
  prompt: (id, text) => ({ ...entryBase(id), promptId: 'q', type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: text } }),
  load: (id) => ({ ...entryBase(id), promptId: 'q', type: 'user', isMeta: true, turnCompanion: true, message: { role: 'user', content: [{ type: 'text', text: `Base directory for this skill: /x\n\n## Run configuration (Claude lane)\n\n${BANNER_BLOCK}\n\n${SKILL_PROSE}` }] } }),
  say: (id, text) => ({ ...entryBase(id), type: 'assistant', requestId: 'r', message: { role: 'assistant', content: [{ type: 'text', text }] } }),
  use: (id, name, input = {}) => ({ ...entryBase(id), type: 'assistant', requestId: 'r', message: { role: 'assistant', content: [{ type: 'tool_use', id: `tu-${id}`, name, input }] } }),
  result: (id, content, isError = false) => ({ ...entryBase(id), type: 'user', toolUseResult: content, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${id}`, is_error: isError, content }] } }),
  gateDeny: (id) => t.result(id, `PreToolUse:Bash hook error: ${GATE_DENY_REASON}`, true),
  blob: (block) => ({ type: 'api-request-blob', message: { role: 'user', content: [block] } }),
};
const jsonl = (...entries) => `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;

const withGate = (fn, configText = '{"afk": true, "autoRun": true}') => withDir(async (dir) => {
  await writeConfig(dir, configText);
  const transcript = join(dir, 'lead.jsonl');
  const input = (extra = {}) => JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: transcript, cwd: dir, tool_name: 'Bash', tool_use_id: 'tu', tool_input: {}, ...extra });
  // tmpdir points inside the fixture so the deny markers die with it
  const env = { CLAUDE_PROJECT_DIR: dir, TMPDIR: dir };
  const gate = (extra) => {
    const run = cli(['banner-gate'], { input: input(extra), env });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  await fn({ dir, transcript, gate, input, env, write: (...entries) => writeFile(transcript, jsonl(...entries)) });
});

const assertGateDeny = (out) => {
  assert.ok(out.endsWith('}\n'), out);
  assert.deepEqual(JSON.parse(out), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: GATE_DENY_REASON } });
};

test('banner-gate: the deny reason names echo + retry only, one line, no question', () => {
  assert.equal(bannerGateReason, GATE_DENY_REASON);
  assert.doesNotMatch(bannerGateReason, /\n|\?/);
});

test('banner-gate: denies a tool call when the latest load has no echo', async () => {
  await withGate(async ({ gate, write }) => {
    await write(t.prompt('u1', '/team-kit-create x'), t.load('l1'), t.use('a1', 'Bash'));
    assertGateDeny(gate());
  });
});

test('banner-gate: allows after the echo, whatever else the turn said first or later', async () => {
  await withGate(async ({ gate, write }) => {
    await write(t.load('l1'), t.say('a1', `${BANNER_BLOCK}\n\nNext step.`), t.use('a2', 'Bash'));
    assert.equal(gate(), '');
  });
  await withGate(async ({ gate, write }) => {
    await write(t.load('l1'), t.say('a0', 'Reading first.'), t.say('a1', BANNER_BLOCK), t.use('a2', 'Read'));
    assert.equal(gate(), '');
  });
});

test('banner-gate: text that only mentions the banner, or sits in a code fence, is not an echo', async () => {
  await withGate(async ({ gate, write }) => {
    await write(t.load('l1'), t.say('a1', `Banner:\n${BANNER_BLOCK}`), t.use('a2', 'Bash'));
    assertGateDeny(gate());
  });
  await withGate(async ({ gate, write }) => {
    await write(t.load('l1'), t.say('a1', `\`\`\`\n${BANNER_BLOCK}\n\`\`\``), t.use('a2', 'Bash'));
    assertGateDeny(gate());
  });
});

test('banner-gate: allows the second attempt after one deny, echo or not, so a run cannot wedge', async () => {
  await withGate(async ({ gate, write }) => {
    await write(t.load('l1'), t.use('a1', 'Bash'));
    assertGateDeny(gate());
    assert.equal(gate(), '');
    await write(t.load('l1'), t.use('a1', 'Bash'), t.gateDeny('r1'), t.use('a2', 'Bash'));
    assert.equal(gate(), '');
    assert.equal(gate({ tool_name: 'Edit' }), '');
  });
});

test('banner-gate: a deny the transcript records counts with no marker on disk', async () => {
  await withGate(async ({ gate, write }) => {
    await write(t.load('l1'), t.use('a1', 'Bash'), t.gateDeny('r1'), t.use('a2', 'Bash'));
    assert.equal(gate(), '');
  });
  // the reason quoted in a successful read of this reader is no deny
  await withGate(async ({ gate, write }) => {
    await write(t.load('l1'), t.use('a1', 'Read'), t.result('r1', `const reason = '${GATE_DENY_REASON}';`), t.use('a2', 'Bash'));
    assertGateDeny(gate());
  });
});

test('banner-gate: concurrent hook copies deny exactly once', async () => {
  await withGate(async ({ write, input, env }) => {
    await write(t.load('l1'), t.use('a1', 'Bash'));
    const once = () => new Promise((done) => {
      const child = spawn(process.execPath, [script, 'banner-gate'], { env: { ...baseEnv(), ...env } });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('close', (status) => done({ status, out }));
      child.stdin.end(input());
    });
    const runs = await Promise.all([once(), once(), once(), once()]);
    assert.deepEqual(runs.map(({ status }) => status), [0, 0, 0, 0]);
    const denies = runs.filter(({ out }) => out !== '');
    assert.equal(denies.length, 1);
    assertGateDeny(denies[0].out);
  });
});

test('banner-gate: a run load after create needs its own echo and has its own deny', async () => {
  await withGate(async ({ gate, write }) => {
    const create = [t.prompt('u1', '/team-kit-create x'), t.load('l1'), t.say('a1', BANNER_BLOCK), t.use('a2', 'Bash')];
    await write(...create);
    assert.equal(gate(), '');
    const run = [...create, t.say('a3', '## Sealed'), t.use('a4', 'Skill'), t.result('r4', 'Launching skill: team-kit-run'), t.load('l2'), t.use('a5', 'Read')];
    await write(...run);
    assertGateDeny(gate());
    assert.equal(gate(), '');
    await write(...run, t.say('a6', BANNER_BLOCK), t.use('a7', 'Read'));
    assert.equal(gate(), '');
  });
  await withGate(async ({ gate, write }) => {
    await write(t.load('l1'), t.use('a1', 'Bash'));
    assertGateDeny(gate());
    await write(t.load('l1'), t.use('a1', 'Bash'), t.gateDeny('r1'), t.load('l2'), t.use('a2', 'Bash'));
    assertGateDeny(gate());
  });
});

test('banner-gate: afk off, absent or malformed config is silent', async () => {
  for (const text of ['{"afk": false, "autoRun": true}', '{"afk": true,}', '{"afk": "yes"}']) {
    await withGate(async ({ gate, write }) => {
      await write(t.load('l1'), t.use('a1', 'Bash'));
      assert.equal(gate(), '', text);
    }, text);
  }
  await withGate(async ({ dir, gate, write }) => {
    await rm(join(dir, CONFIG_REL));
    await write(t.load('l1'), t.use('a1', 'Bash'));
    assert.equal(gate(), '');
  });
});

test('banner-gate: a subagent call is silent and spends no deny', async () => {
  await withGate(async ({ gate, write }) => {
    await write(t.load('l1'), t.use('a1', 'Bash'));
    assert.equal(gate({ agent_id: 'a123' }), '');
    assert.equal(gate({ agent_type: 'team-coder' }), '');
    assert.equal(gate({ agent_id: 'a123', agent_type: 'team-coder' }), '');
    assertGateDeny(gate());
  });
});

test('banner-gate: exempt tools are silent and spend no deny; ask-gate alone answers AskUserQuestion', async () => {
  assert.deepEqual(BANNER_GATE_EXEMPT, ['AskUserQuestion', 'Skill', 'Workflow']);
  await withGate(async ({ gate, write, input, env }) => {
    await write(t.load('l1'), t.use('a1', 'Bash'));
    for (const tool_name of BANNER_GATE_EXEMPT) assert.equal(gate({ tool_name }), '', tool_name);
    const ask = cli(['ask-gate'], { input: input({ tool_name: 'AskUserQuestion' }), env });
    assert.equal(ask.status, 0);
    assert.equal(JSON.parse(ask.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(JSON.parse(ask.stdout).hookSpecificOutput.permissionDecisionReason.startsWith('TeamKit afk=true (.claude/team-kit.local.json): no questions this session.'));
    assertGateDeny(gate());
  });
});

test('banner-gate: unreadable transcript, parse failure, missing field or no load fails open', async () => {
  await withGate(async ({ dir, gate, write, transcript, input, env }) => {
    assert.equal(gate(), '', 'missing transcript');
    assert.equal(gate({ transcript_path: dir }), '', 'directory');
    assert.equal(gate({ transcript_path: null }), '');
    assert.equal(gate({ transcript_path: 7 }), '');
    assert.equal(gate({ transcript_path: '' }), '');
    assert.equal(gate({ tool_name: null }), '');
    assert.equal(gate({ tool_name: '' }), '');
    for (const raw of ['', 'not json', '[1]', '"x"']) {
      const run = cli(['banner-gate'], { input: raw, env });
      assert.equal(run.status, 0);
      assert.equal(run.stdout, '', raw);
    }
    await writeFile(transcript, `${jsonl(t.load('l1'), t.use('a1', 'Bash'))}{"type":"user","mess`);
    assert.equal(gate(), '', 'corrupt line');
    await write(t.prompt('u1', 'hello'), t.use('a1', 'Bash'));
    assert.equal(gate(), '', 'no load');
    await write();
    assert.equal(gate(), '', 'empty transcript');
    // an unwritable marker dir fails open too
    await write(t.load('l1'), t.use('a1', 'Bash'));
    await writeFile(join(dir, 'teamkit-banner-gate'), 'not a dir');
    const run = cli(['banner-gate'], { input: input(), env });
    assert.equal(run.status, 0);
    assert.equal(run.stdout, '');
  });
});

test('banner-gate: only the injected line 1 in a main-thread meta entry is a load; only main-thread text is an echo', () => {
  const load = t.load('l1');
  const asJson = (entry, extra) => JSON.stringify({ ...entry, ...extra });
  assert.equal(pendingBannerLoad(jsonl(load)), 'l1');
  assert.equal(pendingBannerLoad(`${JSON.stringify({ ...load, uuid: undefined })}\n`), 'line-0');
  // injection did not run: the prose stays, the banner line never appears
  assert.equal(pendingBannerLoad(jsonl({ ...load, message: { role: 'user', content: [{ type: 'text', text: SKILL_PROSE }] } })), null);
  assert.equal(pendingBannerLoad(jsonl(t.prompt('u1', BANNER_BLOCK))), null);
  assert.equal(pendingBannerLoad(jsonl(t.result('r1', `${BANNER_BLOCK}\n`))), null);
  assert.equal(pendingBannerLoad(`${asJson(load, { isSidechain: true })}\n`), null);
  assert.equal(pendingBannerLoad(`${asJson(load, { isCompactSummary: true })}\n`), null);
  assert.equal(pendingBannerLoad(jsonl(t.blob({ type: 'text', text: BANNER_BLOCK }))), null);
  assert.equal(pendingBannerLoad(jsonl(load, { ...t.say('a1', BANNER_BLOCK), isSidechain: true })), 'l1');
  assert.equal(pendingBannerLoad(jsonl(load, t.blob({ type: 'text', text: BANNER_BLOCK }))), 'l1');
  assert.equal(pendingBannerLoad(jsonl(t.say('a0', BANNER_BLOCK), load)), 'l1');
  assert.equal(pendingBannerLoad(jsonl({ ...load, message: { role: 'user', content: `x\n${BANNER_BLOCK}` } })), 'l1');
  assert.throws(() => pendingBannerLoad('{bad\n'));
});

test('banner-gate: logs through TEAMKIT_CONFIG_LOG with the shared keys and leaves stdout unchanged', async () => {
  await withGate(async ({ dir, write, input, env }) => {
    const log = join(dir, 'teamkit-log.jsonl');
    await write(t.load('l1'), t.use('a1', 'Bash'));
    const first = cli(['banner-gate'], { input: input({ session_id: 's-9' }), env: { ...env, TEAMKIT_CONFIG_LOG: log } });
    assertGateDeny(first.stdout);
    assert.equal(cli(['banner-gate'], { input: input({ session_id: 's-9' }), env: { ...env, TEAMKIT_CONFIG_LOG: log } }).stdout, '');
    const entries = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(entries.map(({ mode, emitted, afk, toolUseId, sessionId }) => ({ mode, emitted, afk, toolUseId, sessionId })), [
      { mode: 'banner-gate', emitted: 'deny', afk: true, toolUseId: 'tu', sessionId: 's-9' },
      { mode: 'banner-gate', emitted: 'none', afk: true, toolUseId: 'tu', sessionId: 's-9' },
    ]);
    assert.deepEqual(Object.keys(entries[0]), ['t', 'mode', 'lane', 'projectDir', 'afk', 'autoRun', 'emitted', 'stopHookActive', 'backgroundTasks', 'hitlRelay', 'toolUseId', 'sessionId', 'pid']);
  });
});

test('banner-gate: the symlinked run and resume readers answer the same', async () => {
  for (const skill of ['team-kit-run', 'team-kit-resume']) {
    await withGate(async ({ write, input, env }) => {
      await write(t.load('l1'), t.use('a1', 'Bash'));
      const link = join(here, '..', '..', skill, 'scripts', 'teamkit-config.mjs');
      const run = spawnSync(process.execPath, [link, 'banner-gate'], { input: input(), env: { ...baseEnv(), ...env }, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assertGateDeny(run.stdout);
    });
  }
});

test('banner-gate: a run lane argument changes nothing — afk off stays silent, afk on denies once', async () => {
  await withGate(async ({ write, input, env }) => {
    await write(t.load('l1'), t.use('a1', 'Bash'));
    assert.equal(cli(['banner-gate', 'run'], { input: input(), env }).stdout, '');
  }, '{"afk": false, "autoRun": true}');
  await withGate(async ({ write, input, env }) => {
    await write(t.load('l1'), t.use('a1', 'Bash'));
    assertGateDeny(cli(['banner-gate', 'run'], { input: input(), env }).stdout);
    assert.equal(cli(['banner-gate', 'run'], { input: input(), env }).stdout, '');
  });
});

test('banner-gate: registered in every banner skill frontmatter beside the ask-gate entry, never in settings.json; the run skill alone passes the run lane to ask-gate, stop-nudge and banner', () => {
  const command = (mode) => `        - type: command\n          command: node "\${CLAUDE_PLUGIN_ROOT}/skills/team-kit-create/scripts/teamkit-config.mjs" ${mode}\n`;
  const gateEntry = `    - matcher: "*"\n      hooks:\n${command('banner-gate')}`;
  for (const [skill, lane] of [['team-kit-create', ''], ['team-kit-run', ' run'], ['team-kit-resume', '']]) {
    const text = readFileSync(join(here, '..', '..', skill, 'SKILL.md'), 'utf8');
    const front = text.slice(0, text.indexOf('\n---\n', 4));
    const askEntry = `    - matcher: AskUserQuestion\n      hooks:\n${command(`ask-gate${lane}`)}`;
    assert.ok(front.endsWith(`  PreToolUse:\n${askEntry}${gateEntry}  Stop:\n    - hooks:\n${command(`stop-nudge${lane}`)}`.trimEnd()), skill);
    assert.ok(text.includes(`!\`node \${CLAUDE_SKILL_DIR}/scripts/teamkit-config.mjs banner \${CLAUDE_PROJECT_DIR}${lane}\`\n`), skill);
  }
  assert.ok(!readFileSync(join(here, '../../../settings.json'), 'utf8').includes('banner-gate'));
});

// run lane: the run argument counts only while the latest banner load in the session transcript is the run skill's
const ABSENT = { afk: false, autoRun: false, file: 'absent', missing: [], warnings: [] };
const laneConfigs = () => [ABSENT, resolveConfigFrom('{"afk": false, "autoRun": true}'), resolveConfigFrom('{"afk": true}'), resolveConfigFrom('{"afk": true,}')];
// the lane is the exact word run; every one of these is no lane
const NOT_RUN = ['create', 'RUN', 'runx', ' run', ''];

const RUN_BLOCK = lines('TeamKit config v1 · afk=false · autoRun=false', 'source: .claude/team-kit.local.json (absent — defaults)', RUN_MODE, RUN_NOTE);
const CREATE_BLOCK = lines('TeamKit config v1 · afk=false · autoRun=false', 'source: .claude/team-kit.local.json (absent — defaults)', INTERACTIVE_LONG);
// the injected block ends with its own newline and the skill text leaves a blank row after it
const loadOf = (id, block, prose = SKILL_PROSE) => ({ ...t.load(id), message: { role: 'user', content: [{ type: 'text', text: `Base directory for this skill: /x\n\n## Run configuration (Claude lane)\n\n${block}\n${prose}` }] } });
const runLoad = (id) => loadOf(id, RUN_BLOCK);
// a run load as claude code writes one for a call with arguments: the skill text, then the line ARGUMENTS: and what the user typed
const runLoadFor = (id, args) => loadOf(id, RUN_BLOCK, `${SKILL_PROSE}\n\nARGUMENTS: ${args}`);
const createLoad = (id) => loadOf(id, CREATE_BLOCK);

// every transcript state other than "the latest load is a run load"; each prepares the path the hook input names
const NOT_RUN_TRANSCRIPTS = [
  ['a create load after the run load', (path) => writeFile(path, jsonl(t.prompt('u1', '/team-kit-run x'), runLoad('l1'), t.say('a1', 'done'), t.prompt('u2', '/team-kit-create y'), createLoad('l2')))],
  ['no banner load', (path) => writeFile(path, jsonl(t.prompt('u1', 'hello'), t.say('a1', 'hi')))],
  ['a malformed line', (path) => writeFile(path, `${jsonl(runLoad('l1'))}{not json\n`)],
  ['an unreadable transcript', (path) => mkdir(path)],
  ['a missing transcript', async () => {}],
];

// hook stdin names the fixture transcript; hook() passes the run argument unless given another lane
const withLane = (fn, configText = null) => withDir(async (dir) => {
  if (configText !== null) await writeConfig(dir, configText);
  const transcript = join(dir, 'lead.jsonl');
  // tmpdir points inside the fixture so the block markers die with it
  const env = { CLAUDE_PROJECT_DIR: dir, TMPDIR: dir };
  const stdin = (extra = {}) => JSON.stringify({ session_id: 's', transcript_path: transcript, cwd: dir, ...extra });
  const hook = (mode, extra, lane = ['run'], more = {}) => {
    const run = cli([mode, ...lane], { input: stdin(extra), env: { ...env, ...more } });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  await fn({ dir, transcript, env, stdin, hook, write: (...entries) => writeFile(transcript, jsonl(...entries)) });
});

const ASK = { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' };
const reasonOf = (out) => JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
// the reader stamps its own date, so a run across midnight may carry the day before
const datedLike = (doc, reason) => reason === doc(afkMdPath(), localDate(new Date())) || reason === doc(afkMdPath(), localDate(new Date(Date.now() - 60_000)));

test('latestLoadIsRun: true only when the latest banner load carries the run mode line inside its injected block', () => {
  assert.equal(latestLoadIsRun(jsonl(t.prompt('u1', '/team-kit-run x'), runLoad('l1'), t.say('a1', 'hi'))), true);
  assert.equal(latestLoadIsRun(jsonl(createLoad('l1'), t.say('a1', 'hi'), runLoad('l2'))), true);
  assert.equal(latestLoadIsRun(jsonl(runLoad('l1'), t.say('a1', 'hi'), createLoad('l2'))), false);
  assert.equal(latestLoadIsRun(jsonl(runLoad('l1'), t.load('l2'))), false);
  assert.equal(latestLoadIsRun(jsonl(createLoad('l1'))), false);
  assert.equal(latestLoadIsRun(jsonl(t.prompt('u1', RUN_BLOCK), t.say('a1', RUN_BLOCK))), false);
  assert.equal(latestLoadIsRun(''), false);
  // a run mode line quoted in skill prose sits below the blank row that ends the block
  assert.equal(latestLoadIsRun(jsonl(loadOf('l1', CREATE_BLOCK, `A run prints:\n${RUN_MODE}\nand never asks.`))), false);
  assert.equal(latestLoadIsRun(jsonl(loadOf('l1', CREATE_BLOCK, `A run prints \`${RUN_MODE}\`.`))), false);
  // a crlf block still matches; the mode line counts as a whole row
  assert.equal(latestLoadIsRun(jsonl(loadOf('l1', RUN_BLOCK.replaceAll('\n', '\r\n')))), true);
  assert.equal(latestLoadIsRun(jsonl(loadOf('l1', lines('TeamKit config v1 · afk=false · autoRun=false', `${RUN_MODE} (quoted)`)))), false);
  // only a main-thread meta entry is a load, as in the banner-gate scan
  for (const patch of [{ isMeta: false }, { isSidechain: true }, { isCompactSummary: true }, { type: 'assistant' }]) {
    assert.equal(latestLoadIsRun(jsonl(createLoad('l1'), { ...runLoad('l2'), ...patch })), false, JSON.stringify(patch));
    assert.equal(latestLoadIsRun(jsonl(runLoad('l1'), { ...createLoad('l2'), ...patch })), true, JSON.stringify(patch));
  }
  // a bad line anywhere reads as not run
  assert.equal(latestLoadIsRun(`${jsonl(runLoad('l1'))}{not json\n`), false);
  assert.equal(latestLoadIsRun(`{not json\n${jsonl(runLoad('l1'))}`), false);
});

test('activeLane: run only for the run argument with a readable transcript whose latest load is a run load', async () => {
  await withLane(async ({ dir, transcript, write }) => {
    await write(runLoad('l1'), t.say('a1', 'hi'));
    const input = { transcript_path: transcript };
    assert.equal(activeLane('run', input), 'run');
    for (const lane of [undefined, null, ...NOT_RUN]) assert.equal(activeLane(lane, input), null, String(lane));
    for (const bad of [null, undefined, {}, { transcript_path: '' }, { transcript_path: 7 }, { transcript_path: join(dir, 'missing.jsonl') }, { transcript_path: dir }]) assert.equal(activeLane('run', bad), null, JSON.stringify(bad));
    await write(runLoad('l1'), createLoad('l2'));
    assert.equal(activeLane('run', input), null);
    await write(createLoad('l1'), runLoad('l2'));
    assert.equal(activeLane('run', input), 'run');
    await writeFile(transcript, `${jsonl(runLoad('l1'))}{not json\n`);
    assert.equal(activeLane('run', input), null);
  });
});

test('ask-gate run: with the run load latest, denies AskUserQuestion with the run reason whatever afk says, file absent included', async () => {
  const afkMd = afkMdPath();
  const date = '2026-12-10';
  assert.equal(runDenyReason(afkMd, date), docRunDeny(afkMd, date));
  assert.doesNotMatch(runDenyReason(afkMd, date), /\n/);
  const expected = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: docRunDeny(afkMd, date) } };
  for (const config of laneConfigs()) {
    for (const input of [{ tool_name: 'AskUserQuestion' }, {}, null]) {
      const out = askGateOutput(config, input, afkMd, date, 'run');
      assert.ok(out.endsWith('}\n'));
      assert.deepEqual(JSON.parse(out), expected);
    }
    assert.equal(askGateOutput(config, { tool_name: 'Bash' }, afkMd, date, 'run'), '');
  }
  for (const entries of [[t.prompt('u1', '/team-kit-run x'), runLoad('l1'), t.say('a1', 'hi')], [createLoad('l1'), t.say('a1', 'sealed'), runLoad('l2')]]) {
    await withLane(async ({ dir, hook, write }) => {
      await write(...entries);
      for (const text of [null, '{"afk": false}', '{"afk": false, "autoRun": true}', '{"afk": true,}', '{"afk": true}']) {
        if (text !== null) await writeConfig(dir, text);
        const { permissionDecision, permissionDecisionReason: reason } = JSON.parse(hook('ask-gate', ASK)).hookSpecificOutput;
        assert.equal(permissionDecision, 'deny', text);
        assert.ok(datedLike(docRunDeny, reason), reason);
        assert.equal(hook('ask-gate', { tool_name: 'Write' }), '', text);
      }
    });
  }
});

test('ask-gate run: a later create load, no load, a bad line, an unreadable or missing transcript, or no transcript_path is afk-governed as with no lane', async () => {
  const check = async ({ dir, hook }, extra, name) => {
    for (const text of [null, '{"afk": false}', '{"afk": false, "autoRun": true}', '{"afk": true,}']) {
      if (text !== null) await writeConfig(dir, text);
      assert.equal(hook('ask-gate', { ...ASK, ...extra }), '', `${name} ${text}`);
    }
    await writeConfig(dir, '{"afk": true}');
    assert.ok(datedLike(docDeny, reasonOf(hook('ask-gate', { ...ASK, ...extra }))), name);
  };
  for (const [name, prepare] of NOT_RUN_TRANSCRIPTS) {
    await withLane(async (lane) => {
      await prepare(lane.transcript);
      await check(lane, {}, name);
    });
  }
  await withLane(async (lane) => {
    await lane.write(runLoad('l1'));
    await check(lane, { transcript_path: undefined }, 'no transcript_path');
  });
});

test('ask-gate: no lane or an unknown lane keeps the afk-only gate', async () => {
  const afkMd = afkMdPath();
  const date = '2026-12-10';
  const ask = { tool_name: 'AskUserQuestion' };
  const on = resolveConfigFrom('{"afk": true}');
  for (const lane of [undefined, null, ...NOT_RUN]) {
    for (const config of [ABSENT, resolveConfigFrom('{"afk": false}'), resolveConfigFrom('{"afk": true,}')]) assert.equal(askGateOutput(config, ask, afkMd, date, lane), '');
    assert.equal(askGateOutput(on, ask, afkMd, date, lane), askGateOutput(on, ask, afkMd, date));
  }
  await withDir(async (dir) => {
    const gate = (...lane) => cli(['ask-gate', ...lane], { input: JSON.stringify(ask), env: { CLAUDE_PROJECT_DIR: dir } }).stdout;
    for (const text of [null, '{"afk": false}']) {
      if (text !== null) await writeConfig(dir, text);
      assert.equal(gate(), '', text);
      for (const lane of NOT_RUN) assert.equal(gate(lane), '', lane);
    }
    await writeConfig(dir, '{"afk": true}');
    for (const lane of [[], ...NOT_RUN.map((value) => [value])]) {
      assert.ok(reasonOf(gate(...lane)).startsWith('TeamKit afk=true (.claude/team-kit.local.json): no questions this session.'), lane[0]);
    }
  });
});

test('stop-nudge run: with the run load latest, nudges with the run text whatever afk says; stop_hook_active, a background task, HITL_RELAY=1 and unparsable stdin stay silent', async () => {
  const afkMd = afkMdPath();
  assert.equal(runNudgeText(afkMd), docRunNudge(afkMd));
  assert.doesNotMatch(runNudgeText(afkMd), /\n/);
  const expected = { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: docRunNudge(afkMd) } };
  for (const config of laneConfigs()) {
    for (const input of [{ hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [] }, {}, { background_tasks: 'none' }]) {
      const out = stopNudgeOutput(config, input, {}, afkMd, 'run');
      assert.ok(out.endsWith('}\n'));
      assert.deepEqual(JSON.parse(out), expected);
    }
    assert.deepEqual(JSON.parse(stopNudgeOutput(config, {}, { HITL_RELAY: '0' }, afkMd, 'run')), expected);
    assert.equal(stopNudgeOutput(config, { stop_hook_active: true }, {}, afkMd, 'run'), '');
    assert.equal(stopNudgeOutput(config, { background_tasks: [{ id: 'b1' }] }, {}, afkMd, 'run'), '');
    assert.equal(stopNudgeOutput(config, {}, { HITL_RELAY: '1' }, afkMd, 'run'), '');
    assert.equal(stopNudgeOutput(config, null, {}, afkMd, 'run'), '');
  }
  await withLane(async ({ dir, env, stdin, hook, write }) => {
    await write(t.prompt('u1', '/team-kit-run x'), runLoad('l1'), t.say('a1', 'hi'));
    for (const text of [null, '{"afk": false}', '{"afk": true,}', '{"afk": true, "autoRun": true}']) {
      if (text !== null) await writeConfig(dir, text);
      assert.deepEqual(JSON.parse(hook('stop-nudge', { hook_event_name: 'Stop', stop_hook_active: false })), expected, text);
      for (const extra of [{ stop_hook_active: true }, { background_tasks: [{}] }]) assert.equal(hook('stop-nudge', extra), '', `${text} ${JSON.stringify(extra)}`);
      assert.equal(cli(['stop-nudge', 'run'], { input: stdin(), env: { ...env, HITL_RELAY: '1' } }).stdout, '', text);
      // unparsable stdin names no transcript and is silent whatever governs it
      for (const input of ['', 'not json', '[1]', '"x"']) {
        const silent = cli(['stop-nudge', 'run'], { input, env });
        assert.equal(silent.status, 0);
        assert.equal(silent.stdout, '', `${text} ${input}`);
      }
    }
  });
});

test('stop-nudge run: a later create load, no load, a bad line, an unreadable or missing transcript, or no transcript_path is afk-governed as with no lane', async () => {
  const afkNudge = `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: docNudge(afkMdPath()) } })}\n`;
  const check = async ({ dir, hook }, extra, name) => {
    for (const text of [null, '{"afk": false}', '{"afk": false, "autoRun": true}', '{"afk": true,}']) {
      if (text !== null) await writeConfig(dir, text);
      assert.equal(hook('stop-nudge', extra), '', `${name} ${text}`);
    }
    await writeConfig(dir, '{"afk": true}');
    assert.equal(hook('stop-nudge', extra), afkNudge, name);
    assert.equal(hook('stop-nudge', extra, []), afkNudge, name);
  };
  for (const [name, prepare] of NOT_RUN_TRANSCRIPTS) {
    await withLane(async (lane) => {
      await prepare(lane.transcript);
      await check(lane, {}, name);
    });
  }
  await withLane(async (lane) => {
    await lane.write(runLoad('l1'));
    await check(lane, { transcript_path: undefined }, 'no transcript_path');
  });
});

test('stop-nudge: no lane or an unknown lane keeps the afk-only nudge', async () => {
  const afkMd = afkMdPath();
  const on = resolveConfigFrom('{"afk": true}');
  for (const lane of [undefined, null, ...NOT_RUN]) {
    for (const config of [ABSENT, resolveConfigFrom('{"afk": false}'), resolveConfigFrom('{"afk": true,}')]) assert.equal(stopNudgeOutput(config, {}, {}, afkMd, lane), '');
    assert.equal(stopNudgeOutput(on, {}, {}, afkMd, lane), stopNudgeOutput(on, {}, {}, afkMd));
  }
  await withDir(async (dir) => {
    const stop = (...lane) => cli(['stop-nudge', ...lane], { input: '{}', env: { CLAUDE_PROJECT_DIR: dir } }).stdout;
    for (const text of [null, '{"afk": false}']) {
      if (text !== null) await writeConfig(dir, text);
      assert.equal(stop(), '', text);
      for (const lane of NOT_RUN) assert.equal(stop(lane), '', lane);
    }
    await writeConfig(dir, '{"afk": true}');
    const plain = stop();
    assert.deepEqual(JSON.parse(plain), { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: docNudge(afkMd) } });
    for (const lane of NOT_RUN) assert.equal(stop(lane), plain, lane);
  });
});

test('ask-gate and stop-nudge: without the run argument a copy stays silent while the latest load is a run load, and is afk-governed again after a later create load', async () => {
  await withLane(async ({ dir, hook, write }) => {
    await write(t.prompt('u1', '/team-kit-run x'), runLoad('l1'), t.say('a1', 'hi'));
    const lanes = [[], ...NOT_RUN.map((value) => [value])];
    for (const lane of lanes) {
      assert.equal(hook('ask-gate', ASK, lane), '', lane[0]);
      assert.equal(hook('stop-nudge', {}, lane), '', lane[0]);
    }
    await writeConfig(dir, '{"afk": true}');
    for (const lane of lanes) {
      assert.equal(hook('ask-gate', ASK, lane), '', lane[0]);
      assert.equal(hook('stop-nudge', {}, lane), '', lane[0]);
    }
    await write(t.prompt('u1', '/team-kit-run x'), runLoad('l1'), t.say('a1', 'hi'), t.prompt('u2', '/team-kit-create y'), createLoad('l2'), t.say('a2', 'hi'));
    for (const lane of lanes) {
      assert.ok(datedLike(docDeny, reasonOf(hook('ask-gate', ASK, lane))), lane[0]);
      assert.deepEqual(JSON.parse(hook('stop-nudge', {}, lane)), { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: docNudge(afkMdPath()) } }, lane[0]);
    }
  });
});

test('banner run: the run mode line replaces the mode line and the run note the afk note, printed whatever afk says unless a warning is present; no lane or an unknown lane prints the earlier bytes', async () => {
  const malformed = '{"afk": true,}';
  // config text, head rows, then the no-lane mode line and tail, then the run tail
  const cases = [
    [null, ['TeamKit config v1 · afk=false · autoRun=false', 'source: .claude/team-kit.local.json (absent — defaults)'], INTERACTIVE_LONG, [], [RUN_NOTE]],
    ['{"afk": false, "autoRun": false}', ['TeamKit config v1 · afk=false · autoRun=false', 'source: .claude/team-kit.local.json'], INTERACTIVE_LONG, [], [RUN_NOTE]],
    ['{"afk": false, "autoRun": true}', ['TeamKit config v1 · afk=false · autoRun=true', 'source: .claude/team-kit.local.json'], INTERACTIVE_SEALED, [], [RUN_NOTE]],
    ['{"afk": true}', ['TeamKit config v1 · afk=true · autoRun=false', 'source: .claude/team-kit.local.json (autoRun absent — default false)'], AFK_DECISION, [NOTE], [RUN_NOTE]],
    ['{"afk": true, "autoRun": true}', ['TeamKit config v1 · afk=true · autoRun=true', 'source: .claude/team-kit.local.json'], AFK_EVERY, [NOTE], [RUN_NOTE]],
    [malformed, ['TeamKit config v1 · afk=false · autoRun=false', 'source: .claude/team-kit.local.json', `WARNING: not valid JSON (${collapsedParseMessage(malformed)}) — both flags forced false`], INTERACTIVE_SHORT, [], []],
    ['{"afk": true, "autorun": true}', ['TeamKit config v1 · afk=true · autoRun=false', 'source: .claude/team-kit.local.json', 'WARNING: unknown key "autorun" ignored — did you mean "autoRun"?'], AFK_DECISION, [], []],
  ];
  for (const [text, head, mode, tail, runTail] of cases) {
    await withDir(async (dir) => {
      if (text !== null) await writeConfig(dir, text);
      const config = resolveConfig(dir);
      const expected = lines(...head, RUN_MODE, ...runTail);
      assert.equal(renderBanner(config, 'run'), expected, text);
      const run = cli(['banner', dir, 'run']);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, expected, text);
      assert.ok(!run.stdout.includes(NOTE), text);
      assert.ok(!run.stdout.includes(dir), run.stdout);
      assert.doesNotMatch(run.stdout, /\d{4}-\d{2}-\d{2}|\d{2}:\d{2}/);
      const before = lines(...head, mode, ...tail);
      assert.ok(!before.includes(RUN_NOTE), text);
      assert.equal(renderBanner(config), before, text);
      assert.equal(cli(['banner', dir]).stdout, before, text);
      for (const lane of [null, ...NOT_RUN]) assert.equal(renderBanner(config, lane), before, `${text} ${lane}`);
      for (const lane of ['create', 'RUN']) assert.equal(cli(['banner', dir, lane]).stdout, before, `${text} ${lane}`);
    });
  }
  await withDir(async (dir) => {
    await writeConfig(dir, '{"afk": false, "autoRun": true}');
    const env = { CLAUDE_PROJECT_DIR: dir };
    const inDir = ['TeamKit config v1 · afk=false · autoRun=true', 'source: .claude/team-kit.local.json'];
    const elsewhere = ['TeamKit config v1 · afk=false · autoRun=false', 'source: .claude/team-kit.local.json (absent — defaults)'];
    // the lane sits after the project dir: a blank dir still falls back, a lone run is a project dir
    assert.equal(cli(['banner', '', 'run'], { env }).stdout, lines(...inDir, RUN_MODE, RUN_NOTE));
    assert.equal(cli(['banner', 'run'], { env, cwd: dir }).stdout, lines(...elsewhere, INTERACTIVE_LONG));
    // an unquoted project path with a space arrives split: the lane is the last argument, the first piece stays the project dir
    assert.equal(cli(['banner', dir, 'b', 'run'], { env }).stdout, lines(...inDir, RUN_MODE, RUN_NOTE));
    assert.equal(cli(['banner', join(dir, 'a'), 'b', 'run'], { env }).stdout, lines(...elsewhere, RUN_MODE, RUN_NOTE));
    for (const rest of [['b'], ['run', 'b'], ['b', 'RUN']]) assert.equal(cli(['banner', dir, ...rest], { env }).stdout, lines(...inDir, INTERACTIVE_SEALED), rest.join(' '));
  });
});

test('symlinked run reader accepts the run lane on banner, ask-gate and stop-nudge', async () => {
  const afkMd = afkMdPath();
  const link = join(here, '..', '..', 'team-kit-run', 'scripts', 'teamkit-config.mjs');
  assert.ok(lstatSync(link).isSymbolicLink(), link);
  await withLane(async ({ dir, stdin, write }) => {
    await write(t.prompt('u1', '/team-kit-run x'), runLoad('l1'), t.say('a1', 'hi'));
    const env = { ...baseEnv(), CLAUDE_PROJECT_DIR: dir };
    const run = (args, input = '') => spawnSync(process.execPath, [link, ...args], { input, env, encoding: 'utf8' });

    const banner = run(['banner', dir, 'run']);
    assert.equal(banner.status, 0, banner.stderr);
    assert.equal(banner.stdout, lines('TeamKit config v1 · afk=false · autoRun=false', 'source: .claude/team-kit.local.json (autoRun absent — default false)', RUN_MODE, RUN_NOTE));

    const ask = run(['ask-gate', 'run'], stdin(ASK));
    assert.equal(ask.status, 0, ask.stderr);
    const reason = reasonOf(ask.stdout);
    assert.ok(datedLike(docRunDeny, reason), reason);
    assert.ok(reason.includes(`${afkMd} §Run `), reason);

    const stop = run(['stop-nudge', 'run'], stdin());
    assert.equal(stop.status, 0, stop.stderr);
    assert.deepEqual(JSON.parse(stop.stdout), { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: docRunNudge(afkMd) } });

    assert.equal(run(['ask-gate'], stdin(ASK)).stdout, '');
    assert.equal(run(['stop-nudge'], stdin()).stdout, '');
    assert.equal(run(['ask-gate', 'run'], JSON.stringify(ASK)).stdout, '');
    assert.equal(run(['stop-nudge', 'run'], '{}').stdout, '');
  }, '{"afk": false}');
});

test('debug log: the entry names the lane that governed the call — run for a run banner, and for a run hook only while the latest load is a run load', async () => {
  await withLane(async ({ dir, stdin, write }) => {
    await write(t.prompt('u1', '/team-kit-run x'), runLoad('l1'), t.say('a1', 'hi'));
    const log = join(dir, 'teamkit-log.jsonl');
    const calls = [
      [['banner', dir, 'run'], '', { mode: 'banner', lane: 'run', emitted: 'banner' }],
      [['banner', dir, 'b', 'run'], '', { mode: 'banner', lane: 'run', emitted: 'banner' }],
      [['banner', dir], '', { mode: 'banner', lane: null, emitted: 'banner' }],
      [['banner', dir, 'create'], '', { mode: 'banner', lane: null, emitted: 'banner' }],
      [['ask-gate', 'run'], stdin(ASK), { mode: 'ask-gate', lane: 'run', emitted: 'deny' }],
      [['ask-gate', 'run'], JSON.stringify(ASK), { mode: 'ask-gate', lane: null, emitted: 'none' }],
      [['ask-gate'], stdin(ASK), { mode: 'ask-gate', lane: null, emitted: 'none' }],
      [['ask-gate', 'RUN'], stdin(ASK), { mode: 'ask-gate', lane: null, emitted: 'none' }],
      [['stop-nudge', 'run'], stdin(), { mode: 'stop-nudge', lane: 'run', emitted: 'nudge' }],
      [['stop-nudge', 'run'], stdin({ stop_hook_active: true }), { mode: 'stop-nudge', lane: 'run', emitted: 'none' }],
      [['stop-nudge', 'run'], '{}', { mode: 'stop-nudge', lane: null, emitted: 'none' }],
      [['stop-nudge'], stdin(), { mode: 'stop-nudge', lane: null, emitted: 'none' }],
      [['banner-gate', 'run'], '{}', { mode: 'banner-gate', lane: null, emitted: 'none' }],
      [['nope', 'run'], '', { mode: 'unknown', lane: null, emitted: 'none' }],
    ];
    for (const [args, input] of calls) {
      const logged = cli(args, { input, env: { CLAUDE_PROJECT_DIR: dir, TEAMKIT_CONFIG_LOG: log }, cwd: dir });
      assert.equal(logged.status, 0, logged.stderr);
    }
    const entries = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.deepEqual(entries.map(({ mode, lane, emitted, afk }) => ({ mode, lane, emitted, afk })), calls.map(([, , expected]) => ({ ...expected, afk: false })));
  }, '{"afk": false}');
});

// run stop check: the efforts a run wrote build-state.md in go through the decision-panel check
const LEDGER = "# Build state\n\n## Orchestrator rulings (PD-n)\n\n| PD-3 | adopt the worker's option; UNRATIFIED (afk, 2026-12-11); card: afk-adoptions.md#a-1-export-route |\n";
// the ledger with no adoption row: a row that says UNRATIFIED (afk with no marker and no card fails the check by itself
const NO_ROW = LEDGER.replace('; UNRATIFIED (afk, 2026-12-11); card: afk-adoptions.md#a-1-export-route', '');
// a run adoption as afk.md §Record writes its card, with no Panel field: the adoption no panel saw
const cardOf = (k, slug) => lines(
  `## A-${k} ${slug}`,
  '',
  '| Field | Value |',
  '|---|---|',
  '| Status | UNRATIFIED (afk, 2026-12-11) |',
  '| Gate | team-kit-run § Autonomy contract, BLOCKED after failed triage — afk.md §Gates #18 |',
  `| Map row | D-${k} ${slug} |`,
  '| Written under it | build-state.md → Orchestrator rulings PD-3; coder/progress.md §T-4 |',
  '| Authority | run unattended default — standing work authorization, not approval |',
  '',
  `Scope: ${slug}`,
);
// an effort folder of the fixture project: a ledger with no adoption row, and one run card with no Panel per slug. the ledger links the first card, and none where the store holds none: a row that links a card the store lacks fails the check
const effortIn = async (dir, effort, slugs = []) => {
  const session = join(dir, 'team-session', effort);
  await mkdir(session, { recursive: true });
  await writeFile(join(session, 'build-state.md'), slugs.length > 0 ? LEDGER.replace('a-1-export-route', `a-1-${slugs[0]}`) : NO_ROW);
  if (slugs.length > 0) await writeFile(join(session, 'afk-adoptions.md'), `# afk adoptions — ${effort}\n\n${slugs.map((slug, i) => cardOf(i + 1, slug)).join('\n')}`);
  return session;
};
const ledgerOf = (dir, effort) => join(dir, 'team-session', effort, 'build-state.md');
const bash = (id, command) => t.use(id, 'Bash', { command });
const PANEL_SCRIPT = 'node .claude/skills/team-kit-run/scripts/decision-panel.mjs';
const blockHead = (effort, session) => `TeamKit run: the decision-panel check fails for ${effort} (${PANEL_SCRIPT} check ${session}). An adoption in a run rests on a panel verdict (.claude/skills/team-kit-run/references/decision-panel.md); no adopt verdict parks.`;
const BLOCK_LAST = `For each line: record what it lacks (the verdict path, the marker, the card's Panel field, the quoted conditions), or run the brief, or PARK the item into Blocked on you and say so in the final message: its row loses the marker and the adopt verdict's panel: cite, its card takes Status PARKED, a journal fault is voided (${PANEL_SCRIPT} void <abs session> <decisionId>). Each set of FAIL lines blocks one stop; check again after a fix.`;

test('sessionsOf: the efforts whose build-state.md the run wrote after its latest run load — a Write, an Edit and a shell writer count; with no ledger write seen, the effort the run load\'s arguments name, else the one effort whose folder the lead wrote a file in; what the run only read, and a script given a ledger, name no effort', async () => {
  await withDir(async (dir) => {
    for (const effort of ['e0', 'e1', 'e2', '_observability']) await effortIn(dir, effort);
    // a ledger one folder up, where an effort named .. would point
    await writeFile(join(dir, 'build-state.md'), LEDGER);
    const path = ledgerOf(dir, 'e1');
    const write = (id, effort = 'e1') => t.use(id, 'Write', { file_path: ledgerOf(dir, effort), content: 'x' });
    // the lead's own write of a file in an effort's folder that is not its ledger
    const fileIn = (id, effort, name = 'orchestrator/run-log.md') => t.use(id, 'Write', { file_path: join(dir, 'team-session', effort, name), content: 'x' });
    const after = (...entries) => sessionsOf([t.prompt('u1', '/team-kit-run x'), runLoad('l1'), ...entries], dir);
    assert.deepEqual(after(write('a1')), ['e1']);
    assert.deepEqual(after(t.use('a1', 'Edit', { file_path: path, old_string: 'a', new_string: 'b' })), ['e1']);
    // shell writers: a redirect, a writer after a pipe, sed in place, a here-doc redirected into the ledger, a move onto it, a copy and a redirect inside a subshell, and VAR=value words before a writer
    for (const command of [
      `cat row.md >> ${path}`,
      `printf 'row\\n' | tee -a ${path}`,
      `sed -i '' 's/open/closed/' ${path}`,
      `cat <<'EOF' >> ${path}\n| PD-4 | row |\nEOF`,
      `awk '{print}' ${path} > ${join(dir, 'x')} && mv ${join(dir, 'x')} ${path}`,
      `(cd ${dir} && cp draft.md team-session/e1/build-state.md)`,
      `(cd ${dir} && cat row.md >> team-session/e1/build-state.md)`,
      `LC_ALL=C sed -i '' 's/open/closed/' ${path}`,
      `printf 'row\\n' >> ${path} # PD-4`,
      `# append the row\ncat row.md >> ${path}`,
      `cd ${dir} && A=1 B=2 tee team-session/e1/build-state.md < draft.md`,
    ]) assert.deepEqual(after(bash('a1', command)), ['e1'], command);
    // a quoted path: the repl shell helper quotes each interpolated value, so the folder alone may sit in quotes
    assert.deepEqual(after(bash('a1', `cat row.md >> '${join(dir, 'team-session', 'e1')}'/build-state.md`)), ['e1']);
    assert.deepEqual(after(bash('a1', `cp draft.md "${path}"`)), ['e1']);
    // what a run only read is never its effort. a read, a search and the reader commands; a redirect elsewhere, a copy out of the ledger, a copy beside it, a ledger a writer takes on stdin, a sed script, quoted prose, a comment and a here-doc body that name it; a script or an interpreter given it, which may write it or only read it; a write the reader cannot see; the lead's own text and a prompt
    const reads = [
      t.use('a1', 'Read', { file_path: path }),
      t.use('a1', 'Grep', { pattern: 'PD-', path }),
      ...[
        `cat ${path}`,
        `rg -n "adoption:" ${path} > ${join(dir, 'rows.txt')}`,
        `grep -c PD- ${path}`,
        `wc -l ${path}`,
        `head -5 ${path}`,
        `tail -n 20 ${path}`,
        `git diff --stat -- ${path}`,
        `ls -la ${path}`,
        `cp ${path} ${join(dir, 'copy.md')}`,
        `cp ${path} ${path}.bak`,
        `cp -t ${join(dir, 'out')} ${path}`,
        `cp draft.md ${join(dir, 'copy.md')} # beside ${path}`,
        `# rows go > ${path}\ncat ${path}`,
        `tee ${join(dir, 'copy.md')} < ${path}`,
        `sed -i '' 's#team-session/e1/build-state.md#ledger#' ${join(dir, 'notes.md')}`,
        `sed -i '' 's|TODO|read ${path} first|' ${join(dir, 'notes.md')}`,
        `echo "rows go > ${path} at the end" | tee -a ${join(dir, 'notes.md')}`,
        `node scripts/notify.mjs "the rows are in ${path}"`,
        `cat <<'EOF' > notes.md\ncp draft.md ${path}\nEOF`,
        `node scripts/report.mjs ${path}`,
        `python3 -I tools/parse.py '${path}'`,
        `bash scripts/lint-ledger.sh ${path}`,
        'NODE_ENV=x node ledger.mjs team-session/e1/build-state.md',
        "python3 - <<'PY'\nopen('team-session/e1/build-state.md', 'a').write('row')\nPY",
        'cd team-session/e1 && printf x >> build-state.md',
        `S=team-session/e1; cat >> "$S/build-state.md" <<EOF\nrow\nEOF`,
      ].map((command) => bash('a1', command)),
      t.use('a1', 'MultiEdit', { file_path: path, edits: [] }),
      t.use('a1', 'REPL', { code: `await write('${path}', 'x')` }),
      t.say('a1', `I wrote ${path}`),
      t.prompt('u2', `append the row to ${path}`),
    ];
    for (const entry of reads) {
      const shown = JSON.stringify(entry.message.content);
      assert.deepEqual(after(entry), [], shown);
      // beside a write of another effort's ledger, or of a file in its folder, they add no effort
      assert.deepEqual(after(write('a0', 'e2'), entry), ['e2'], shown);
      assert.deepEqual(after(fileIn('a0', 'e2'), entry), ['e2'], shown);
    }
    // no ledger write seen: the one effort whose folder the lead's own Write or Edit put a file in
    assert.deepEqual(after(fileIn('a1', 'e1', 'afk-adoptions.md')), ['e1']);
    assert.deepEqual(after(t.use('a1', 'Edit', { file_path: join(dir, 'team-session', 'e1', 'orchestrator', 'run-log.md'), old_string: 'a', new_string: 'b' })), ['e1']);
    assert.deepEqual(after(fileIn('a1', 'e1'), fileIn('a2', 'e1', 'map.md')), ['e1']);
    // files in two efforts' folders and no ledger write: neither. a ledger write decides whatever else was written
    assert.deepEqual(after(fileIn('a1', 'e1'), fileIn('a2', 'e2')), []);
    assert.deepEqual(after(fileIn('a1', 'e1'), fileIn('a2', 'e2'), write('a3', 'e2')), ['e2']);
    assert.deepEqual(after(write('a1', 'e2'), fileIn('a2', 'e1')), ['e2']);
    // a folder with no ledger in this project, the audit folder and a file beside the effort folders are no effort
    assert.deepEqual(after(fileIn('a1', 'e1'), fileIn('a2', 'gone'), fileIn('a3', '_observability'), t.use('a4', 'Write', { file_path: join(dir, 'team-session', 'FREEZE-WINDOWS.md'), content: 'x' })), ['e1']);
    // no ledger write seen: the effort the run load's arguments name first, when the project holds its ledger. the session dir as a path, with a slash, with prose after it, wrapped inside a word by the paste, relative; or the bare name, with prose after it or on the next line
    const named = (args, ...entries) => sessionsOf([t.prompt('u1', '/team-kit-run x'), runLoadFor('l1', args), ...entries], dir);
    const e1Dir = join(dir, 'team-session', 'e1');
    for (const args of [e1Dir, `${e1Dir}/`, `${e1Dir} -- fresh orchestrator boot (build-state.md PD-11)`, `${dir}/team-sessio\n  n/e1/`, `${dir}/team-session/e\n  1`, 'team-session/e1', 'e1', 'e1 — continue; user turn: "approve 1 and 2"', 'e1\ncontinue from team-session/e2/build-state.md']) assert.deepEqual(named(args), ['e1'], args);
    // the arguments decide before the own-folder tier, whatever folders the lead wrote in; a seen ledger write decides before the arguments
    assert.deepEqual(named('e1', fileIn('a1', 'e2')), ['e1']);
    assert.deepEqual(named('e1', fileIn('a1', 'e2'), fileIn('a2', 'e0')), ['e1']);
    assert.deepEqual(named('e1', write('a1', 'e2')), ['e2']);
    // arguments that name no effort of this project leave it to the own-folder tier: none, another word first, a folder with no ledger, the audit folder, the folder of the efforts, a path that is not the first word
    for (const args of ['', 'continue e1', 'gone', '_observability', '..', 'team-session/', `continue the run in ${e1Dir}`]) {
      assert.deepEqual(named(args), [], args);
      assert.deepEqual(named(args, fileIn('a1', 'e2')), ['e2'], args);
    }
    // the arguments are the latest run load's own
    assert.deepEqual(sessionsOf([runLoadFor('l1', 'e0'), t.prompt('u2', '/team-kit-run'), runLoad('l2')], dir), []);
    assert.deepEqual(sessionsOf([runLoadFor('l1', 'e0'), t.prompt('u2', '/team-kit-run e1'), runLoadFor('l2', 'e1')], dir), ['e1']);
    assert.deepEqual(after(fileIn('a1', 'gone'), t.use('a2', 'Write', { file_path: join(dir, 'notes', 'e1', 'x.md'), content: 'x' })), []);
    // a call that failed wrote nothing; a subagent's call is not the run's
    assert.deepEqual(after(write('a1'), t.result('a1', 'File has not been read yet', true)), []);
    assert.deepEqual(after(fileIn('a1', 'e1'), t.result('a1', 'File has not been read yet', true)), []);
    assert.deepEqual(after(write('a1'), t.result('a1', 'ok')), ['e1']);
    assert.deepEqual(after({ ...write('a1'), isSidechain: true }), []);
    assert.deepEqual(after({ ...fileIn('a1', 'e1'), isSidechain: true }), []);
    // each effort once, in the order first written; the audit folder and an effort with no ledger in this project are none
    assert.deepEqual(after(write('a1', 'e2'), write('a2'), write('a3', 'e2')), ['e2', 'e1']);
    assert.deepEqual(after(write('a1', '_observability'), write('a2', 'gone'), t.use('a3', 'Write', { file_path: `${dir}/team-session/../build-state.md`, content: 'x' }), t.use('a4', 'Write', { file_path: '/elsewhere/team-session/e9/build-state.md', content: 'x' })), []);
    // entries before the latest run load are an earlier run's; a later create load, or no load, ends the run lane
    assert.deepEqual(sessionsOf([runLoad('l1'), write('a1', 'e0'), t.prompt('u2', '/team-kit-run y'), runLoad('l2'), write('a2')], dir), ['e1']);
    assert.deepEqual(sessionsOf([runLoad('l1'), fileIn('a1', 'e0'), t.prompt('u2', '/team-kit-run y'), runLoad('l2'), fileIn('a2', 'e1')], dir), ['e1']);
    assert.deepEqual(sessionsOf([runLoad('l1'), write('a1'), createLoad('l2')], dir), []);
    assert.deepEqual(sessionsOf([runLoad('l1'), createLoad('l2'), write('a1')], dir), []);
    assert.deepEqual(sessionsOf([t.prompt('u1', 'hello'), write('a1')], dir), []);
    assert.deepEqual(sessionsOf([], dir), []);
  });
});

test('panelBlockText: null unless a check fails; at most 3 failing efforts are named in full with their check commands and the rest counted in one line, at most 8 FAIL lines over them, each cut to 200 chars — 16 lines in total — and it ends with what to do', () => {
  const fails = (n) => Array.from({ length: n }, (_, i) => `FAIL: afk-adoptions.md:${5 + i} A-${i + 1} x — y`);
  const at = (effort) => `/p/team-session/${effort}`;
  const checked = (effort, code, n) => ({ effort, dir: at(effort), code, fails: fails(n) });
  const head = (effort) => blockHead(effort, at(effort));
  assert.equal(panelBlockText([]), null);
  // 2 is the check's usage exit: it read no session, so it found no failure. an effort whose ledger could not be read has no code
  assert.equal(panelBlockText([checked('e1', 0, 0), checked('e2', 2, 0), { effort: 'e3', dir: at('e3'), note: 'ledger unreadable' }]), null);
  assert.equal(panelBlockText([checked('e1', 1, 1)]), [head('e1'), ...fails(1), BLOCK_LAST].join('\n'));
  assert.equal(panelBlockText([checked('e1', 1, 8)]), [head('e1'), ...fails(8), BLOCK_LAST].join('\n'));
  assert.equal(panelBlockText([checked('e1', 1, 11)]), [head('e1'), ...fails(8), '+3 more FAIL lines', BLOCK_LAST].join('\n'));
  // the 8 lines are counted over every effort: a later effort keeps its first line, with the command that prints its lines
  assert.equal(panelBlockText([checked('e1', 1, 6), checked('e2', 0, 0), checked('e3', 1, 5), checked('e4', 1, 1)]), [head('e1'), ...fails(6), head('e3'), ...fails(2), '+3 more FAIL lines', head('e4'), '+1 more FAIL lines', BLOCK_LAST].join('\n'));
  // a long line is cut to 200 chars
  const long = `FAIL: build-state.md:7 adoption: impl streak 1 — ${'x'.repeat(400)}`;
  const cut = panelBlockText([{ effort: 'e1', dir: at('e1'), code: 1, fails: [long, 'x'.repeat(200)] }]).split('\n');
  assert.deepEqual([cut[1], cut[2]], [`${long.slice(0, 199)}…`, 'x'.repeat(200)]);
  // whatever the checks say, the text stays inside 3 KB before the run nudge
  const worst = panelBlockText(['e1', 'e2', 'e3'].map((effort) => ({ effort, dir: `/Volumes/DriveHard/samelie-monorepo/team-session/20261210-property-bundle-pt3-s2b-uk-${effort}`, code: 1, fails: Array(40).fill(long) })));
  assert.ok(Buffer.byteLength(worst) < 3200, String(Buffer.byteLength(worst)));
  // a fourth failing effort and every one after it share one line, with no name and no command
  const five = ['e1', 'e2', 'e3', 'e4', 'e5'].map((effort) => checked(effort, 1, 1));
  assert.equal(panelBlockText(five), [...five.slice(0, 3).flatMap(({ effort }) => [head(effort), ...fails(1)]), '+2 more efforts fail the check: a later stop names them', BLOCK_LAST].join('\n'));
  assert.equal(panelBlockText([checked('e0', 0, 0), ...five.slice(0, 4)]).split('\n').at(-2), '+1 more efforts fail the check: a later stop names them');
  // the total bound, whatever the number of efforts and of FAIL lines: 3 first lines, 8 FAIL lines of 200 chars, 3 "+N more FAIL lines", the line for the other efforts and the last line. with effort names of 64 chars (the longest real one has 63) under this project's path that is inside 3.6 KB before the run nudge
  const wide = (i) => `20261025-mono-cal-customer-api-validation-ledger-repair-preview-${i}`.slice(0, 64);
  for (const count of [4, 30, 1000]) {
    const most = panelBlockText(Array.from({ length: count }, (_, i) => ({ effort: wide(i), dir: `/Volumes/DriveHard/samelie-monorepo/team-session/${wide(i)}`, code: 1, fails: Array(40).fill(long) })));
    assert.equal(most.split('\n').length, 16, String(count));
    assert.ok(Buffer.byteLength(most) < 3600, `${count}: ${Buffer.byteLength(most)}`);
  }
  // the files the text names exist
  for (const cited of ['references/decision-panel.md', 'scripts/decision-panel.mjs']) assert.ok(existsSync(join(here, '..', '..', 'team-kit-run', cited)), cited);
});

test('stop-nudge run: a block text blocks the stop with the text ahead of the run nudge; with none, off the run lane or behind a guard the bytes are the ones printed without it', () => {
  const afkMd = afkMdPath();
  const block = `${blockHead('e1')}\nFAIL: afk-adoptions.md:3 A-1 export-route — x\n${BLOCK_LAST}`;
  for (const config of laneConfigs()) {
    for (const input of [{ hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [] }, {}, { background_tasks: 'none' }]) {
      assert.equal(stopNudgeOutput(config, input, {}, afkMd, 'run', block), `${JSON.stringify({ decision: 'block', reason: `${block}\n\n${docRunNudge(afkMd)}` })}\n`);
    }
    for (const none of [null, undefined, '', ' \n']) assert.equal(stopNudgeOutput(config, {}, {}, afkMd, 'run', none), stopNudgeOutput(config, {}, {}, afkMd, 'run'), JSON.stringify(none));
    // a hook continuation is blocked too: runStop hands it a block only for a set no stop has told yet
    assert.equal(stopNudgeOutput(config, { stop_hook_active: true }, {}, afkMd, 'run', block), stopNudgeOutput(config, {}, {}, afkMd, 'run', block));
    // a text takes the place of the run nudge, never of a block, and '' says nothing
    assert.deepEqual(JSON.parse(stopNudgeOutput(config, {}, {}, afkMd, 'run', null, 'open: AC-1')), { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'open: AC-1' } });
    assert.equal(stopNudgeOutput(config, {}, {}, afkMd, 'run', null, ''), '');
    assert.equal(stopNudgeOutput(config, { stop_hook_active: true }, {}, afkMd, 'run', null, 'open: AC-1'), '');
    assert.equal(stopNudgeOutput(config, {}, {}, afkMd, 'run', block, ''), stopNudgeOutput(config, {}, {}, afkMd, 'run', block));
    assert.equal(stopNudgeOutput(config, { background_tasks: [{ id: 'b1' }] }, {}, afkMd, 'run', block), '');
    assert.equal(stopNudgeOutput(config, {}, { HITL_RELAY: '1' }, afkMd, 'run', block), '');
    assert.equal(stopNudgeOutput(config, null, {}, afkMd, 'run', block), '');
    for (const lane of [undefined, null, ...NOT_RUN]) {
      assert.equal(stopNudgeOutput(config, {}, {}, afkMd, lane, block), stopNudgeOutput(config, {}, {}, afkMd, lane), String(lane));
      assert.equal(stopNudgeOutput(config, {}, {}, afkMd, lane, null, ''), stopNudgeOutput(config, {}, {}, afkMd, lane), String(lane));
    }
  }
});

// the lead's call that wrote the effort's ledger: the stop check finds the effort from it
const wrote = (id, dir, effort) => t.use(id, 'Edit', { file_path: ledgerOf(dir, effort), old_string: 'a', new_string: 'b' });
const runNudgeOut = (afkMd = afkMdPath()) => `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: docRunNudge(afkMd) } })}\n`;
const blockOut = (...rows) => `${JSON.stringify({ decision: 'block', reason: `${rows.join('\n')}\n\n${docRunNudge(afkMdPath())}` })}\n`;
const auditPath = (dir) => join(dir, 'team-session', '_observability', 'panel-check.ndjson');
// the audit rows without their timestamp, which each must carry first
const auditOf = async (dir) => {
  if (!existsSync(auditPath(dir))) return [];
  return (await readFile(auditPath(dir), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)).map(({ ts, ...rest }, i, rows) => {
    assert.ok(!Number.isNaN(Date.parse(ts)), ts);
    assert.equal(Object.keys(rows[i])[0], 'ts');
    return rest;
  });
};
const STOP = { hook_event_name: 'Stop', stop_hook_active: false };

test('stop-nudge run: a failing decision-panel check blocks the stop — the reason carries the FAIL line and the run nudge, the stop that comes back is silent, and each checked stop leaves an audit row', async () => {
  await withLane(async ({ dir, env, stdin, hook, write }) => {
    const session = await effortIn(dir, 'e1', ['export-route']);
    await write(t.prompt('u1', '/team-kit-run x'), runLoad('l1'), wrote('a1', dir, 'e1'), t.say('a2', 'run ended'));
    // the real hole: an adoption with a card and no Panel verdict
    const fail = 'FAIL: afk-adoptions.md:3 A-1 export-route — the card names no Panel verdict: an adoption rests on a panel verdict; cite it, or park the item';
    assert.deepEqual(checkSession(session), { code: 1, out: [fail] });
    const blocked = blockOut(blockHead('e1', session), fail, BLOCK_LAST);
    // each of these stops is the first of its lead: a marker folder of its own
    const fresh = async () => ({ TMPDIR: await mkdtemp(join(dir, 'tmp-')) });
    let told;
    for (const text of [null, '{"afk": false}', '{"afk": true,}', '{"afk": true, "autoRun": true}']) {
      if (text !== null) await writeConfig(dir, text);
      told = await fresh();
      assert.equal(hook('stop-nudge', STOP, ['run'], told), blocked, text);
    }
    // stop_hook_active: the stop this check blocked comes back; its set is told, so it is silent, still checked and recorded
    assert.equal(hook('stop-nudge', { stop_hook_active: true }, ['run'], told), '');
    const row = { event: 'stop-check', session: 'e1', session_id: 's', code: 1, fails: 1, first_fail: fail, tally: tallySession(session), emitted: 'block', stop_hook_active: false };
    assert.deepEqual(row.tally.cards, { run: 1, legacy: 0, create: 0 });
    const rows = await auditOf(dir);
    assert.deepEqual(rows, [row, row, row, row, { ...row, emitted: 'none', stop_hook_active: true }]);
    assert.deepEqual(Object.keys(rows[0]), ['event', 'session', 'session_id', 'code', 'fails', 'first_fail', 'tally', 'emitted', 'stop_hook_active']);
    // the hitl relay and a background task: no check, no record
    assert.equal(cli(['stop-nudge', 'run'], { input: stdin(STOP), env: { ...env, HITL_RELAY: '1' } }).stdout, '');
    assert.equal(hook('stop-nudge', { ...STOP, background_tasks: [{ id: 'b1' }] }), '');
    assert.equal((await auditOf(dir)).length, 5);
    // a copy with no run argument stays silent and checks nothing while the run load is latest
    assert.equal(hook('stop-nudge', STOP, []), '');
    assert.equal((await auditOf(dir)).length, 5);
    // the debug log keeps its keys and names the block
    const log = join(dir, 'teamkit-log.jsonl');
    assert.equal(cli(['stop-nudge', 'run'], { input: stdin(STOP), env: { ...env, ...(await fresh()), TEAMKIT_CONFIG_LOG: log } }).stdout, blocked);
    const entry = JSON.parse((await readFile(log, 'utf8')).trim());
    assert.deepEqual(Object.keys(entry), ['t', 'mode', 'lane', 'projectDir', 'afk', 'autoRun', 'emitted', 'stopHookActive', 'backgroundTasks', 'hitlRelay', 'toolUseId', 'sessionId', 'pid']);
    assert.deepEqual([entry.mode, entry.lane, entry.emitted, entry.stopHookActive], ['stop-nudge', 'run', 'block', false]);
    // the symlinked run reader the skill may be read through answers the same
    const link = spawnSync(process.execPath, [join(here, '..', '..', 'team-kit-run', 'scripts', 'teamkit-config.mjs'), 'stop-nudge', 'run'], { input: stdin(STOP), env: { ...baseEnv(), ...env, ...(await fresh()) }, encoding: 'utf8' });
    assert.equal(link.status, 0, link.stderr);
    assert.equal(link.stdout, blocked);
    // once the store is sound the stop prints the run nudge again
    await writeFile(join(session, 'afk-adoptions.md'), '# afk adoptions — e1\n');
    await writeFile(join(session, 'build-state.md'), NO_ROW);
    assert.equal(hook('stop-nudge', STOP), runNudgeOut());
    assert.deepEqual((await auditOf(dir)).at(-1), { ...row, code: 0, fails: 0, first_fail: null, tally: tallySession(session), emitted: 'nudge' });
  });
});

test('stop-nudge run: a failing check blocks a stop once for one set of FAIL lines — later stops of that lead print the run nudge, a changed set blocks once more, a parked item ends the failure; only a marker that exists says a set was told', async () => {
  await withLane(async ({ dir, transcript, stdin, hook, write }) => {
    const session = await effortIn(dir, 'e1', ['export-route']);
    await write(runLoad('l1'), wrote('a1', dir, 'e1'));
    const noPanel = (at, k, slug) => `FAIL: afk-adoptions.md:${at} A-${k} ${slug} — the card names no Panel verdict: an adoption rests on a panel verdict; cite it, or park the item`;
    const first = blockOut(blockHead('e1', session), noPanel(3, 1, 'export-route'), BLOCK_LAST);
    // three turns of one lead, the item left as it is: the stop, the stop that comes back, then each later turn's stop
    const stops = [STOP, { stop_hook_active: true }, STOP, STOP, { stop_hook_active: true }, STOP].map((input) => hook('stop-nudge', input));
    assert.deepEqual(stops, [first, '', runNudgeOut(), runNudgeOut(), '', runNudgeOut()]);
    assert.deepEqual((await auditOf(dir)).map((row) => [row.code, row.emitted, row.stop_hook_active]), [[1, 'block', false], [1, 'none', true], [1, 'nudge', false], [1, 'nudge', false], [1, 'none', true], [1, 'nudge', false]]);
    // a set first seen at a hook continuation blocks that one, and is told from then on
    await writeFile(join(session, 'afk-adoptions.md'), `# afk adoptions — e1\n\n${cardOf(1, 'export-route')}\n${cardOf(2, 'idle-publish')}`);
    const second = blockOut(blockHead('e1', session), noPanel(3, 1, 'export-route'), noPanel(15, 2, 'idle-publish'), BLOCK_LAST);
    assert.deepEqual([{ stop_hook_active: true }, { stop_hook_active: true }, STOP].map((input) => hook('stop-nudge', input)), [second, '', runNudgeOut()]);
    // a line number that moved is the same set: the ledger grew above a failing row
    const rows = (...more) => writeFile(join(session, 'build-state.md'), `${LEDGER}${more.join('\n')}\n| PD-9 | adopt O1; adoption: impl streak 1 |\n`);
    await rows();
    const unciting = (at) => `FAIL: build-state.md:${at} adoption: impl streak 1 — the row names no "panel: <verdict path>" — an adoption rests on a panel verdict: cite it, or park the item`;
    assert.equal(hook('stop-nudge', STOP), blockOut(blockHead('e1', session), unciting(7), noPanel(3, 1, 'export-route'), noPanel(15, 2, 'idle-publish'), BLOCK_LAST));
    await rows('| PD-7 | a triage ruling |', '| PD-8 | another |');
    assert.deepEqual(checkSession(session).out[0], unciting(8));
    assert.equal(hook('stop-nudge', STOP), runNudgeOut());
    // another lead has its own once
    const other = join(dir, 'other.jsonl');
    await writeFile(other, await readFile(transcript, 'utf8'));
    assert.match(hook('stop-nudge', { ...STOP, transcript_path: other }), /^\{"decision":"block"/);
    assert.equal(hook('stop-nudge', { ...STOP, transcript_path: other }), runNudgeOut());
    // parked: the row loses its marker and each card takes Status PARKED. the check passes and the stop is the plain nudge
    await writeFile(join(session, 'build-state.md'), `${LEDGER}| PD-9 | PARK impl: no panel verdict |\n`);
    const store = await readFile(join(session, 'afk-adoptions.md'), 'utf8');
    await writeFile(join(session, 'afk-adoptions.md'), store.replaceAll('UNRATIFIED (afk, 2026-12-11)', 'PARKED (afk, 2026-12-12)'));
    assert.equal(checkSession(session).code, 0);
    assert.equal(hook('stop-nudge', STOP), runNudgeOut());
    assert.deepEqual((({ code, fails, emitted }) => [code, fails, emitted])((await auditOf(dir)).at(-1)), [0, 0, 'nudge']);
    // no marker can be written (the temp dir is a file): nothing says the set was told, so each first stop blocks and its audit row says why; the stop that comes back is not blocked, which ends the loop
    await writeFile(join(session, 'afk-adoptions.md'), store);
    await writeFile(join(dir, 'not-a-dir'), '');
    const third = blockOut(blockHead('e1', session), noPanel(3, 1, 'export-route'), noPanel(15, 2, 'idle-publish'), BLOCK_LAST);
    const unmarked = [STOP, { stop_hook_active: true }, STOP].map((input) => hook('stop-nudge', { ...input, transcript_path: other }, ['run'], { TMPDIR: join(dir, 'not-a-dir') }));
    assert.deepEqual(unmarked, [third, '', third]);
    assert.deepEqual((await auditOf(dir)).slice(-3).map((row) => [row.emitted, row.note]), [['block', 'marker error: ENOTDIR'], ['none', 'marker error: ENOTDIR'], ['block', 'marker error: ENOTDIR']]);
    // with a marker folder again the set is told once more, and its marker then holds the once
    assert.deepEqual([STOP, STOP].map((input) => hook('stop-nudge', { ...input, transcript_path: other })), [third, runNudgeOut()]);
    assert.equal((await auditOf(dir)).at(-1).note, undefined);
  });
});

test('stop-nudge run: a ledger that cannot be read is no failed check — the effort is skipped with a note and the stop prints the run nudge', async () => {
  await withLane(async ({ dir, hook, write }) => {
    const gone = await effortIn(dir, 'e1', ['export-route']);
    const failing = await effortIn(dir, 'e2', ['idle-publish']);
    await write(runLoad('l1'), wrote('a1', dir, 'e1'), wrote('a2', dir, 'e2'));
    // the ledger became a folder after the run wrote it: sessionsOf still finds the path
    await rm(join(gone, 'build-state.md'));
    await mkdir(join(gone, 'build-state.md'));
    const { out } = checkSession(failing);
    assert.equal(hook('stop-nudge', STOP), blockOut(blockHead('e2', failing), ...out, BLOCK_LAST));
    const shared = { event: 'stop-check', session_id: 's', emitted: 'block', stop_hook_active: false };
    assert.deepEqual(await auditOf(dir), [
      { ...shared, session: 'e1', note: 'ledger unreadable' },
      { ...shared, session: 'e2', code: 1, fails: 1, first_fail: out[0], tally: tallySession(failing) },
    ]);
    // alone, the unreadable effort leaves the stop as it was before the check
    await write(runLoad('l1'), wrote('a1', dir, 'e1'));
    assert.equal(hook('stop-nudge', STOP), runNudgeOut());
    assert.deepEqual((await auditOf(dir)).at(-1), { ...shared, session: 'e1', note: 'ledger unreadable', emitted: 'nudge' });
  });
});

test('stop-nudge run: past 8 FAIL lines the block says how many more; only a failing effort is named, every checked effort gets its row, and the block and the row keep 200 chars of a FAIL line', async () => {
  await withLane(async ({ dir, hook, write }) => {
    const failing = await effortIn(dir, 'e1', ['x'.repeat(200), ...Array.from({ length: 9 }, (_, i) => `card-${i}`)]);
    const passing = await effortIn(dir, 'e2');
    await write(runLoad('l1'), wrote('a1', dir, 'e2'), wrote('a2', dir, 'e1'));
    const { out } = checkSession(failing);
    assert.equal(out.length, 10);
    assert.ok(out.every((line) => line.startsWith('FAIL: ')) && out[0].length > 200);
    assert.equal(hook('stop-nudge', STOP), blockOut(blockHead('e1', failing), `${out[0].slice(0, 199)}…`, ...out.slice(1, 8), '+2 more FAIL lines', BLOCK_LAST));
    const shared = { event: 'stop-check', session_id: 's', emitted: 'block', stop_hook_active: false };
    assert.deepEqual(await auditOf(dir), [
      { ...shared, session: 'e2', code: 0, fails: 0, first_fail: null, tally: tallySession(passing) },
      { ...shared, session: 'e1', code: 1, fails: 10, first_fail: out[0].slice(0, 200), tally: tallySession(failing) },
    ]);
  });
});

test('stop-nudge run: a block names 3 failing efforts in full and counts the rest in one line; an effort that line counted blocks a later stop, each set once', async () => {
  await withLane(async ({ dir, hook, write }) => {
    const efforts = ['e1', 'e2', 'e3', 'e4', 'e5'];
    const sessions = await Promise.all(efforts.map((effort) => effortIn(dir, effort, ['export-route'])));
    await write(runLoad('l1'), ...efforts.map((effort, i) => wrote(`a${i}`, dir, effort)));
    const fail = 'FAIL: afk-adoptions.md:3 A-1 export-route — the card names no Panel verdict: an adoption rests on a panel verdict; cite it, or park the item';
    const full = (from, to) => efforts.slice(from, to).flatMap((effort, i) => [blockHead(effort, sessions[from + i]), fail]);
    const stops = [STOP, { stop_hook_active: true }, STOP, { stop_hook_active: true }, STOP].map((input) => hook('stop-nudge', input));
    // the stop that comes back names the two the line counted: their sets are new too
    assert.deepEqual(stops, [blockOut(...full(0, 3), '+2 more efforts fail the check: a later stop names them', BLOCK_LAST), blockOut(...full(3, 5), BLOCK_LAST), runNudgeOut(), '', runNudgeOut()]);
    // every checked effort has its row at each stop, the ones the line counted too
    assert.deepEqual((await auditOf(dir)).slice(0, 5).map((row) => [row.session, row.code, row.emitted]), efforts.map((effort) => [effort, 1, 'block']));
  });
});

test('stop-nudge run: a passing check, a run that wrote no ledger and a project with no team-session folder print the bytes printed before the check; no team-session folder, no audit row', async () => {
  await withLane(async ({ dir, hook, write }) => {
    // the run names a ledger the project does not hold: nothing to check, and no folder is made for the record
    await write(runLoad('l1'), wrote('a1', dir, 'e1'));
    assert.equal(hook('stop-nudge', STOP), runNudgeOut());
    assert.equal(hook('stop-nudge', { stop_hook_active: true }), '');
    assert.equal(existsSync(join(dir, 'team-session')), false);
    // a session whose check passes: the same bytes, no tally in them
    const session = await effortIn(dir, 'e1');
    assert.deepEqual(checkSession(session), { code: 0, out: ['OK: build-state.md carries no adoption row'] });
    assert.equal(hook('stop-nudge', STOP), runNudgeOut());
    // the run read two ledgers and wrote none: neither effort is its own
    await effortIn(dir, 'e2');
    await write(runLoad('l1'), t.use('a1', 'Read', { file_path: ledgerOf(dir, 'e1') }), bash('a2', `cat ${ledgerOf(dir, 'e2')}`));
    assert.equal(hook('stop-nudge', STOP), runNudgeOut());
    assert.equal(hook('stop-nudge', { stop_hook_active: true }), '');
    const none = { event: 'stop-check', session: null, session_id: 's', note: 'no effort found', emitted: 'nudge', stop_hook_active: false };
    const passed = { event: 'stop-check', session: 'e1', session_id: 's', code: 0, fails: 0, first_fail: null, tally: tallySession(session), emitted: 'nudge', stop_hook_active: false };
    assert.deepEqual(await auditOf(dir), [passed, none, { ...none, emitted: 'none', stop_hook_active: true }]);
    // a run that names one ledger and shows no write of it read it: not its effort either
    await write(runLoad('l1'), t.use('a1', 'Read', { file_path: ledgerOf(dir, 'e1') }), bash('a2', `cat ${ledgerOf(dir, 'e1')}`));
    assert.equal(hook('stop-nudge', STOP), runNudgeOut());
    assert.deepEqual((await auditOf(dir)).at(-1), none);
  });
});

test('stop-nudge run: a run is never checked on an effort it only read — with no ledger write seen the effort the run load\'s arguments name is checked, else the one whose folder the lead\'s own Write or Edit put a file in, and files in two folders, or none, check nothing and leave a noted row', async () => {
  await withLane(async ({ dir, hook, write }) => {
    // old fails its check (a run card with no Panel); mine passes
    const old = await effortIn(dir, 'old', ['stale-card']);
    const mine = await effortIn(dir, 'mine');
    assert.equal(checkSession(old).code, 1);
    const fileIn = (id, effort) => t.use(id, 'Write', { file_path: join(dir, 'team-session', effort, 'orchestrator', 'run-log.md'), content: 'x' });
    const readsOld = [
      t.use('r1', 'Read', { file_path: ledgerOf(dir, 'old') }),
      bash('r2', `cat ${ledgerOf(dir, 'old')}`),
      bash('r3', `rg -n "PD-" ${ledgerOf(dir, 'old')} | head -5`),
      bash('r4', `node scripts/report.mjs ${ledgerOf(dir, 'old')}`),
      bash('r5', 'python3 -I tools/slice.py team-session/old/build-state.md'),
      bash('r6', `git diff --stat -- ${ledgerOf(dir, 'old')}; ls -la ${ledgerOf(dir, 'old')}; wc -l ${ledgerOf(dir, 'old')}`),
    ];
    const shared = { event: 'stop-check', session_id: 's', emitted: 'nudge', stop_hook_active: false };
    const passed = { ...shared, session: 'mine', code: 0, fails: 0, first_fail: null, tally: tallySession(mine) };
    const none = (note) => ({ ...shared, session: null, note });
    for (const [name, own, row] of [
      ['its own ledger written', [wrote('a1', dir, 'mine')], passed],
      ['a file written in its own folder, its ledger only through a script', [fileIn('a1', 'mine'), bash('a2', 'node scripts/ledger.mjs team-session/mine/build-state.md')], passed],
      ['its own ledger only through a script', [bash('a1', 'node scripts/ledger.mjs team-session/mine/build-state.md')], none('no effort found')],
      ['nothing written', [], none('no effort found')],
      ['files written in both folders', [fileIn('a1', 'mine'), fileIn('a2', 'old')], none('no effort found: no ledger write, and files written in 2 efforts (mine, old)')],
    ]) {
      await write(runLoad('l1'), ...own, ...readsOld, t.say('z', 'run ended'));
      assert.equal(hook('stop-nudge', STOP), runNudgeOut(), name);
      assert.deepEqual((await auditOf(dir)).at(-1), row, name);
    }
    // the run load's arguments name the effort where no ledger write shows: the script-only ledger and the two-folder run are checked on it
    for (const [name, own] of [['its own ledger only through a script', [bash('a1', 'node scripts/ledger.mjs team-session/mine/build-state.md')]], ['files written in both folders', [fileIn('a1', 'mine'), fileIn('a2', 'old')]]]) {
      await write(runLoadFor('l1', `${join(dir, 'team-session', 'mine')} -- continue`), ...own, ...readsOld, t.say('z', 'run ended'));
      assert.equal(hook('stop-nudge', STOP), runNudgeOut(), name);
      assert.deepEqual((await auditOf(dir)).at(-1), passed, name);
    }
    // the effort it wrote in is checked: old's ledger written, the stop is blocked on old
    await write(runLoad('l1'), wrote('a1', dir, 'old'), t.use('r1', 'Read', { file_path: ledgerOf(dir, 'mine') }));
    assert.match(hook('stop-nudge', STOP), /^\{"decision":"block"/);
    assert.deepEqual((({ session, code }) => [session, code])((await auditOf(dir)).at(-1)), ['old', 1]);
  });
});

// an effort folder whose ledger says how the run stands, in the form check-run-end.mjs asks for: one blocking row per state, and a grade that ends CLEAN
const endedIn = async (dir, effort, states, { grade = 'STATUS: CLEAN' } = {}) => {
  const session = await effortIn(dir, effort);
  await writeFile(join(session, 'definition-of-done.md'), lines('| id | kind | verify | blocking |', '|---|---|---|---|', ...states.map((_, i) => `| AC-${i + 1} row-${i + 1} | deterministic | true | true |`)));
  await writeFile(join(session, 'build-state.md'), lines('# Build state', '', 'Run: ended', '', '## AC ledger', '', '| AC | state | evidence |', '|---|---|---|', ...states.map((state, i) => `| AC-${i + 1} row-${i + 1} | ${state} | goal-auditor/final-grade.md |`)));
  await mkdir(join(session, 'goal-auditor'), { recursive: true });
  await writeFile(join(session, 'goal-auditor', 'final-grade.md'), `VERDICTS: ${states.map((state, i) => `AC-${i + 1} ${state === 'passed' ? 'PASS' : state === 'failed' ? 'FAIL' : 'NOT_GRADED'}`).join(', ')}\n${grade}\n`);
  return session;
};
const END_SCRIPT = 'node .claude/skills/team-kit-run/scripts/check-run-end.mjs';
const openOut = (open) => `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: openNudgeText(open, afkMdPath()) } })}\n`;
const REPORT = ['## Blocked on you', 'none', '', '## Adopted for you — UNRATIFIED', 'none', '', '**Changed**', 'x', '', '**Found:** y', '', 'Next: z'].join('\n');

test('openNudgeText: names each open effort with its ids and the command that lists them, at most 3 efforts and 8 ids each, on one line', () => {
  const at = (effort, n) => ({ effort, dir: `/p/${effort}`, open: Array.from({ length: n }, (_, i) => `AC-${i + 1}`) });
  const text = openNudgeText([at('e1', 2)], '/k/afk.md');
  assert.ok(text.startsWith(`TeamKit run: open items left — e1: AC-1, AC-2 (${END_SCRIPT} /p/e1). `), text);
  for (const said of ['/k/afk.md §Run', 'reads "parked: <reason>"', 'told the run to stop or hold', 'not run work']) assert.ok(text.includes(said), said);
  assert.doesNotMatch(text, /\n/);
  assert.ok(text.length < docRunNudge('/k/afk.md').length / 2, String(text.length));
  assert.ok(openNudgeText([at('e1', 10)], 'a').includes('AC-8 and 2 more ('));
  assert.ok(openNudgeText(['e1', 'e2', 'e3', 'e4', 'e5'].map((effort) => at(effort, 1)), 'a').includes(`e3: AC-1 (${END_SCRIPT} /p/e3); and 2 more efforts. `));
  assert.ok(existsSync(join(here, '..', '..', 'team-kit-run', 'scripts', 'check-run-end.mjs')));
});

test('stop-nudge run: a run whose ledger reads done or parked stops in silence whatever its last message says; open items are named, also under a full report; the audit row says which', async () => {
  await withLane(async ({ dir, hook, write }) => {
    const last = async (effort, states, text, opts) => {
      const session = await endedIn(dir, effort, states, opts);
      await write(runLoad('l1'), wrote('a1', dir, effort), t.say('a2', text));
      return { session, out: hook('stop-nudge', STOP), end: (await auditOf(dir)).at(-1) };
    };
    const done = await last('e1', ['passed', 'passed'], 'all done');
    assert.equal(done.out, '');
    assert.deepEqual([done.end.emitted, done.end.end], ['none', 'DONE']);
    const parked = await last('e1', ['passed', 'parked: needs the go-live'], 'waiting', { grade: 'STATUS: PARTIAL' });
    assert.equal(parked.out, '');
    assert.deepEqual([parked.end.emitted, parked.end.end], ['none', 'PARKED']);
    const open = await last('e1', ['passed', 'failed', 'pending'], REPORT);
    assert.equal(open.out, openOut([{ effort: 'e1', dir: open.session, open: ['AC-2', 'AC-3'] }]));
    assert.deepEqual([open.end.emitted, open.end.end], ['nudge', 'OPEN']);
    assert.equal(hook('stop-nudge', { stop_hook_active: true }), '');
    // of two efforts only the open one is named; with one done and one unreadable the last message decides
    await endedIn(dir, 'e2', ['passed']);
    await write(runLoad('l1'), wrote('a1', dir, 'e2'), wrote('a2', dir, 'e1'), t.say('a3', REPORT));
    assert.equal(hook('stop-nudge', STOP), openOut([{ effort: 'e1', dir: open.session, open: ['AC-2', 'AC-3'] }]));
    await effortIn(dir, 'e3');
    await write(runLoad('l1'), wrote('a1', dir, 'e2'), wrote('a2', dir, 'e3'), t.say('a3', 'hm'));
    assert.equal(hook('stop-nudge', STOP), runNudgeOut());
    await write(runLoad('l1'), wrote('a1', dir, 'e2'), wrote('a2', dir, 'e3'), t.say('a3', REPORT));
    assert.equal(hook('stop-nudge', STOP), '');
  });
});

test('stop-nudge run: where the run load names its effort, the stop speaks of that one alone: another effort whose ledger the run also wrote is still checked by the panel check, never continued', async () => {
  await withLane(async ({ dir, hook, write }) => {
    const own = await endedIn(dir, 'own', ['passed']);
    const foreign = await endedIn(dir, 'foreign', ['failed']);
    const stop = async (load, text, ...efforts) => {
      await write(load, ...efforts.map((effort, i) => wrote(`a${i}`, dir, effort)), t.say('z', text));
      return hook('stop-nudge', STOP);
    };
    const named = runLoadFor('l1', `${own} -- continue`);
    const was = (await auditOf(dir).catch(() => [])).length;
    assert.equal(await stop(named, 'all done', 'foreign', 'own'), '');
    assert.deepEqual((await auditOf(dir)).slice(was).map(({ session, code, end }) => [session, code, end]), [['foreign', 0, undefined], ['own', 0, 'DONE']]);
    // no arguments: both are the run's
    assert.equal(await stop(runLoad('l1'), 'all done', 'foreign', 'own'), openOut([{ effort: 'foreign', dir: foreign, open: ['AC-1'] }]));
    // the named effort itself is open
    await endedIn(dir, 'own', ['pending']);
    assert.equal(await stop(named, REPORT, 'foreign', 'own'), openOut([{ effort: 'own', dir: own, open: ['AC-1'] }]));
    // the named ledger shows no write: no ledger says how the run stands
    assert.equal(await stop(named, REPORT, 'foreign'), '');
    assert.equal(await stop(named, 'one question', 'foreign'), runNudgeOut());
    // a failing panel check blocks whichever ledger it is in
    await effortIn(dir, 'foreign', ['export-route']);
    assert.match(await stop(named, 'all done', 'foreign', 'own'), /^\{"decision":"block".*foreign/);
  });
});

test('stop-nudge run: where no ledger says how the run stands, a last message with at least 4 of the 5 report headings is silent and any other gets the run nudge', async () => {
  await withLane(async ({ dir, hook, write }) => {
    // a ledger with no contract beside it, then a run that wrote no ledger at all
    for (const own of [[wrote('a1', dir, 'e1')], []]) {
      await effortIn(dir, 'e1');
      const stop = async (text, extra = {}) => {
        await write(runLoad('l1'), ...own, t.say('a2', text), t.use('a3', 'Read', { file_path: '/x' }));
        return hook('stop-nudge', { ...STOP, ...extra });
      };
      assert.equal(await stop(REPORT), '');
      assert.equal(await stop(REPORT.replace('**Found:** y', '')), '', 'four');
      assert.equal(await stop(REPORT.replace('**Found:** y', '').replace('Next: z', '')), runNudgeOut(), 'three');
      assert.equal(await stop('Blocked on you, Adopted for you, Changed, Found and Next are the headings'), runNudgeOut(), 'prose');
      assert.equal(await stop('Next I ask. Found it.\nChanged my mind\nFound nothing'), runNudgeOut());
      // the hook input's own last message comes before the transcript's
      assert.equal(await stop('still writing', { last_assistant_message: REPORT }), '');
      assert.equal(await stop(REPORT, { last_assistant_message: 'one question' }), runNudgeOut());
    }
  });
});

test('stop-nudge run: off the run lane nothing is checked — a later create load, no load, a bad line, an unreadable or missing transcript, or no transcript_path leave a failing session unread and unrecorded', async () => {
  const afkNudge = `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: docNudge(afkMdPath()) } })}\n`;
  const check = async ({ dir, hook }, extra, name) => {
    await effortIn(dir, 'e1', ['export-route']);
    assert.equal(hook('stop-nudge', { ...STOP, ...extra }), '', name);
    await writeConfig(dir, '{"afk": true}');
    assert.equal(hook('stop-nudge', { ...STOP, ...extra }), afkNudge, name);
    assert.equal(existsSync(auditPath(dir)), false, name);
  };
  for (const [name, prepare] of NOT_RUN_TRANSCRIPTS) {
    await withLane(async (lane) => {
      await prepare(lane.transcript);
      await check(lane, {}, name);
    });
  }
  // a broken transcript: the run load and the write are there, and one bad line makes the whole file unreadable
  await withLane(async (lane) => {
    await writeFile(lane.transcript, `${jsonl(runLoad('l1'), wrote('a1', lane.dir, 'e1'))}{not json\n`);
    await check(lane, {}, 'a bad line after the write');
  });
  await withLane(async (lane) => {
    await lane.write(runLoad('l1'), wrote('a1', lane.dir, 'e1'));
    await check(lane, { transcript_path: undefined }, 'no transcript_path');
  });
});

test('stop-nudge run: a check that cannot load, or that throws, fails open — the bytes printed before the check, exit 0, and an audit row that says why; no other mode loads decision-panel.mjs', async () => {
  const source = readFileSync(script, 'utf8');
  assert.doesNotMatch(source, /^import [^\n]*decision-panel/m);
  assert.equal(source.split("import('./decision-panel.mjs')").length, 2);
  const THROWS = "export const checkSession = () => { throw new Error('boom\\n  at the check'); };\nexport const tallySession = () => ({});\n";
  for (const [name, panel, note] of [['no decision-panel.mjs beside the reader', null, /^check error: Cannot find module \S+decision-panel\.mjs/], ['a check that throws', THROWS, /^check error: boom at the check$/]]) {
    await withLane(async ({ dir, env, stdin, write }) => {
      // the reader copied alone: it imports node builtins only, so every other mode runs without the panel
      const scripts = join(dir, 'skills', 'team-kit-run', 'scripts');
      await mkdir(scripts, { recursive: true });
      const alone = join(scripts, 'teamkit-config.mjs');
      await writeFile(alone, source);
      if (panel !== null) await writeFile(join(scripts, 'decision-panel.mjs'), panel);
      await effortIn(dir, 'e1', ['export-route']);
      await write(runLoad('l1'), wrote('a1', dir, 'e1'));
      const run = (args, input) => {
        const result = spawnSync(process.execPath, [alone, ...args], { input, env: { ...baseEnv(), ...env }, encoding: 'utf8' });
        assert.equal(result.status, 0, `${name} ${result.stderr}`);
        assert.equal(result.stderr, '', name);
        return result.stdout;
      };
      // the copy resolves afk.md from its own place
      const afkMd = join(realpathSync(dir), 'skills', 'team-kit-create', 'references', 'afk.md');
      assert.equal(run(['stop-nudge', 'run'], stdin(STOP)), runNudgeOut(afkMd), name);
      assert.equal(run(['stop-nudge', 'run'], stdin({ stop_hook_active: true })), '', name);
      const rows = await auditOf(dir);
      assert.deepEqual(rows.map(({ note: said, ...rest }) => rest), [false, true].map((active) => ({ event: 'stop-check', session: null, session_id: 's', emitted: active ? 'none' : 'nudge', stop_hook_active: active })), name);
      for (const row of rows) {
        assert.match(row.note, note, name);
        assert.ok(row.note.length <= 'check error: '.length + 200, name);
      }
      // the end check gone alone: the panel check still ran, and the stop prints the run nudge
      await writeFile(join(scripts, 'decision-panel.mjs'), "export const checkSession = () => ({ code: 0, out: [] });\nexport const tallySession = () => ({});\n");
      await write(runLoad('l1'), wrote('a1', dir, 'e1'), t.say('a2', REPORT));
      assert.equal(run(['stop-nudge', 'run'], stdin(STOP)), runNudgeOut(afkMd), name);
      assert.equal((await auditOf(dir)).at(-1).code, 0, name);
      assert.equal(run(['banner', dir, 'run'], ''), lines('TeamKit config v1 · afk=false · autoRun=false', 'source: .claude/team-kit.local.json (absent — defaults)', RUN_MODE, RUN_NOTE), name);
      assert.ok(datedLike((_, date) => docRunDeny(afkMd, date), reasonOf(run(['ask-gate', 'run'], stdin(ASK)))), name);
      assert.equal(run(['banner-gate'], stdin({ tool_name: 'Bash' })), '', name);
    });
  }
});
