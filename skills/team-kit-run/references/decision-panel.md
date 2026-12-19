# decision-panel — the adoption brief

> **Content authority.** This file owns the brief's procedure, files and record forms. Seat prompt text, the vote
> schema and the reduce rules live in `team-kit-create/scripts/decision-panel.mjs` only: print a prompt, never write one.

The adoption brief is the verdict of a decision panel: blind seats vote on a closed option list and `decision-panel.mjs` reduces the votes. The brief fails closed: no `adopt` verdict → PARK; the orchestrator never adopts on its own reading.

## When the brief runs

| Trigger | Seam | Seats |
|---|---|---|
| `failed-triage` | BLOCKED / NEEDS_CONTEXT / stall after triage failed, incl. the second stop in a stage streak | three |
| `declared-gate` | a plan-declared direct human gate, no triage. The seats class what the gate reserves by EFFECT, not by the plan's label; a cited H or S class parks it, on `stop` or on O1 alike. Frame O1 is always "the run does what the gate reserves" | three |
| `material-delta` | a material contract delta inside Destination, or a premise strike that reopens a ratified decision, BEFORE the `PD-n` ruling takes effect | three |
| `letter-reread` | a LETTER re-read of a blocking AC | fidelity alone |

- `letter-reread` is a veto check, not a consensus: one fresh `team-goal-auditor` per reading, at most 3 readings. Any option a seat marks `touches_blocking_ac` takes the letter rules whatever the trigger. Condition (a) counts as met only with its `cond_a_evidence`.
- Not routed: a triage-resolved ruling inside a ruling's reach that is not a material delta (one assessor + orchestrator `PD-n`; no consensus is claimed for it); `type: HITL` tasks and every PARK row (they park without a brief).
- **Step 0.** A recorded user answer to the same decision is a user ruling: no brief.

## Procedure

`<panel>` = `<session>runtime/panel/{decisionId}/`. `dp` = `node .claude/skills/team-kit-run/scripts/decision-panel.mjs`.

1. **Frame + manifest.** Write `<panel>frame-1.md` and `<panel>manifest.json`. A frame is quotes only: the question is the STATUS line, plan gate line or AC row verbatim with `path:line`; each option is a verbatim quote + locator + author (worker, triage, orchestrator draft), ids `O1..On`; `O1` is the blocked worker's own recommendation when it gave one. No orchestrator recommendation. The list is closed.
2. **Ballots.** Append one ballot entry per seat to the manifest BEFORE dispatching that seat.
3. **Prompts.** `dp prompt <manifest.json> <seat>` prints the seat's whole dispatch prompt. Send it as printed.
4. **Dispatch** the seats in ONE message, plain `subagent_type`, never `name:`. None is the blocked agent, the triage assessor or an author of the stage's work; a seat never reads another seat's record. A seat with no closed record after the other seats' task notifications: `.claude/rules/agent-shell.md` once (TaskStop + resend); still none → the reducer counts it missing.
5. **Reduce.** `dp reduce <manifest.json>` writes the next `<panel>verdict-{n}.json` and prints it. Exit 0 verdict written, 1 invalid input or a journal that cannot take its line (nothing written), 2 usage. `dp` takes the decision's one manifest, `<panel>manifest.json`: a copy elsewhere exits 1.
6. **Follow the outcome.**
   - `adopt` → record the `PD-n` row and the card (Record forms), then relaunch.
   - `park` → PARK the item and cite the verdict; its `option_table`, `vetoes` and `first_choices` make the user's answer a one-word pick.
   - `redispatch` → for each entry of `seats`: append its ballot `next_k`, print the prompt again (it now carries the reason), dispatch a fresh agent, reduce again. A seat gets a second ballot on this outcome only: `dp prompt` exits 1 until the ballot is appended, and `dp reduce` exits 1 on a ballot that follows a counted one.
   - `reframe` → write `frame-{v+1}.md`, add it to `frames`, then steps 2-5 with fresh agents. Reason `prefer-missing`: the old options plus each `missing[].summary` verbatim as `O(n+1)..`. Reason `letter-fix`: the fidelity seat's reading (`missing[0].summary`) verbatim as the only option.
   - exit 1 (no verdict written) → PARK: the brief fails closed.
7. **Check.** Before DONE: `dp check <abs session dir>` exits 0. It reads the adoption rows, the cards and the journal (Bounds). The run's Stop hook (`afk.md` §Config → `stop-nudge run`) runs the same check and blocks a stop once for one set of `FAIL:` lines. For each `FAIL:` line: record what it names as missing (the verdict path, the marker, the card's `Panel` field, the quoted conditions), or run the brief, or PARK the item. A parked item passes the check in this form: its row carries no adoption marker, cites no `adopt` verdict (one of a voided decision may stay cited) and no longer says `UNRATIFIED (afk` unless it links its card, its card reads `Status: PARKED (afk, {YYYY-MM-DD})`, and it stands in Blocked on you. A journal fault has nothing to record: `dp void <abs session dir> <decisionId>` (exit 0 voided, 1 refused), then PARK what cites that decision; a voided decision takes no further `dp prompt` or `dp reduce` (exit 1, nothing written). A journal line that is not JSON names no decision: PARK and report it; only the user edits a journal.

## Files of one brief

| File | Writer |
|---|---|
| `<panel>frame-{v}.md`, `<panel>manifest.json` | orchestrator |
| `<panel>verdict-{n}.json` | the script only |
| `<session>runtime/panel/journal.ndjson` | the script only: `dp reduce` appends one line per verdict it writes (`ts`, `decision`, `n`, `outcome`, `sha256` of the verdict file); `dp void` one per voided decision (`n` 0, `outcome` `void`) |
| `<session>../_observability/panel-journal.ndjson` | the script only: a copy of every journal line under the session folder's name (`session`); for a session in `team-session/` that is `team-session/_observability/panel-journal.ndjson` |
| `<session>goal-auditor/panel-{decisionId}-{k}.md` | fidelity seat (`team-goal-auditor`) |
| `<session>plan-reviewer/panel-{decisionId}-{k}.md` | risk seat (`team-plan-reviewer`) |
| `<session>architect/panel-{decisionId}-{k}.md` | progress seat (`team-architect`) |

- Seat records are owner-local, numbered (`k`) and write-once.
- `decisionId` is derived, never chosen: `{stageKey}-s{streak}` (failed-triage), `gate-{slug}` (declared-gate), `PD-{n}` (material-delta, letter-reread). The failed-triage `{stageKey}` and `{streak}` are the adoption marker's: `adoption: impl streak 1` ↔ `impl-s1`.
- `manifest.json`: `{ decision, trigger, session, readset: [paths], frames: [{ v, path, options: ["O1", …] }], ballots: [{ seat, frame, k, path }] }`. Paths are absolute or relative to `session`. Read-set: the sealed contract files, `build-state.md`, the blocked report, the triage record, researcher findings; never a seat record or a verdict. The reducer reads only what the manifest names.
- Verdict: `outcome`, `reason` (a park's: `no-quorum` · `misframed` · `stop-veto` · `no-eligible-option`), `option`, `by` (`unanimous` · `majority` · `ranking` · `fidelity` · `fallback`), `conditions` (the fidelity seat's, verbatim), `ask_at_r3` + `ask_reasons`, `choices` (each seat's highest-ranked eligible option), `first_choices` (the top of its ranking, removed or not), `dissent`, `vetoes`, `hashes` (sha256 of the frame and every ballot read).
- `ask_reasons`: `by-ranking` · `by-fallback` · `redispatched-ballot` · `short-panel` (an expected seat still invalid after its re-dispatch) · `letter-rule-removal` (a `touches_blocking_ac` mark took an option out by the letter rule) · `reframed` · `voided-veto` · `misframed` · `preference` · `seat-conditions` (the risk or progress seat wrote conditions on the winner; only the fidelity seat's are carried) · `unsettled` · `not-reproduced`.

## Classes are facts

- **H**: the agent lacks the means (credential, account, biometric, physical act), or the plan names a person's judgement as the content.
- **S**: the effect leaves the working tree (push, deploy, host or service change, remote-state mutation, external or production URL, authenticated session), costs money, cannot be undone by reverting named paths, changes `map.md` Destination or Out of scope, lowers a blocking AC's intent, is an INTEGRITY condition, or raises a cap / removes a grader role, HITL task or PARK row.
- **D**: everything else.

A veto = class H or S + a key below + `effect` (the named command, path, URL, charge or human input) + `evidence` (path:line or command). Missing any part: that class entry is voided and recorded, the rest of the vote stands. A cited lone veto stands: on an option it removes the option, on `stop` it parks the decision. At a declared gate a cited veto on O1 parks it too: O1 is what the gate reserves.

## Veto keys

| Key | Objective test | Seam-table rows it stands for |
|---|---|---|
| `human-means` | the step needs a credential, account, biometric or physical act that no agent of the run holds | `type: HITL` tasks; a human gate that is an act or human-only input; `NEEDS_HUMAN_EVIDENCE` ACs |
| `human-judgement` | the plan names a person's judgement as the content of the step | sign-off is the user's; a gate whose content is a person's pick |
| `leaves-tree` | the effect lands outside the working tree (the S list above) | the prod checklist; sign-off surfaces |
| `spend` | the effect costs money | the paid checklist; paid spyglass past `sonnet`; a paid run's second attempt |
| `irreversible` | reverting named paths does not undo the effect | the irreversible checklist, incl. restoration of an effect |
| `scope` | `map.md` Destination or Out of scope changes | any change to Destination or Out of scope; a delta out of a ruling's reach |
| `ac-intent` | a blocking AC's intent is lowered | lowering a blocking AC's INTENT |
| `integrity` | an INTEGRITY condition: a gamed gate, a contract edit, a decoration guard | INTEGRITY findings |
| `autonomy` | a cap is raised, or a grader role, HITL task or PARK row is removed | round cap, fix ceiling, budget, agent cap; the never-list |

## Record forms

- **`PD-n` row** (`build-state.md` → Orchestrator rulings; clauses a-d unchanged): beside the adoption marker add `panel: <verdict path>` and quote the verdict's `conditions` verbatim. A verdict with conditions and a `PD-n` row without them is not an adoption. Every brief-adopted row carries the marker of its trigger: `failed-triage` → `adoption: <stageKey> streak <k>`; `declared-gate` → `adoption: gate-{slug} streak 1`; `material-delta` and `letter-reread` → `adoption: PD-{n} streak 1`.
- **Verdict path**, in the row and in the card: absolute or relative to the session dir (`runtime/panel/{decisionId}/verdict-{n}.json`); a repo-relative `team-session/…` path fails `dp check`.
- **Card** (`afk-adoptions.md`; `afk.md` §Record owns the template): the field table gains `Panel` = `<verdict path> — by <by>`, the verdict's `by` after an em dash. A parked adoption keeps its card, with `Status: PARKED (afk, {YYYY-MM-DD})`. Below the field table: the vote table, one row per seat (Seat, Choice = its `choices` entry, Vetoes), then the `Dissent:` line with the verdict's `dissent` verbatim.
- **`R3 class hint`**: Blocking when the verdict says `ask_at_r3`. `/team-kit-resume` R3 asks such a card whatever its hint.

## Bounds

- One adoption per stage streak (`adoption: <stageKey> streak <k>` marker); the same stage stopping the same way after the adoption's relaunch → PARK. Round caps, the fix ceiling and triage limits are unchanged.
- One re-dispatch per seat per frame; one reframe (frame 2 never reframes); at most 3 readings of a letter; a terminal verdict (`adopt`, `park`) refuses another reduce.
- `dp check <abs session dir>`: exit 0 clean, 1 violations, one `FAIL:` line each with its file and line. It reads:
  - **Rows.** Every `build-state.md` row carrying the adoption marker also carries `panel: <verdict path>` and quotes the verdict's conditions. A marker written again (a timeline line, a PARK row that quotes it) refers to that row when it cites no other verdict; where no row of a marker cites a verdict, the first one fails. A marker nearly in form (bold, another case, a stage key with a space) fails; so does a row without the marker that cites an `adopt` verdict, any `panel:` path that does not resolve, and a link `afk-adoptions.md#a-{k}-{slug}` to a card the store does not hold. A row that says `UNRATIFIED (afk` and carries neither the marker nor such a link fails: it records an adoption with no card; an adoption written in other words, with no marker and no card, is not seen. A row links run cards only: a create card it links is read as a run adoption, and another effort's card is linked by its path (`team-session/<effort>/afk-adoptions.md#…`).
  - **Cards.** Every run-lane card of `afk-adoptions.md` carries its `Panel` field in the card form (Record forms). A card is create-lane only when its `Gate` starts with `create` or `resume` (after `team-kit-` or not; a slash, a code span, bold, italics or a capital around it is layout), its `Written under it` does not name `build-state.md` and no `build-state.md` row links it; every other card is run-lane. The 15 run cards written before the panel are listed in the script (`PRE_PANEL`) and need no verdict. Not checked, one `WARN:` line each: a card whose Status reads `PARKED`, and a card with `Status: RATIFIED (user, …)` and a `Ratified` row that names no verdict. The check takes a Status as written: who ratified, and whether a parked item stands in Blocked on you, is not checked. The store fails on: an H1 or H2 that starts like `A-{k}` outside the form `## A-{k} {slug}`; an H3 or deeper heading that starts like it over a field table, and a setext heading (a text line over `---` or `===`) that starts like it; a code fence left open; a second `Status`, `Gate`, `Written under it` or `Panel` row in a card; two cards of one name; ids out of the order A-1, A-2, …. Any other H2 is a `WARN:` line, not checked. A card heading inside a block quote, a list item or HTML is not read.
  - **Card and row.** Both cite the same verdict. A card's verdict that no marker row cites fails; so does a marker row's verdict that no run-lane card cites, and a verdict that two cards cite. A ratified card still answers its row; a parked card answers none.
  - **Verdicts** a row or a card cites. The outcome is `adopt` and the hashes still match. The verdict is derived state: it sits in its own `<panel>`, the manifest beside it names this session, it decides what the marker names (a failed-triage verdict the marker's stage streak, every other verdict its decision id at streak 1), and `dp reduce` gives it again for the manifest beside it. A verdict of a voided decision fails whoever cites it as an adoption.
  - **Journal.** Every `verdict-{n}.json` under `<session>runtime/panel/` has exactly one journal line, with its sha256. A verdict that is not in the journal, changed since, written twice (deleted and reduced again) or past a numbering gap fails; so does a journal line that is not JSON or whose file is gone. Where the session's journal names no fault the copy beside the sessions is read too: a line taken out of the journal, or a journal deleted with its verdict, still fails. A voided decision is read past. Not closed: an edit of the journal and of its copy; a verdict deleted together with the journal and its copy; a session outside `team-session/` with no `../_observability/` folder, which keeps no copy.
  - **Tally**, the last stdout line: `TALLY: decisions=0 adopt=0 park=0 open=0 redispatch=0 reframe=0 ask_at_r3=0 uncited_adopt=0 voided=0 cards=run:0,legacy:0,create:0 parks=none opens=none voids=none`. `decisions` counts decision folders; `adopt`, `park`, `redispatch` and `reframe` count verdict files; `open` counts decisions with no `adopt` or `park` verdict; `ask_at_r3` counts `adopt` verdicts that say it and `uncited_adopt` those no marker row cites; `voided` counts voided decisions, whose verdict files still count; `cards` counts by lane (`legacy` = on the pre-panel list; a parked or ratified card stays `run`); `parks`, `opens` and `voids` list decision ids. A `park` verdict and an uncited `adopt` verdict are counted, not failed. The Stop hook records the tally with each check.

## History

Measured 2026-08-23: a byte-accurate one-agent brief posed a false binary and the second agent found two more options. Measured 2026-12-11: 9 of 14 run adoptions rested on one agent's check.
