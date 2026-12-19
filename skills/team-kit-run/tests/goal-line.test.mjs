import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const read = (path) => readFileSync(join(root, path), 'utf8')
const RUN = '.claude/skills/team-kit-run/SKILL.md'
const HEADING = 'Keeping the run going with /goal'

test('the /goal line: one home, short enough to paste, and its command prints the line the goal waits for', () => {
  const section = read(RUN).split('## ' + HEADING + '\n')[1].split('\n## ')[0]
  const goals = section.split('\n').filter((line) => line.startsWith('/goal '))
  assert.equal(goals.length, 1)
  const [goal] = goals
  const session = '/Volumes/a-long-volume-name/some-monorepo/team-session/20261216-an-effort-with-a-long-name'
  assert.ok(goal.replaceAll('<abs session>', session).length <= 1500)
  assert.doesNotMatch(goal.replaceAll('<abs session>', ''), /<[^>]+>/, 'a placeholder create Step 7b does not fill')
  for (const path of ['.claude/skills/team-kit-create/SKILL.md', '.claude/skills/team-kit-resume/SKILL.md', '.claude/skills/team-kit-create/references/afk.md']) {
    assert.ok(!read(path).includes('/goal Run the sealed effort'), path + ' restates the goal text')
  }
  assert.ok(read('.claude/skills/team-kit-create/SKILL.md').split('### 7b:')[1].includes(HEADING), 'create Step 7b does not point at the goal text')

  const [, command] = /`node (\S+check-run-end\.mjs) <abs session>`/.exec(goal)
  const { stdout, status } = spawnSync(process.execPath, [command, session], { cwd: root, encoding: 'utf8' })
  const last = stdout.trim().split('\n').at(-1)
  assert.equal(status, 2)
  for (const state of ['DONE', 'PARKED', 'OPEN', 'UNREADABLE']) assert.ok(goal.includes('"RUN END: ' + state + '"'), state)
  assert.ok(last.startsWith('RUN END: UNREADABLE '), last)
})

test('a /goal the user typed approves create Step 5 and nothing wider', () => {
  const step5 = read('.claude/skills/team-kit-create/SKILL.md').split('## Step 5: Present Design')[1].split('\n## Step 6')[0]
  const rule = step5.split('\n').find((line) => line.includes('is the Step 5 approval**'))
  assert.ok(rule, 'create Step 5 lost the rule')
  for (const kept of ['rejected Blocker', 'open `silent` finding', 'budget grant', 'Destination or Out of scope', 'Step 7b launch', 'human-gated action', 'a goal check-in is never one']) assert.ok(rule.includes(kept), kept)
})
