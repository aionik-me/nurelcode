# Clear a project

Use `/clear-project` in the terminal UI for the options. Quit the project and stop its services before applying. The shared runtime database needs exclusive access, so close any other NurelCode clients and hosts on this account first. Run in the exact project directory.

| Command | Effect |
| --- | --- |
| `nurelcode project clear` | Preview without deleting anything |
| `nurelcode project clear --check` | Check the signed-in account’s access to project deletion with read-only requests |
| `nurelcode project clear --apply` | Require Connect verification and clear local project data |
| `nurelcode project clear --everything --apply` | Also erase all files in the project folder, including source, untracked files and local Git history |

Run `--check` by itself from the project root, even while the project is open. It reads the existing project identity and sends only GET requests to enabled Connect gateways. It never creates an identity or requests deletion. A successful check confirms that the gateway accepts the request. Workers may still have outstanding data. Only an actual clear can return a verified deletion receipt.

For HTTP 404, `project_unknown` means the gateway could not match this project to the signed-in account. Check the account and original project identity. A `not_found` response can indicate an older gateway. Confirm the running service supports both GET and DELETE at `/nurel/v1/projects/{uuid}/history`. Verify deployment on every replica. HTTP 401 or 403 calls for checking credentials and permissions. An older project with no identity needs a launch under the updated harness to tag future requests. Older untagged requests remain outside this operation.

Copy the entire confirmation line, omitting the prompt. An ordinary `CLEAR` accepts surrounding spaces and tabs, while spaces inside the path must match. `ERASE EVERYTHING` requires the exact phrase. A blank line cancels.

If Connect reports that an inference worker received requests without a project tag, preserve the project identity and contact the gateway operator. Retrying cannot verify the untagged dispatch. A gateway can report this on preflight or while deletion is pending with `verification_blocker` set to `legacy_inference`. The client stops polling and preserves local data.

If Connect queues the deletion, the command checks progress and retries cleanup for up to 30 seconds. Once work drains, another DELETE lets the worker finish. Each retry uses the same project key and requires a fresh authorized status check. The final receipt must agree with an independent read. If cleanup stays pending, local data and identity stay in place. Run `nurelcode project clear --check` to check status, then repeat `--apply` with the same account. Give the inference team the project ID shown on timeout if worker confirmation stays pending.

The normal clear removes the entire `.nurel` folder, **including private worktrees and unfinished changes**, project sessions and their child history, local prompts, unsaved editor drafts, host records, tagged runtime logs, the project’s Connect capability cache, project preferences, testing and lesson trust, permissions and integration previews. It keeps source and Git history outside `.nurel`. Confirm by typing the phrase containing the absolute path. A failed operation may have completed some steps. Check its output before retrying.

The command refuses to clear an active legacy shared database or a session tree that crosses project boundaries. Unmount filesystems below the target first. For `--everything`, remove linked worktrees outside the project through Git before clearing the owning repository. A standard clear leaves the Git repository intact, including branches, commits and possibly stale worktree registrations. Review these separately.

Add `--local-only` to explicitly leave remote history in place. An opaque local identifier remains for the gateway. An unavailable gateway, old installation without an identifier or incomplete erasure receipt blocks the normal clear. Remote Git repositories, copies on other machines, backups, shared machine logs, legacy database copies, previously untagged records and third-party services require separate attention. This is logical deletion, with no guarantee of physical media sanitization.

## Recovery and limits

The preview lists configured Connect gateways. Re-enable disabled gateways before clearing. Restore any removed gateway registrations separately. The client checks all configured gateways before starting deletion. If one gateway finishes while another fails, the completed deletion cannot be rolled back. Keep the project identity and retry with the original account. Pending responses, missing workers or unverifiable counts prevent a successful remote clear. A retry can complete after a worker drains.

The server needs a compatible implementation on every replica. A shared model cache that cannot isolate the project, or a remote renderer that cannot account for retained files, must leave the operation unverified. Avoid resetting shared caches or using account-wide deletion. Keep any receipt and write fence free of conversation text. Check external hosting, exports, detached worktrees, downloaded files and backup retention separately.

## Connect implementation handoff

**Required contract for verified deletion.** Require the authenticated owner's permission on every request. Scope records by tenant, account and the random UUID in `X-Nurel-Project`. A UUID alone grants no access. The harness sends the header for project runtime requests to Connect. Preserve it through routing, fallbacks, retries, worker jobs, derived artifacts and cache entries. Do not log raw prompts to establish ownership. If using a pool, each backend needs to acknowledge the same deletion.

1. `GET /nurel/v1/projects/{uuid}/history` must return `schema` equal to `nurel.project-history/v1`, `project` equal to the requested UUID, and `can_delete: true` only for authorized scoped deletion. Respond with Cache-Control no-store. Reject unknown ownership.
2. `DELETE` at that path uses the UUID as Idempotency-Key. Fence new writes first, then cancel queued and running work, revoke leases, discard late completions and expire derived download links. Remove project prompts, completions, reasoning, trace payloads, stored images, video, audio, geometry, masks, thumbnails, job inputs and results, embeddings, KV/prefix caches and request replay records. Keep other projects' references to shared content intact.
3. For asynchronous erasure, report pending until all replicas and workers acknowledge. Keep status available after retries. The harness requires both the DELETE response and an independent GET to agree on a nonempty receipt identifier, project and schema, with HTTP 200, `Cache-Control: no-store`, `status: "deleted"`, `remaining: 0`, `complete: true`, `verified: true` and a `stores` object containing zero counts for `exchanges`, `caches`, `logs` and every additional store reported. An already erased project should return its existing receipt on retries. Retain only the minimum deletion evidence. Disclose backup expiration and legal holds. Never claim complete deletion with outstanding copies.
4. Support a separately authorized reconciliation for requests predating this header using exact owned request, lease and job identifiers. Do not infer project ownership from model, machine, account alone or time range. Verify two accounts, two projects, interrupted jobs, retries, stale workers, and loss of a replica.

### Gateway operators

Deploy gateway changes through the gateway's release process. NurelCode only checks the contract above. Before enabling verified inference, confirm that the worker can associate requests with their project and return deletion receipts after a restart. A `legacy_inference` blocker still requires separate evidence for older dispatches.

### Run the client contract

From `packages/workflow`, run `node --test test/connect-erasure.test.js`. It exercises the shipped client against a temporary loopback server. It makes no live deletion requests. The fixed UUID and payloads at the top of the test double as examples for the router team.

| Situation | Connect response | What the client does |
| --- | --- | --- |
| Unknown owner, missing project or unsupported gateway | 403 or 404, no private details | Stops before DELETE |
| Authorized preflight | 200 with the `plan` fields | Sends DELETE for this project |
| Unverifiable legacy inference | `verification_blocker` set to `legacy_inference` on an active or pending response | Stops before further deletion requests and reports the need for operator review |
| One or more workers still hold data | 202 with `pending` on DELETE | Rechecks authorization with GET and retries the same DELETE for up to 30 seconds. Keeps local data and project identity if verification is incomplete |
| Confirmation lost after deletion | Retry GET returns `deleted` and `can_delete: true` for the authorized owner | Replays DELETE and verifies the same receipt with GET |
| All copies removed | 200 with `deleted` on DELETE and a fresh GET | Allows local cleanup after all configured gateways confirm |

The current client sends the same UUID in the path, `X-Nurel-Project` and `Idempotency-Key` on each call. After a queued deletion the client rechecks status before each idempotent DELETE. An explicit verification blocker stops retries, even if the response also claims completion. A successful DELETE requires a separate GET for verification. Only DELETE mutates state. Never replay a cached preflight for the final GET. Scope idempotency to the authenticated owner, project and operation. An erased scope stays closed to inference writes.

Before rollout, test with disposable projects on an isolated Connect instance. Seed one project with running and queued jobs, a second with a shared asset, and another account with the same UUID. Verify the other projects stay usable. Interrupt a worker during deletion, attempt a late write, then restart it and retry. Check the underlying storage, queues and caches as well as the receipt. Record only the version, checks and outcomes in the PR.
