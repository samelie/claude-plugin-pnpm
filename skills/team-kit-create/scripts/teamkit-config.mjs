import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONFIG_REL = '.claude/team-kit.local.json';

const KNOWN = ['afk', 'autoRun'];
const FORCED = 'both flags forced false';
const RUN_LANE = 'run';
const RUN_MODE_LINE = 'mode: run unattended — no mid-run questions; decisions adopt the recommendation UNRATIFIED, safety seams park; afk governs create and resume only';
const AFK_NOTE = 'note: afk removes TeamKit questions, not permission prompts — unattended runs need auto mode + one earlier approved Workflow launch';
const RUN_NOTE = 'note: a run removes TeamKit questions, not Claude Code permission prompts — unattended runs need auto mode + one earlier approved Workflow launch';
// one clause shared by both run hook texts; the binding list is afk.md §Run and the run skill's autonomy contract
const PARK_ROWS = "HITL / prod / paid / irreversible work, a sign-off surface, an INTEGRITY finding, a reached cap (never raised), a refused dispatch, a spent transport auto-resume, a paid second attempt, NEEDS_HUMAN_EVIDENCE, a Destination or Out of scope change, lowering a blocking AC's intent or changing one outside the LETTER re-read rule, restoring an effect, removing or softening a gate, seam, grader role or park row, a HELD slice, a coverage gap open after its retry, a human act or human-only input";

const oneLine = (text) => String(text).replace(/\s+/g, ' ');
const typeName = (value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

export const parseConfigText = (text) => {
  const forcedFalse = (warning) => ({ afk: false, autoRun: false, missing: [], warnings: [warning] });
  let parsed;
  try {
    parsed = JSON.parse(text.startsWith('﻿') ? text.slice(1) : text);
  } catch (error) {
    return forcedFalse(`WARNING: not valid JSON (${oneLine(error.message)}) — ${FORCED}`);
  }
  const kind = typeName(parsed);
  if (kind !== 'object') return forcedFalse(`WARNING: top level is ${kind}, expected an object — ${FORCED}`);
  const warnings = [];
  let forced = false;
  for (const key of Object.keys(parsed)) {
    if (key === '//') continue;
    if (KNOWN.includes(key)) {
      const value = parsed[key];
      if (typeof value !== 'boolean') {
        forced = true;
        warnings.push(`WARNING: ${JSON.stringify(key)} is ${JSON.stringify(value)} (${typeName(value)}), expected true or false — ${FORCED}`);
      }
      continue;
    }
    const known = KNOWN.find((name) => name.toLowerCase() === key.toLowerCase());
    warnings.push(`WARNING: unknown key ${JSON.stringify(key)} ignored${known ? ` — did you mean ${JSON.stringify(known)}?` : ''}`);
  }
  return {
    afk: !forced && parsed.afk === true,
    autoRun: !forced && parsed.autoRun === true,
    missing: KNOWN.filter((name) => !Object.hasOwn(parsed, name)),
    warnings,
  };
};

export const resolveConfig = (projectDir) => {
  let text;
  try {
    text = readFileSync(join(projectDir, CONFIG_REL), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { afk: false, autoRun: false, file: 'absent', missing: [], warnings: [] };
    return { afk: false, autoRun: false, file: 'present', missing: [], warnings: [`WARNING: unreadable (${error?.code ?? error?.name ?? 'unknown'}) — ${FORCED}`] };
  }
  return { ...parseConfigText(text), file: 'present' };
};

const sourceSuffix = ({ file, warnings, missing }) => {
  if (file === 'absent') return ' (absent — defaults)';
  if (warnings.length === 0 && missing.length > 0) return ` (${missing.join(', ')} absent — default false)`;
  return '';
};

const modeLine = ({ afk, autoRun, warnings }) => {
  if (afk && autoRun) return 'mode: AFK — every decision gate adopts the orchestrator recommendation, recorded UNRATIFIED (ratify later: /team-kit-resume R3); safety seams park; sealed plan enters /team-kit-run';
  if (afk) return 'mode: AFK — decision gates adopt the recommendation, recorded UNRATIFIED; create stops at the Step 7 seal';
  if (autoRun) return 'mode: interactive — gates ask you; sealed plan enters /team-kit-run without a launch prompt';
  if (warnings.length > 0) return 'mode: interactive — gates ask you';
  return 'mode: interactive — gates ask you; Step 7 ends with the launch handoff';
};

// lane is 'run' for the run skill's banner, and for its hooks once activeLane confirms the run load; any other value is the afk-governed create / resume behaviour
export const renderBanner = (config, lane) => {
  const unattended = lane === RUN_LANE;
  const lines = [
    `TeamKit config v1 · afk=${config.afk} · autoRun=${config.autoRun}`,
    `source: ${CONFIG_REL}${sourceSuffix(config)}`,
    ...config.warnings,
    unattended ? RUN_MODE_LINE : modeLine(config),
  ];
  if (config.warnings.length === 0 && (unattended || config.afk)) lines.push(unattended ? RUN_NOTE : AFK_NOTE);
  return `${lines.join('\n')}\n`;
};

// import.meta.url is the symlink target, so run/resume links resolve to the create skill's afk.md
export const afkMdPath = () => fileURLToPath(new URL('../../team-kit-create/references/afk.md', import.meta.url));

export const localDate = (now) => {
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

export const denyReason = (afkMd, date) => `TeamKit afk=true (.claude/team-kit.local.json): no questions this session. If this session's banner line 1 showed afk=false, or the banner did not run, this does not apply: ask in plain text and end the turn. Inside a TeamKit pipeline: adopt your recommended option (none marked → the option you would recommend), record it per ${afkMd} §Record — UNRATIFIED (afk, ${date}) — and continue. Never pick a missing target (no task, ambiguous session dir, unresolved run field): end with the notice ${afkMd} defines. Safety seams park (${afkMd} §Seams); never present-and-wait. Outside a TeamKit pipeline: ask in plain text and end the turn. To restore questions: set afk=false (read live) or open a new session.`;

export const nudgeText = (afkMd) => `TeamKit afk=true: if this session's banner line 1 showed afk=false, or the banner did not run, this does not apply: ask in plain text (if not yet asked) and end the turn. Otherwise, if this turn ended awaiting a human decision inside a TeamKit pipeline, adopt your recommendation (none marked → the option you would recommend) per ${afkMd} and continue. Stopping is correct when the plan is sealed, the run ended, the remainder is parked in Blocked on you, a missing-target notice ended the turn, or this turn was not TeamKit pipeline work.`;

export const runDenyReason = (afkMd, date) => `TeamKit run is unattended by default: no questions during /team-kit-run work, whatever .claude/team-kit.local.json says. Adopt or park per ${afkMd} §Run and the run skill's Autonomy contract. A park row (${PARK_ROWS}) parks with its dependents into Blocked on you while independent work continues. A BLOCKED / NEEDS_CONTEXT / stall stop goes to triage first. A decision outside the park rows is adopted, never asked: after a failed triage or at a direct gate only through the adoption brief (a decision panel: blind seats reduced by decision-panel.mjs; no adopt verdict parks), recorded per ${afkMd} §Record — UNRATIFIED (afk, ${date}) — and its stage relaunches once (the same stop again parks). A missing run field is inferred from the request, the sealed contract or the field's stated default, else the turn ends with the ${afkMd} §Missing target run notice, never a guessed value. Never present-and-wait. Exceptions — ask or answer in plain text and end the turn: a live user message that asks to be consulted or tells the run to stop or hold is obeyed; a ratification exchange (a reply to the final message, or /team-kit-resume R3), create or resume work and non-TeamKit work are not run work, and only the user ratifies.`;

export const runNudgeText = (afkMd) => `TeamKit run is unattended by default. Stopping is correct when the run ended with its final message, everything left is parked in Blocked on you, a missing-target notice ended the turn, a Workflow launch was denied or cancelled, a live user message asked to be consulted or told the run to stop or hold and still stands, or the turn is not run work: a ratification exchange (a reply to the final message, or /team-kit-resume R3; only the user ratifies), create or resume work, or non-TeamKit work. Otherwise, if this turn ended awaiting a human decision inside /team-kit-run work, or stopped with independent work left, do not wait. A park row (${PARK_ROWS}) parks with its dependents into Blocked on you. A BLOCKED / NEEDS_CONTEXT / stall stop goes to triage first. A decision outside the park rows is adopted: after a failed triage or at a direct gate only through the adoption brief (a decision panel: blind seats reduced by decision-panel.mjs; no adopt verdict parks) per ${afkMd} §Run, recorded UNRATIFIED per ${afkMd} §Record, and its stage relaunches once (the same stop again parks). Then continue every independent step.`;

export const askGateOutput = (config, input, afkMd, date, lane) => {
  if (input?.tool_name != null && input.tool_name !== 'AskUserQuestion') return '';
  const unattended = lane === RUN_LANE;
  if (!unattended && !config.afk) return '';
  const reason = unattended ? runDenyReason(afkMd, date) : denyReason(afkMd, date);
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })}\n`;
};

const tasksRunning = (input) => Array.isArray(input.background_tasks) && input.background_tasks.length > 0;

// block is the run lane's panel-check text: with one the stop is blocked, a hook continuation too, and the text leads the run nudge. text is what a run's stop says when nothing blocks it, '' for nothing; a caller that names none gets the run nudge
export const stopNudgeOutput = (config, input, env, afkMd, lane, block = null, text = runNudgeText(afkMd)) => {
  if (input === null || input === undefined) return '';
  const unattended = lane === RUN_LANE;
  if (!unattended && !config.afk) return '';
  if (env?.HITL_RELAY === '1') return '';
  if (tasksRunning(input)) return '';
  if (unattended && nonEmpty(block)) return `${JSON.stringify({ decision: 'block', reason: `${block}\n\n${runNudgeText(afkMd)}` })}\n`;
  if (input.stop_hook_active === true || (unattended && text === '')) return '';
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: unattended ? text : nudgeText(afkMd) } })}\n`;
};

// askuserquestion has ask-gate; a denied skill call or workflow launch would read as a real denial and break ac-35 / ac-42
export const BANNER_GATE_EXEMPT = ['AskUserQuestion', 'Skill', 'Workflow'];

export const bannerGateReason = 'TeamKit banner-gate: echo the injected banner verbatim as the first lines of your next text, then retry the tool.';

// the skill text also names the banner in prose, so only the injected line 1 marks a load
const BANNER_LOAD = /^TeamKit config v1 · afk=/m;
const BANNER_ECHO = 'TeamKit config v1';

const textsOf = (entry) => {
  const content = entry?.message?.content;
  if (typeof content === 'string') return [content];
  return Array.isArray(content) ? content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text) : [];
};

const isBannerLoad = (entry) => entry?.type === 'user' && entry.isMeta === true && entry.isCompactSummary !== true && entry.isSidechain !== true && textsOf(entry).some((text) => BANNER_LOAD.test(text));

const isBannerEcho = (entry) => entry?.type === 'assistant' && entry.isSidechain !== true && textsOf(entry).some((text) => text.trimStart().startsWith(BANNER_ECHO));

const isGateDeny = (entry) => {
  const content = entry?.message?.content;
  if (entry?.type !== 'user' || entry.isSidechain === true || !Array.isArray(content)) return false;
  return content.some((block) => block?.type === 'tool_result' && block.is_error === true && JSON.stringify(block.content ?? '').includes(bannerGateReason));
};

const entriesOf = (transcript) => transcript.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));

// the id of the latest load still owed a deny, else null; a bad line throws and the caller fails open
export const pendingBannerLoad = (transcript) => {
  const entries = entriesOf(transcript);
  const at = entries.findLastIndex(isBannerLoad);
  if (at === -1) return null;
  const later = entries.slice(at + 1);
  if (later.some(isBannerEcho) || later.some(isGateDeny)) return null;
  return nonEmpty(entries[at].uuid) ? entries[at].uuid : `line-${at}`;
};

// the injected block is line 1 and the rows up to the first blank one, so a mode line quoted in skill prose never counts
const bannerBlock = (text) => {
  const rows = text.split('\n');
  const at = rows.findIndex((row) => BANNER_LOAD.test(row));
  if (at === -1) return [];
  const end = rows.findIndex((row, index) => index > at && row.trim() === '');
  return rows.slice(at, end === -1 ? rows.length : end);
};

const isRunLoad = (load) => load !== undefined && textsOf(load).some((text) => bannerBlock(text).some((row) => row.trimEnd() === RUN_MODE_LINE));

// true when the latest load printed the run banner; no load or a bad line reads as not run
export const latestLoadIsRun = (transcript) => {
  try {
    return isRunLoad(entriesOf(transcript).findLast(isBannerLoad));
  } catch {
    return false;
  }
};

// null when the hook input names no transcript, or it is missing, unreadable or holds a bad line
const transcriptEntries = (input) => {
  if (!nonEmpty(input?.transcript_path)) return null;
  try {
    return entriesOf(readFileSync(input.transcript_path, 'utf8'));
  } catch {
    return null;
  }
};

// skill hooks stay registered after the run ends, so a run argument holds only while the latest banner load is the run skill's; a missing or unreadable transcript is afk-governed like no argument. entries is the transcript when the caller has parsed it: a stop parses it once
export const activeLane = (lane, input, entries) => {
  if (lane !== RUN_LANE) return null;
  const parsed = entries === undefined ? transcriptEntries(input) : entries;
  return parsed !== null && isRunLoad(parsed.findLast(isBannerLoad)) ? RUN_LANE : null;
};

const BUILD_STATE_PATH = /(?:^|\/)team-session\/([A-Za-z0-9._-]+)\/build-state\.md$/;
const EFFORT_FILE = /(?:^|\/)team-session\/([A-Za-z0-9._-]+)\/[^/]/;
const HEREDOC = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n((?:[\s\S]*?\n)?)[ \t]*\2[ \t]*(?=\n|$)/g;
const QUOTED = /'[^']*'|"[^"]*"/g;
const SEGMENT = /\n|;|&&|\|\|?/;
// VAR=value words may stand before the command a segment runs
const PREFIX = /^(?:[A-Za-z_]\w*=\S*\s+)+/;
const IN_PLACE = /^(?:tee\b|sed\s+-i)/;
// cp -t names the folder first: its last word is a source
const COPIES = /^(?:cp|mv)\b(?!.*\s(?:-t|--target-directory)(?:[\s=]|$))/;
const COMMENT = /(^|\s)#[^\n]*/g;
const REDIRECT = />>?\s*([^\s<>|&;()]+)/g;
const STDIN = /<\s*\S+/g;

// the efforts whose ledger a shell word is: a ledger named inside a longer word (a sed script, a .bak copy) is not that file
const ledgersOf = (words) => words.flatMap((word) => BUILD_STATE_PATH.exec(word)?.slice(1) ?? []);
const commandOf = (segment) => segment.trim().replace(PREFIX, '');

// the repl shell helper quotes each interpolated value, so a path reads 'dir'/build-state.md: quotes around a path-like word go; quoted prose, quoted patterns, a here-doc body and a comment name no file
const bareCommand = (command) => command
  .replace(HEREDOC, (_match, _quote, tag, rest) => `<<${tag}${rest}`)
  .replace(QUOTED, (quoted) => (/\s/.test(quoted) || !quoted.includes('/') ? '_' : quoted.slice(1, -1)))
  .replace(COMMENT, (_match, before) => before);

// what one tool call wrote. wrote: the efforts whose build-state.md it wrote, by a write or edit of one, a redirect into one, tee or sed -i on one, cp or mv onto one. own: the effort whose folder the lead's own write or edit put a file in. a read, a reader command (cat, rg, grep, wc, head, tail, git diff, ls), a file a writer takes on stdin and a script given a ledger show no write: they name no effort
const writesOf = ({ name, input }) => {
  if ((name === 'Write' || name === 'Edit') && typeof input?.file_path === 'string') return { wrote: ledgersOf([input.file_path]), own: EFFORT_FILE.exec(input.file_path)?.slice(1) ?? [] };
  if (name !== 'Bash' || typeof input?.command !== 'string' || !input.command.includes('build-state.md')) return { wrote: [], own: [] };
  return {
    wrote: bareCommand(input.command).split(SEGMENT).map(commandOf).flatMap((segment) => {
      const words = segment.replace(STDIN, ' ').split(/[\s()]+/).filter(Boolean);
      return ledgersOf([
        ...[...segment.matchAll(REDIRECT)].map((hit) => hit[1]),
        ...(IN_PLACE.test(segment) ? words : []),
        ...(COPIES.test(segment) ? words.slice(-1) : []),
      ]);
    }),
    own: [],
  };
};

const NO_EFFORT = 'no effort found';
const ARGUMENTS = '\nARGUMENTS:';
// the first word of a run's arguments: a path through team-session/, or the effort's bare name
const NAMED = /^(?:(?:\S*?\/)?team-session\/)?([A-Za-z0-9._-]+)/;

// the efforts a run load's arguments may name: the load ends with the line ARGUMENTS: and what the run was called with, the session dir first. a pasted path can wrap inside a word, so the first word is read with each line wrap (a newline and the indentation around it) dropped, then as written, where a second line is prose
const namedEfforts = (load) => {
  const text = textsOf(load).join('\n');
  const at = text.lastIndexOf(ARGUMENTS);
  if (at === -1) return [];
  const args = text.slice(at + ARGUMENTS.length).trim();
  return [args.replace(/\s*\n\s*/g, ''), args].flatMap((form) => NAMED.exec(form)?.slice(1) ?? []);
};

// the efforts a run's stop is checked on, and a note where there is none: main-thread tool calls after the latest banner load, a run load only, a failed call left out; an effort counts when the project holds its ledger. first the efforts whose build-state.md a call wrote. where no ledger write shows (a path built from a variable, a script, a tool the reader does not know), the effort the run load's arguments name; where they name none, the one effort whose folder the lead's own write or edit put a file in; files in more than one effort's folder name none. a run is never checked on an effort it only read. ends: the checked efforts whose run end the stop reports. a run may also write a row in another effort's ledger, and that effort's open items are not its work: where the arguments name an effort, only that one
const runEfforts = (entries, projectDir) => {
  const at = entries.findLastIndex(isBannerLoad);
  if (at === -1 || !isRunLoad(entries[at])) return { efforts: [], ends: [], note: NO_EFFORT };
  const blocks = entries
    .slice(at + 1)
    .filter((entry) => entry?.isSidechain !== true && Array.isArray(entry?.message?.content))
    .flatMap((entry) => entry.message.content.map((block) => ({ type: entry.type, block })));
  const failed = new Set(blocks.filter(({ type, block }) => type === 'user' && block?.type === 'tool_result' && block.is_error === true).map(({ block }) => block.tool_use_id));
  const calls = blocks.filter(({ type, block }) => type === 'assistant' && block?.type === 'tool_use' && !failed.has(block.id)).map(({ block }) => block);
  const held = (efforts) => [...new Set(efforts)].filter((effort) => effort !== '_observability' && !/^\.+$/.test(effort) && existsSync(join(projectDir, 'team-session', effort, 'build-state.md')));
  const found = calls.map(writesOf);
  const wrote = held(found.flatMap((call) => call.wrote));
  const named = held(namedEfforts(entries[at])).slice(0, 1);
  if (wrote.length > 0) return { efforts: wrote, ends: named.length > 0 ? wrote.filter((effort) => named.includes(effort)) : wrote, note: null };
  if (named.length > 0) return { efforts: named, ends: named, note: null };
  const own = held(found.flatMap((call) => call.own));
  if (own.length === 1) return { efforts: own, ends: own, note: null };
  return { efforts: [], ends: [], note: own.length === 0 ? NO_EFFORT : `${NO_EFFORT}: no ledger write, and files written in ${own.length} efforts (${own.join(', ')})` };
};

export const sessionsOf = (entries, projectDir) => runEfforts(entries, projectDir).efforts;

// the transcript records a deny only after the tool_result lands: parallel tool calls and the create + run hook copies fire before that, so an exclusive marker holds the once
const claimBannerDeny = (transcriptPath, loadId) => {
  const dir = join(tmpdir(), 'teamkit-banner-gate');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, createHash('sha256').update(`${transcriptPath}\0${loadId}`).digest('hex')), '', { flag: 'wx' });
};

export const bannerGateOutput = (config, input) => {
  if (!config.afk || typeName(input) !== 'object') return '';
  if (input.agent_id != null || input.agent_type != null) return '';
  if (!nonEmpty(input.tool_name) || BANNER_GATE_EXEMPT.includes(input.tool_name)) return '';
  if (!nonEmpty(input.transcript_path)) return '';
  try {
    const loadId = pendingBannerLoad(readFileSync(input.transcript_path, 'utf8'));
    if (loadId === null) return '';
    claimBannerDeny(input.transcript_path, loadId);
  } catch {
    return '';
  }
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: bannerGateReason } })}\n`;
};

const readStdinJson = () => {
  try {
    const value = JSON.parse(readFileSync(0, 'utf8'));
    return typeName(value) === 'object' ? value : null;
  } catch {
    return null;
  }
};

const hookProjectDir = (input) => {
  if (nonEmpty(process.env.CLAUDE_PROJECT_DIR)) return process.env.CLAUDE_PROJECT_DIR;
  if (nonEmpty(input?.cwd)) return input.cwd;
  return process.cwd();
};

const stringOrNull = (value) => (typeof value === 'string' ? value : null);

const writeLog = (entry) => {
  const file = process.env.TEAMKIT_CONFIG_LOG;
  if (!nonEmpty(file) || !isAbsolute(file)) return;
  try {
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
  } catch {
    // debug log must never change stdout or the exit code
  }
};

const PANEL_SCRIPT = 'node .claude/skills/team-kit-run/scripts/decision-panel.mjs';
const BLOCK_FAILS = 8;
const BLOCK_EFFORTS = 3;
const NOTE_CHARS = 200;

// checked is one { effort, dir, code, fails } per session the stop checked; null when no check fails. the text is bounded in total: at most 3 failing efforts in full, the rest in one line that names no effort and no command, and at most 8 FAIL lines over the 3, each cut to 200 chars: the check command in an effort's first line gives the rest
export const panelBlockText = (checked) => {
  const failing = checked.filter(({ code }) => code === 1);
  if (failing.length === 0) return null;
  let left = BLOCK_FAILS;
  return [
    ...failing.slice(0, BLOCK_EFFORTS).flatMap(({ effort, dir, fails }) => {
      const shown = fails.slice(0, left);
      left -= shown.length;
      return [
        `TeamKit run: the decision-panel check fails for ${effort} (${PANEL_SCRIPT} check ${dir}). An adoption in a run rests on a panel verdict (.claude/skills/team-kit-run/references/decision-panel.md); no adopt verdict parks.`,
        ...shown.map((line) => (line.length > NOTE_CHARS ? `${line.slice(0, NOTE_CHARS - 1)}…` : line)),
        ...(fails.length > shown.length ? [`+${fails.length - shown.length} more FAIL lines`] : []),
      ];
    }),
    ...(failing.length > BLOCK_EFFORTS ? [`+${failing.length - BLOCK_EFFORTS} more efforts fail the check: a later stop names them`] : []),
    `For each line: record what it lacks (the verdict path, the marker, the card's Panel field, the quoted conditions), or run the brief, or PARK the item into Blocked on you and say so in the final message: its row loses the marker and the adopt verdict's panel: cite, its card takes Status PARKED, a journal fault is voided (${PANEL_SCRIPT} void <abs session> <decisionId>). Each set of FAIL lines blocks one stop; check again after a fix.`,
  ].join('\n');
};

// a failing check blocks a stop once per lead and set of FAIL lines: the stop after a block is a hook continuation, and the one after that would be blocked again for an item that is parked for good. an exclusive marker holds the once across stops, as claimBannerDeny does across hook copies. line numbers stay out of the set, so a ledger that grows above a failing row is the same set
const panelMarker = (transcriptPath, effort, fails) => {
  const set = fails.map((line) => line.replace(/(\.(?:md|ndjson|json)):\d+/g, '$1')).join('\n');
  return join(tmpdir(), 'teamkit-panel-block', createHash('sha256').update(`${transcriptPath}\0${effort}\0${set}`).digest('hex'));
};

// told: the marker is there already, the one case where a failing check is no block. any other error is the note of the audit row and still blocks a first stop: a temp dir that takes no marker must not turn a failing check into a nudge. it blocks no hook continuation (runStop), so the loop ends
const claimPanelBlock = (marker) => {
  try {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, '', { flag: 'wx' });
    return { told: false, note: null };
  } catch (error) {
    const told = error?.code === 'EEXIST' && error.path === marker;
    return { told, note: told ? null : `marker error: ${oneLine(error?.code ?? error?.message ?? error)}` };
  }
};

// a set is told when its lines are shown, and a block shows 3 efforts in full: the failing efforts are claimed in order until 3 sets are new, and an effort past them keeps its marker free for a later stop
const claimPanelBlocks = (failing) => {
  const claims = new Map();
  for (const { effort, marker } of failing) {
    if ([...claims.values()].filter(({ told }) => !told).length === BLOCK_EFFORTS) break;
    claims.set(effort, claimPanelBlock(marker));
  }
  return claims;
};

// decision-panel.mjs loads here alone, and only when there is an effort to check: banner, ask-gate, banner-gate and a stop with no effort never load it. an effort whose ledger cannot be read is noted and not checked: a ledger gone since the run wrote it is no failed check
const checkEfforts = async (efforts, projectDir) => {
  if (efforts.length === 0) return [];
  const { checkSession, tallySession } = await import('./decision-panel.mjs');
  return efforts.map((effort) => {
    const dir = join(projectDir, 'team-session', effort);
    try {
      readFileSync(join(dir, 'build-state.md'));
    } catch {
      return { effort, dir, note: 'ledger unreadable' };
    }
    const { code, out = [] } = checkSession(dir);
    return { effort, dir, code, fails: out.filter((line) => line.startsWith('FAIL: ')), tally: tallySession(dir) };
  });
};

// the audit record of a run's stop check, one row per checked session; a project with no team-session folder keeps none
const recordStopCheck = (projectDir, input, emitted, rows) => {
  try {
    if (!existsSync(join(projectDir, 'team-session'))) return;
    const dir = join(projectDir, 'team-session', '_observability');
    mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString();
    const lines = rows.map((row) => JSON.stringify({ ts, event: 'stop-check', session: null, session_id: stringOrNull(input.session_id), ...row, emitted, stop_hook_active: input.stop_hook_active === true }));
    // one write, so hook copies stopping together cannot interleave rows
    appendFileSync(join(dir, 'panel-check.ndjson'), `${lines.join('\n')}\n`);
  } catch {
    // the audit record must never change stdout or the exit code
  }
};

const END_SCRIPT = 'node .claude/skills/team-kit-run/scripts/check-run-end.mjs';
const END_IDS = 8;

// open: the efforts whose run end check reads OPEN, as { effort, dir, open }. bounded like the block text: 3 efforts, 8 ids each
export const openNudgeText = (open, afkMd) => {
  const named = open.slice(0, BLOCK_EFFORTS).map(({ effort, dir, open: ids }) => `${effort}: ${ids.slice(0, END_IDS).join(', ')}${ids.length > END_IDS ? ` and ${ids.length - END_IDS} more` : ''} (${END_SCRIPT} ${dir})`);
  return `TeamKit run: open items left — ${named.join('; ')}${open.length > BLOCK_EFFORTS ? `; and ${open.length - BLOCK_EFFORTS} more efforts` : ''}. Continue them through the run's agents, with no question to the user. What only a person can move is parked (${afkMd} §Run): its state cell in build-state.md reads "parked: <reason>" and it goes to Blocked on you. Stopping is correct when a live user message told the run to stop or hold or asked to be consulted, a Workflow launch was denied or cancelled, a /goal reached its turn limit, or the turn is not run work.`;
};

// the headings of a run's final message (the run skill's Output section), written as "## Found", "**Found**" or "Found:"
const REPORT_HEADINGS = ['Blocked on you', 'Adopted for you', 'Changed', 'Found', 'Next'].map((name) => new RegExp(`^\\s*(?:(?:#{1,6}\\s+(?:\\*\\*)?|\\*\\*)${name}\\b|${name}\\s*:)`, 'm'));
const REPORT_MIN = 4;
const isReport = (text) => REPORT_HEADINGS.filter((heading) => heading.test(text)).length >= REPORT_MIN;

// the hook input carries the last message; a transcript can lag behind it at a stop, so it is the fallback
const lastMessage = (input, entries) => {
  if (nonEmpty(input.last_assistant_message)) return input.last_assistant_message;
  const last = entries.findLast((entry) => entry?.type === 'assistant' && entry.isSidechain !== true && textsOf(entry).length > 0);
  return last === undefined ? '' : textsOf(last).join('\n');
};

// where each of these efforts stands, by check-run-end.mjs; null when that cannot be read. it loads here alone, as decision-panel.mjs does above
const endsOf = async (checked) => {
  try {
    const { runEnd } = await import('./check-run-end.mjs');
    return checked.map(({ effort, dir, code, fails }) => (code === undefined ? { effort, dir, state: 'UNREADABLE' } : { dir, ...runEnd(dir, { panel: { code, out: fails } }) }));
  } catch {
    return null;
  }
};

// what a stop that nothing blocks says: the open items; nothing for a run that ended done or parked, nor for a final report where no ledger says how the run stands; else the run nudge
const stopText = (ends, last, afkMd) => {
  if (ends === null) return runNudgeText(afkMd);
  const open = ends.filter(({ state }) => state === 'OPEN');
  if (open.length > 0) return openNudgeText(open, afkMd);
  return (ends.length > 0 && ends.every(({ state }) => state !== 'UNREADABLE')) || isReport(last) ? '' : runNudgeText(afkMd);
};

// a run's stop: each effort of the run (runEfforts) goes through the decision-panel check, and a failing one blocks the stop, once for its set of FAIL lines; a stop nothing blocks says what stopText says. the hitl relay and a background task skip the checks; any throw prints what the stop printed before them
const runStop = async (config, input, entries, projectDir) => {
  const afkMd = afkMdPath();
  const plain = stopNudgeOutput(config, input, process.env, afkMd, RUN_LANE);
  const unchecked = { out: plain, emitted: plain === '' ? 'none' : 'nudge' };
  if (process.env.HITL_RELAY === '1' || tasksRunning(input)) return unchecked;
  try {
    const seen = runEfforts(entries, projectDir);
    const checked = await checkEfforts(seen.efforts, projectDir);
    const again = input.stop_hook_active === true;
    const failing = checked.filter(({ code }) => code === 1).map((item) => ({ ...item, marker: panelMarker(input.transcript_path, item.effort, item.fails) }));
    const claims = claimPanelBlocks(failing);
    // a hook continuation blocks on a new set too, and only the markers end that loop: one that cannot be written blocks no continuation
    const endless = again && [...claims.values()].some(({ note }) => note !== null);
    // the block: each claimed set that is new, then the efforts past them whose set no stop has told yet
    const block = endless ? null : panelBlockText(failing.filter(({ effort, marker }) => (claims.has(effort) ? !claims.get(effort).told : !existsSync(marker))));
    const ends = again || block !== null ? null : await endsOf(checked.filter(({ effort }) => seen.ends.includes(effort)));
    const out = stopNudgeOutput(config, input, process.env, afkMd, RUN_LANE, block, stopText(ends, lastMessage(input, entries), afkMd));
    const emitted = out === '' ? 'none' : block === null ? 'nudge' : 'block';
    // how the run stands goes into the row where the ledger says it
    const endOf = (effort) => ends?.find((end) => end.effort === effort && end.state !== 'UNREADABLE')?.state;
    const rows = checked.map(({ effort, note, code, fails, tally }) => (note ? { session: effort, note } : { session: effort, code, fails: fails.length, first_fail: fails[0]?.slice(0, NOTE_CHARS) ?? null, tally, ...(claims.get(effort)?.note ? { note: claims.get(effort).note } : {}), ...(endOf(effort) ? { end: endOf(effort) } : {}) }));
    recordStopCheck(projectDir, input, emitted, rows.length > 0 ? rows : [{ note: seen.note.slice(0, NOTE_CHARS) }]);
    return { out, emitted };
  } catch (error) {
    recordStopCheck(projectDir, input, unchecked.emitted, [{ note: `check error: ${oneLine(error?.message ?? error).slice(0, NOTE_CHARS)}` }]);
    return unchecked;
  }
};

// banner takes the lane as the last argument after the project dir, so an unquoted path split on spaces keeps it; the hooks take it right after the mode; banner-gate stays afk-only
const laneArg = (mode) => {
  const value = mode === 'banner' ? process.argv.slice(4).at(-1) : mode === 'ask-gate' || mode === 'stop-nudge' ? process.argv[3] : undefined;
  return value === RUN_LANE ? RUN_LANE : null;
};

const run = async (mode, lane) => {
  if (mode === 'banner') {
    const arg = process.argv[3];
    const projectDir = nonEmpty(arg) ? arg : nonEmpty(process.env.CLAUDE_PROJECT_DIR) ? process.env.CLAUDE_PROJECT_DIR : process.cwd();
    const config = resolveConfig(projectDir);
    return { out: renderBanner(config, lane), projectDir, config, lane, emitted: 'banner', input: null };
  }
  if (mode === 'ask-gate' || mode === 'stop-nudge') {
    const input = readStdinJson();
    const projectDir = hookProjectDir(input);
    const config = resolveConfig(projectDir);
    const entries = transcriptEntries(input);
    const runLoad = activeLane(RUN_LANE, input, entries) === RUN_LANE;
    const active = lane === RUN_LANE && runLoad ? RUN_LANE : null;
    if (mode === 'stop-nudge' && active === RUN_LANE) return { ...(await runStop(config, input, entries, projectDir)), projectDir, config, lane: active, input };
    // a copy with no run argument stays silent while the latest load is the run skill's: the run copy answers, so the afk text never steers run work
    const out = lane !== RUN_LANE && runLoad
      ? ''
      : mode === 'ask-gate'
        ? askGateOutput(config, input, afkMdPath(), localDate(new Date()), active)
        : stopNudgeOutput(config, input, process.env, afkMdPath(), active);
    return { out, projectDir, config, lane: active, emitted: out === '' ? 'none' : mode === 'ask-gate' ? 'deny' : 'nudge', input };
  }
  if (mode === 'banner-gate') {
    const input = readStdinJson();
    const projectDir = hookProjectDir(input);
    const config = resolveConfig(projectDir);
    const out = bannerGateOutput(config, input);
    return { out, projectDir, config, lane: null, emitted: out === '' ? 'none' : 'deny', input };
  }
  const projectDir = process.cwd();
  return { out: '', projectDir, config: resolveConfig(projectDir), lane: null, emitted: 'none', input: null };
};

const main = async () => {
  const mode = process.argv[2];
  const logMode = ['banner', 'ask-gate', 'stop-nudge', 'banner-gate'].includes(mode) ? mode : 'unknown';
  const lane = laneArg(mode);
  let result;
  try {
    result = await run(mode, lane);
  } catch (error) {
    const config = { afk: false, autoRun: false, file: 'present', missing: [], warnings: [`WARNING: reader error (${oneLine(error?.message ?? error)}) — ${FORCED}`] };
    result = mode === 'banner'
      ? { out: renderBanner(config, lane), projectDir: '', config, lane, emitted: 'banner', input: null }
      : { out: '', projectDir: '', config, lane: null, emitted: 'none', input: null };
  }
  try {
    if (result.out) process.stdout.write(result.out);
  } catch {
    // a closed stdout must not turn into a non-zero exit
  }
  const { input } = result;
  const isStop = logMode === 'stop-nudge';
  writeLog({
    t: new Date().toISOString(),
    mode: logMode,
    // the lane that governed the output: a run hook whose latest load is not a run load logs null
    lane: result.lane,
    projectDir: result.projectDir,
    afk: result.config.afk,
    autoRun: result.config.autoRun,
    emitted: result.emitted,
    stopHookActive: isStop && input ? input.stop_hook_active === true : null,
    backgroundTasks: isStop && Array.isArray(input?.background_tasks) ? input.background_tasks.length : null,
    hitlRelay: process.env.HITL_RELAY === '1',
    toolUseId: stringOrNull(input?.tool_use_id),
    sessionId: stringOrNull(input?.session_id),
    pid: process.pid,
  });
  process.exitCode = 0;
};

// argv[1] is the symlink path for run/resume while import.meta.url is the target; argv[1] is undefined on import
const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };

if (isMain()) main();
