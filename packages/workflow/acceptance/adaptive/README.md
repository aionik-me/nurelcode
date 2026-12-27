# Adaptive inference replay

This is an offline development check for NurelConnect adaptive v1. The installed app has no hook into this directory. The evaluator reads a frozen recording and reports advice. It has no inference client, renderer, tool runner, scheduler, commit path or authority to finish a goal.

## Reproduce the handoff

Use Node 22 or newer from `packages/workflow`. Run `npm run adaptive:replay -- check /path/to/NurelConnect-adaptive-v1` on the extracted kit. This reads only pinned examples. It compares the exact byte stream of 18 decisions, both final physics decisions and the paired panel aggregates. The Python reference owns the seeded bootstrap. A shortened workflow demonstrates a stop before the proposed second inference. A different kit revision requires a new review.

The input schema includes the output definition. The four data schemas in `schemas/` are unmodified from the reviewed ZIP with SHA-256 `389f11ed4f4a2370e0420febaa677230ce94bab5ef2d9b6513cfeb62753fd4c2`. The motion and panel test fixtures come from the same package. The code fixture trims unused profiles and sets the documented zero time bounds. Run `npm test -- test/adaptive-replay.test.js test/team-task-tests.test.js` for local regression coverage.

## Replay a reviewed recording

Keep recordings private. Only use host-owned, approved development exports. Independently check the scope, direct profile qualifications, public checker diagnostics, clock, receipts, timeline and evidence against the source logs before pinning a file. SHA-256 detects changes after review. A digest alone cannot authenticate the producer. Never let an actor supply the approval or use this tool as a release gate.

```sh
node acceptance/adaptive/run.js shadow "$REVIEWED_SHA256" < recording.json
node acceptance/adaptive/run.js task "$REVIEWED_SHA256" < task-recording.json
node acceptance/adaptive/run.js panel plan.json "$FROZEN_PLAN_DIGEST" < rows.jsonl
```

* **shadow** takes one JSON object with a `packet` and a `recorded` array. The packet follows the supplied contract, including normalized receipts and matching event tickets. The array is the independently logged sequence of `observe`, `verify`, `infer:PROFILE_ID`, `verified` or `stop`. Omit the terminal step to represent stopping. Use the snapshot available at the decision boundary. Keep a new job for each changed scope, cut, seek or lifetime. All steps use the supplied snapshot clock. The entire input must be structurally valid. The planner stops before consuming an event on the first different action or profile. A matching nonterminal action with no result holds. A later outcome cannot supply credit for a proposed step.
* **task** takes the same envelope with a zero-time code packet, empty events, `start=verify` and only the `task_test` check. Include the independently saved `task`, committed `head`, optional frozen tier `plan` and completed `record` from an ordinary task test. Set origin to adaptive `digest({commit, tree})` and checks_digest to NurelCode `recordDigest(taskTestIdentity(task, head, plan))`. A failed command needs an explicit trusted public `failure` classification. Uncertain, critical, unclassified and challenged runs cannot trigger repair here. The adapter reuses the recorded result. Never export these private inputs in the response packet.
* **panel** takes a plan and one row per planned case in the supplied formats. Freeze the canonical plan digest before collection. Count failed and missing attempts. Keep estimated costs and actual physical attempts in the host accounting log. Public failures alone determine routing. Private scores and completion claims affect assessment only. Results are diagnostic. Incomplete accounting precludes an efficiency claim.

For shadow and task the hash covers the exact input bytes including a trailing newline, if present. The limit is 1 MiB per record. Panel data is limited to 2,000 rows and 16 MiB total. Use safe integers. Decimal spellings that collapse to an integer or would require incompatible exponent notation are refused. The reference's synthetic code timestamps are accepted only for the conformance comparison. The CLI accepts off or shadow mode. A hold exits with code 2. Output excludes tickets, proofs, account data, paths, media, check output and raw model identifiers. Counts on a divergence cover only accepted receipts before it.

## Before any live experiment

Qualify each exact direct identity, effort, lane, dialect and media format independently. Require a single top-level `reasoning_effort`, no fallback, unique initial headers, validated final stream metadata and complete usage. Abort interrupted streams and uncertain effects. Require producer-bound renderer evidence, one-time atomic ticket claims, original and staged hash checks under the commit lock, and a cumulative physical budget across failures and restarts. These belong to a separately authorized integration.

## C1 interoperability

Use `npm run adaptive:replay -- check-c1 /path/to/Adaptive-shadow-C1` to independently recompute the decisions, intermediate tickets, physics results, four scripted ledger results and historical aggregates. This also checks 38 encoding vectors and 50 decoded metadata controls. Only the reviewed data files are read. The pinned manifest belongs to ZIP SHA-256 `36dad74c97ef14c170dc713ee564e2a3b1994544bc095c830dbd2d68c4c6b9ab`. No profile is qualified by these checks.

The bundled C1 export schema is the export definition from that kit. It refers to the existing enabled packet definition. The evaluator separately enforces the initial empty history, shadow mode, interop-c1 policy version, code clock restrictions and Connect schema. Start a fresh job when switching profiles. Keep the original UTF-8 bytes. C1 accepts exact round-tripping binary64 decimals for optional tuning parameters. Integer fields still require integer tokens. Legacy commands retain their previous numeric rules.

```sh
node acceptance/adaptive/run.js shadow-c1 "$REVIEWED_SHA256" < export.json
node acceptance/adaptive/run.js task-c1 "$REVIEWED_SHA256" < private-record.json
```

Use one approved envelope per invocation, within 1 MiB. The file digest pins all bytes. The inner seal covers the canonical envelope except its sha256 field. Both commands are offline and print a redacted diagnostic with activation disabled. Physical attempts cover the whole historical case. Matched counts stop at the first action or profile difference. A cancelled call with unknown usage needs a reservation and contributes no completed tokens. A stale observation or failed evidence validation earns no matched credit. Remaining funds must cover a full new reservation after all earlier physical charges.

The first command checks an existing C1 ledger for internal consistency. The second additionally joins its initial task_test verification to a private host source. Supply an object with log and source. The log is the existing C1 export. The source contains the independently saved task, head, optional plan, task-test record and trusted failure classification if applicable. See taskBinding in task.js for the domain-separated Git, task and command commitments. The verification evidence must equal the original recordDigest, including original field order. Preserve all private records locally. Neither command collects data or reconstructs missing action choices, tickets, clocks, receipt metadata or costs.

The C1 tests include the four synthetic exports, expected outcomes, numeric vectors and one decoded stream from the reviewed kit. The retry-budget control adapts the scripted motion fixture to include two metered failed attempts before the completed call. None is eligible for training or an independent pilot.
