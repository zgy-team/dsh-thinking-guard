# Thinking Guard

## The problem

When a command has been issued and its result has not come back yet, the model has no new facts to reason about. Instead of stopping, it tends to pick the cheapest, safest token at every position — "do", "good", "execute", "continue". Three such picks in a row reinforce each other: the more it writes, the smoother it writes, until the whole reasoning block is padding. In decoding terms this is **degenerate repetition**, a statistical preference of the training corpus, not a task requirement.

Two costs:

1. **Burned tokens** — hundreds of characters carrying zero information.
2. **Displaced judgment** — the decision that should have been made gets pushed behind the noise.

This plugin detects three shapes mid-stream, cuts them in place, and re-states the discipline on the next step.

## Three detectors

| Shape | Criterion | Action |
|---|---|---|
| **Fragment flood** | ≥5 consecutive sentences at the tail, each ≤6 chars and naming no concrete object ("do. ok. do. execute.") | Abort generation immediately; a single fragment repeated ≥10 times also triggers |
| **Literal cycle** | A period `p ∈ [minPeriod, maxPeriod]` repeats ≥ `minRepeats` times at the tail | Mute the rest of the block; keep the normal prefix |
| **Sentence loop** | The last three sentences pairwise bigram-Jaccard ≥ `sentenceSimilarity`, length delta ≤ max(8, 30%) | Same |
| **Objectless filler** | ≥3 consecutive sentences ≤28 chars, containing filler verbs and **no concrete object** (number, identifier of ≥2 letters, path separator, quoted content) | Reminder only by default; truncate when `muteOnFiller: true` |

The rule is the operator's own: **reasoning must name a concrete object — which file, which number, which step's result; if it cannot, it should not be written.**

## Grace period: check whether it is actually working

Fragment runs are often followed by the real action:

```
do. say it. do. search. do. ok. do. web_search "x" + npm view.
```

Cutting on the first fragment run takes the `web_search` with it, leaving the step with no tool call and the turn dead. So a hit does **not** act immediately: it enters a `graceChars` window (default 160). Any sentence that is long enough or names a concrete object cancels the verdict and releases everything; only a window with no substance at all confirms it.

## Hard abort: off by default

The stream can be **returned early** on a hit: leaving the `for await` calls the provider generator's `return()`, whose `finally` in `adapter.ts` runs `consumer.abort()` and tears down the HTTP request, so later tokens are never produced or billed.

The cost is that the step ends with no tool call, the agent loop treats it as an empty response, and the turn stops. Measured once and the session stalled, so `abortOnHit` defaults to **false**.

## Filter, don't chop the whole block

Real degeneration usually splices filler **between** real judgments, not as a solid wall of junk. Chopping the block drops the useful findings with it, so the density hit filters **sentence by sentence**: filler sentences go to `dropped`, sentences carrying an object pass through untouched. Only a block with zero real sentences is cut whole.

Measured on 884 real reasoning segments: 497 touched, 24.7% of characters removed, everything kept was concrete (`PID 2388330`, `wait 60s`).

One physical limit: the stream is one-way — filler already yielded before the hit cannot be recalled, so guarantees only cover text after the hit.

## Why block-end must be rewritten

Swallowing `reasoning-delta` alone is not enough. `dsh-llm/src/assembler.ts:82-88` applies "First close wins": the `block` carried by `block-end` overwrites the accumulated text. So the guard flushes its held tail first, then — when the block is muted — overwrites `block-end` with `{...block, text: emitted}` so both the persisted message and the rendering match the truncated version.

## Two channels

1. **Downstream truncation**: an `llm/stream` waterfall wrapping the provider stream, keeping a per-block state machine (detection buffer / 40-char held tail / emitted count / mute flag).
2. **Upstream reminder**: an `agent/pre-step` hook consumes the turn's truncation record and appends a `{kind:'thinking-guard', form:'notice'}` message to `decision.messages` — which takes effect on the *same* step, unlike `agent.inject()`.

A `thinking-discipline` system-prompt section at `order=450` (before `PLAN_POLICY=500`) keeps four rules resident: no object, no sentence / say you are waiting / no self-paraphrase / self-check before writing.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `abortOnHit` | `true` | Abort generation on a hit (off = swallow and keep paying) |
| `fragmentWindowChars` | `800` | Fragment window |
| `fragmentMinSentences` | `10` | Minimum sentences to judge |
| `fragmentMinRun` | `5` | Consecutive objectless fragments that trigger |
| `fragmentTopCount` | `10` | Total repeats of one fragment that trigger |
| `guardReasoning` | `true` | Guard reasoning blocks |
| `guardText` | `false` | Guard assistant text blocks too |
| `trackChars` | `4000` | Detection window per block |
| `checkEveryChars` | `24` | Detection stride |
| `holdChars` | `40` | Held-back tail for reaction time |
| `minPeriod` / `maxPeriod` | `4` / `96` | Period search range |
| `minRepeats` | `3` | Minimum consecutive repeats |
| `sentenceWindowChars` | `1400` | Sentence window |
| `sentenceSimilarity` | `0.75` | Jaccard threshold |
| `fillerWindowChars` | `260` | Filler window |
| `fillerMinSentences` | `3` | Minimum filler run |
| `muteOnFiller` | `false` | Truncate filler |
| `remindNextStep` | `true` | Inject the next-step reminder |
| `maxRemindersPerTurn` | `2` | Reminder cap per turn, reset on user input |

## Boundaries

- Read-only on the stream; rewrites text only. Tool calls, usage and `finish` pass through untouched.
- Zero dependencies, zero network, zero disk writes.
- The detectors are heuristic: they prefer misses over false positives. Reasoning that names concrete objects is never classified as filler.
- Disabling the plugin restores the original behavior; already-persisted history is unaffected.


## English stopwords: do it / ok / go count as fragments

Degeneration is not language-specific. `do.` `do it.` `ok.` `go.` `next.` `proceed.` `let me check.` are the same thing as `做。` — a raised hand that never lands. The trap is that `OBJECT_RE` treats the two letters in `do` as a concrete object, so a plain "short and object-free" rule misses all of them.

The fix is an **all-words-in-the-whitelist** test: split the sentence into words and call it a fragment only when every word is in `EN_STOPWORDS` (do / it / ok / go / next / proceed / run / check / look … about a hundred pure function words). Because the rule is "all hit" rather than "contains a keyword", sentences with real objects such as `web_search "x"`, `npm view pkg`, `cat /tmp/x.log` stay untouched.

Sentence splitting also learns the English period: `\.(?=\s|$)`. Without it a whole English paragraph counts as one sentence and `fragmentMinSentences` is never reached.

## Telling the model what it did

Truncation only limits the damage. The notice injected at `agent/pre-step` names **degenerate repetition** outright, says the run consisted of `do / do it / ok` filler that produced no new fact, and then gives two hard instructions: name a concrete object and call the tool now, or write one line — "waiting on <what>, nothing new" — and stop.