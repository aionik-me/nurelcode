# Checking team decisions with TLA+

The nine specifications model specific handoffs in NurelCode. Each has a failing version and a corrected version. The companion Node tests exercise the implementation independently, including actual Git checkouts and the production record lock.

| Model | Failing trace | Corrected behavior | Distinct states |
|---|---|---|---:|
| [Scheduling](Scheduling.tla) | Plan general work with an offline preferred route, then admit it | Filter offline routes even without a specialty. Check the selected route again before starting. Two concurrent requests cannot own the same coder. | 242 |
| [Approvals](Approvals.tla) | Two callers inspect before either publishes. Both publish. A second variant edits a script after a grant. | Check the call under the production lock and recheck inspected inputs before starting a granted command. | 98 |
| [Recovery](Recovery.tla) | Cancel a history-blocked task and create a fresh session that loses its requirements | Retain the routing record. A changed roster or insufficient capability holds the successor. A crashed handoff can find a previously admitted child by token. | 52 |
| [Integration](Integration.tla) | Apply a candidate, switch branches or edit its files, then advance the original branch | Observe the applied tree before advancing, compare the old commit in Git and verify the result. An inconsistent checkout requires reconciliation. | 17 |
| [Merge queue](MergeQueue.tla) | A late worker reopens a claim, a delayed enqueue overwrites a receipt, or ownership changes during the drain | Recheck the task and queue at publication, then verify the exact claim before Git. A superseded worker stands down. | 20 |
| [Git operations](CheckoutOperation.tla) | Start a merge after conflicts are staged, or advance the ref after another operation starts | Wait for the Git operation before changing files. After files change, hold the ref for reconciliation. | 18 |
| [Catch-up](CatchUp.tla) | Crash with a private reservation, then reach the deadline or restore the original target | Preserve open journals. Recheck an unowned reservation in the ordinary queue so approved work can land or expire. | 27 |
| [Goal continuity](GoalContinuity.tla) | Report completion on passing criteria alone, propose replacement on a wake, remove the last unmet requirement, or wake after the plan settles | Keep unfinished commitments visible, preserve the goal through automatic turns and recheck the observed plan before waking. | 953 |
| [Swarm](Swarm.tla) | Select an approach, stop Swarm, then admit the stale selection | Recheck the goal, owner, pause and previous attempts before admission | 832 |

## Reproduce

From this directory, use Node 22+, Java and a local [TLA+ tools jar](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0). The check used Java 21 and TLC from tools 1.8.0. Set JAVA to the path of the Java executable if needed. There is no application dependency on Java.

```sh
node check.mjs /path/to/tla2tools.jar
cd ../../packages/workflow
node test/run.js test/team-load-placement.test.js test/production-guard.test.js test/production-merge.test.js test/team-broker.test.js test/team-integrate.test.js test/team-merge-safety.test.js test/team-integration-queue.test.js test/team-merge-catchup.test.js test/goal-keeper.test.js test/goal-focus.test.js test/goal-recheck.test.js test/team-swarm.test.js
```

The runner creates its configs and state files in a temporary directory. It requires an invariant counterexample with a trace for each negative control, then checks safety, deadlocks and eventual completion for the corrected model. A tool or syntax error fails the run.

## Limits

Each check covers a finite abstraction. Progress assumes weak fairness and a bounded number of changes. Waiting for a person to decide can take arbitrarily long. A refusal or an explicit hold counts as a settled result. The scheduling model uses two coders, a single outage and one permission boundary. It does not measure throughput or guarantee provider uptime.

The approval model covers a single retained call with two callers. It does not guarantee exactly-once execution on an external service, protect against a script edited after the last inspection or simulate record pruning. The recovery model assumes a durable token and a single restart. It abstracts the admission lock, charges, filesystem durability and the runtime transcript. The integration model treats final observation and ref update as one step. An external editor or Git client can still intervene between them. The final verification can report uncertainty after a ref has moved. Automatic recovery leaves an unknown result alone.

The merge queue model covers one task and two callers. It treats claim replacement as a handoff to a new owner. Its three negative controls check a delayed failure, a delayed enqueue and a replaced claim separately. The Git operation model adds one external Git operation and an optional restart. Its two observation points test staged operations with no unmerged paths. Git does not provide a single lock across those observations, external writers and the ref update.

The catch-up model covers a crash before or after claiming the task, including a published journal. It assumes the target and deadline stabilize before the next attempt. A journal transfers responsibility to its private recovery path. Without a journal, the model assumes a candidate that still needs work if the target moved. The implementation also checks whether the exact approved commit already landed. The companion tests check real Git state, durable receipts, malformed records and the number of queue scans. These bounds do not cover all possible crashes or filesystem failures.

See also the [workspace selection model](../workspace/README.md) for launch and Git ownership decisions.

Goal continuity models one current goal, one plan, one task, the last main requirement, up to two quiet replies and a possible change during observation. A hold preserves the same goal. The unsafe versions produce four traces. The plan omitted from validation is a negative control for a partial fix. Tests exercise the real ledger, task store and coordinator tool handlers, including an explicit user change. This model cannot judge whether the criteria cover every user intention or whether a model's prose is accurate. It does not promise an atomic transaction between the last local check and delivery to the runtime.

The Swarm model has two observers competing for one spare slot. They choose from two approaches while the user can stop and restart Swarm, pause work, or lose the implementation owner. Delivery frees a slot and preserves the record of the attempt. Progress assumes fair scheduling and eventual delivery. The model checks admission and draining under those assumptions. It cannot predict whether a model will solve the task.
