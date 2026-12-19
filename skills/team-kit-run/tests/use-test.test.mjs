import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const script = join(root, '.claude', 'workflows', 'use-test.js')
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
const body = new AsyncFunction('agent', 'parallel', 'phase', 'log', 'args', readFileSync(script, 'utf8').replace(/^export const meta/m, 'const meta'))

const ARGS = {
  root: '/repo',
  session: '/repo/team-session/e1/',
  now: '2026-12-16T21:10:00Z',
  request: 'REQUEST-TEXT find me flats under 450k',
  howToUse: 'HOW-TEXT run bin/flats --help',
  truth: 'TRUTH-TEXT count the rows yourself',
  users: [{ key: 'buyer', who: 'WHO-BUYER.', goal: 'GOAL-BUYER' }, { key: 'agent-1', who: 'WHO-AGENT', goal: 'GOAL-AGENT', sessions: 1 }],
}
const DIR = '/repo/team-session/e1/use-test/20261216T211000Z'
const CHECKED = 'two confirmed\nCOUNTS: buyer-1, CHECK-2\nSTATUS: CLEAN'

// replies: label to text, null or an Error to throw. every stage finishes by default
const run = async (args = ARGS, replies = {}) => {
  const calls = []
  const agent = async (prompt, opts) => {
    calls.push({ prompt, ...opts })
    const reply = opts.label in replies ? replies[opts.label] : opts.label === 'recheck' ? CHECKED : 'ok\nSTATUS: CLEAN'
    if (reply instanceof Error) throw reply
    return reply
  }
  const out = await body(agent, (thunks) => Promise.all(thunks.map((t) => t())), () => {}, () => {}, args)
  return { out, calls, users: calls.filter((c) => c.phase === 'Use'), checks: calls.filter((c) => c.phase === 'Recheck') }
}

test('use-test: users get the request, their role and the way in, never the truth; the checker gets the truth, after them', async () => {
  const { out, calls, users, checks } = await run()
  assert.deepEqual(calls.map((c) => c.label), ['use:buyer', 'use:agent-1', 'recheck'])
  for (const [i, u] of users.entries()) {
    const own = DIR + '/' + ARGS.users[i].key + '/'
    for (const text of ['REQUEST-TEXT', 'HOW-TEXT', ['WHO-BUYER. ', 'WHO-AGENT. '][i], ARGS.users[i].goal, own]) assert.ok(u.prompt.includes(text), text)
    assert.ok(u.prompt.startsWith('Phase: persona\n'))
    assert.ok(!u.prompt.includes('TRUTH-TEXT'), 'a user was shown how the truth is computed')
    assert.match(u.prompt, /No source code, plan, design, contract/)
  }
  assert.match(users[0].prompt, /over 3 short sessions/)
  assert.match(users[1].prompt, /over 1 short sessions/)
  assert.ok(checks[0].prompt.includes('TRUTH-TEXT') && checks[0].prompt.includes(DIR + '/buyer/{journal.md,issues.json}'))
  for (const text of ['sets your output paths', 'not a grade of the product', 'that user was not blind', '"## Not blind"']) assert.ok(checks[0].prompt.includes(text), text)
  assert.deepEqual(out, {
    stage: 'use-test', run: '20261216T211000Z', record: DIR + '/recheck.md',
    users: { expected: 2, finished: ['buyer', 'agent-1'], unfinished: [] },
    status: 'clean', counts: ['buyer-1', 'CHECK-2'], reply: CHECKED,
  })
})

test('use-test: each role it dispatches exists, and a fence given in args reaches every agent', async () => {
  const { calls } = await run({ ...ARGS, fences: 'FENCE-TEXT' })
  for (const c of calls) {
    assert.ok(existsSync(join(root, '.claude', 'agents', c.agentType + '.md')), c.agentType)
    assert.ok(c.prompt.includes('FENCE-TEXT'), c.label)
  }
})

test('use-test: the list of what counts fails closed: no line, an empty one or prose is unknown, never none', async () => {
  const counts = async (line) => {
    const { out } = await run(ARGS, { recheck: line + '\nSTATUS: CLEAN' })
    return [out.status, out.counts]
  }
  assert.deepEqual(await counts('COUNTS: none'), ['clean', []])
  assert.deepEqual(await counts('**COUNTS:** "buyer-1", agent-1-2.'.replaceAll('"', String.fromCharCode(96))), ['clean', ['buyer-1', 'agent-1-2']])
  for (const line of ['COUNTS: buyer-1; CHECK-2', 'COUNTS: buyer-1 and CHECK-2']) assert.deepEqual(await counts(line), ['clean', ['buyer-1', 'CHECK-2']], line)
  for (const line of ['all good', 'COUNTS:', 'COUNTS: none that matter', 'COUNTS: see table']) assert.deepEqual(await counts(line), ['errors_remaining', null], line)
})

test('use-test: an unfinished user keeps the result from reading clean; with none finished there is no recheck', async () => {
  const one = await run(ARGS, { 'use:buyer': null })
  assert.equal(one.checks.length, 1)
  assert.equal(one.out.status, 'errors_remaining')
  assert.deepEqual(one.out.counts, ['buyer-1', 'CHECK-2'])
  assert.deepEqual(one.out.users, { expected: 2, finished: ['agent-1'], unfinished: [{ key: 'buyer', status: 'errors_remaining' }] })
  const none = await run(ARGS, { 'use:buyer': 'no way in\nSTATUS: BLOCKED — refused', 'use:agent-1': new Error('stalled') })
  assert.equal(none.checks.length, 0)
  assert.deepEqual([none.out.status, none.out.counts], ['blocked', null])
  assert.equal(none.out.reply, 'no way in\nSTATUS: BLOCKED — refused', 'the first blocked user says why')
  const capped = new Error('agent() call cap reached (1000); budget.remaining() is 5')
  assert.match((await run(ARGS, { 'use:buyer': capped, 'use:agent-1': capped })).out.reply, /^STATUS: BLOCKED \(agent cap reached at use:buyer: /)
  assert.match((await run(ARGS, { recheck: new Error('Token budget exhausted') })).out.reply, /^STATUS: BLOCKED \(budget exhausted at recheck: /)
  assert.match((await run(ARGS, { recheck: new Error('subprocess died') })).out.reply, /^STATUS: ERRORS_REMAINING \(transport: recheck: /)
  const blocked = await run(ARGS, { recheck: 'COUNTS: none\nSTATUS: BLOCKED' })
  assert.equal(blocked.out.status, 'blocked')
})

test('use-test: missing or unusable args stop the run before any agent, named', async () => {
  const { truth, ...noTruth } = ARGS
  await assert.rejects(run(noTruth), /args missing: truth\./)
  await assert.rejects(run({}), /root, session, now, request, howToUse, truth, users\./)
  await assert.rejects(run({ ...ARGS, users: [{ key: 'a', who: 'x' }] }), /users\[0\]\.goal/)
  await assert.rejects(run({ ...ARGS, users: [ARGS.users[0], ARGS.users[0]] }), /unique/)
  await assert.rejects(run({ ...ARGS, users: [{ ...ARGS.users[0], key: '../x' }] }), /letters, digits and dashes/)
  await assert.rejects(run({ ...ARGS, now: 'today' }), /iso time/)
  assert.equal((await run(JSON.stringify(ARGS))).out.status, 'clean')
})

test('use-test: the workflow lint finds nothing', () => {
  const out = execFileSync(process.execPath, [join(root, '.claude', 'scripts', 'validate-workflow.mjs'), script, '--json'], { encoding: 'utf8' })
  const { pass, errors, warnings } = JSON.parse(out)
  assert.deepEqual({ pass, errors, warnings }, { pass: true, errors: [], warnings: [] })
})
