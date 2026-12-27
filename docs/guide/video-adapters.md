# Choosing video adapters through Connect

Keep model files and sampler settings on the inference worker. A video tool should ask for a capability using the existing per-account media discovery response. For a normal shot, leave adapter selection empty. The gateway's normal engine order still applies.

Run `nurelcode connect loras` for a read-only list from the gateway that serves video for this project. Use `--provider NAME` to inspect another configured provider. The list groups adapters by engine and shows the advertised defaults, restrictions and revisions. Engines marked `outside @video order` require an explicit `engine` selection. Automatic routing stops if none of the enabled engines is available.

## Using workflow_video

If an engine offers the intent `retro-anime`, a request can use it with a staged first frame.

```json
{
  "prompt": "The paper kite rises above the rooftops as the camera holds still.",
  "input_reference": "art/kite.png",
  "lora_intent": "retro-anime",
  "seed": 207
}
```

For exact control, replace `lora_intent` with `"loras": [{"name":"ink","weight":0.65}]` using a name listed by that engine. An empty array disables legacy automatic still-camera selection. A named engine is an explicit choice. Automatic selection stays within the enabled order and uses the first compatible engine. An ambiguous intent within an engine needs a named choice.

The harness sends only the selected model, logical names and weights with the ordinary video inputs. Any required trigger comes from that engine. Projects preserve the chosen adapter revision, trigger and weight for resumed segments and targeted repairs. If the mapping changes, restore it or start another project. Review the execution result in the gallery. An unconfirmed request means the engine did not report its adapter list.

If a static shot starts from text without an adapter, continuation frames keep that choice. A changed adapter revision starts a distinct request for a standalone take. A project holds a segment when the gateway reports a different pinned engine, adapter or weight. Resuming keeps the hold without spending another render. Check the gateway settings and use `redo` for the affected range after correcting the mismatch.

## Gateway handoff

Publish an engine-scoped `loras` array inside each entry of `GET /v1/videos/capabilities` that supports adapters. This example describes one logical profile.

```json
{
  "model": "illustration-i2v",
  "role": "@video",
  "inputs": {"first_frame":true,"last_frame":false},
  "loras": [{
    "name": "ink",
    "intent": "retro-anime",
    "revision": "r3",
    "available": true,
    "requires_first_frame": true,
    "exclusive": true,
    "default_weight": 0.65,
    "min_weight": 0.01,
    "max_weight": 1
  }]
}
```

- Use short stable identifiers containing letters, digits, underscores, periods and hyphens. Use a short optional `trigger` only when the adapter requires it. Omit a public intent for a manual profile. Avoid copying model cards and file paths into assistant instructions.
- Use `explicit_only: true` for profiles requiring deliberate selection. Only advertise them to authorized callers and set `authorized: true` for those callers. They require a named request. Never infer permission from descriptive terms such as realism, a reference image or an assistant-generated argument. Enforce permission independently at submission, including resumed requests. The harness cannot authenticate user consent.
- Resolve names against the selected engine. Validate the base family, image conditioning, allowed combinations, sampler recipe, both expert checkpoints and the adapter file digests. A high-noise and low-noise pair is a single logical adapter. Refuse incomplete pairs. Load each file only on its corresponding expert. Keep accelerated preview recipes separate from full-step motion evaluations.
- Change the advertised revision when files, sampling or triggers change. Vary ETags by authorized catalog, permissions and engine order. Reject incompatible fallbacks. Preserve project identity through retries and worker queues. Ensure erasure covers uploaded references, render state, logs and cached outputs.
- Report `model` and `resolved.loras` on the completed job, including actual names and weights. Return an empty array if none applied. An adapter request alone cannot prove that the engine applied the weights.

## Acceptance before rollout

Run identical references, camera instructions, seed, resolution, duration and sampler settings with and without a candidate. Inspect planted-foot movement relative to the ground, contact, limb continuity, clothing, identity and camera drift. For animation, also check outline stability and prop shape. Evaluate multiple seeds and longer shots before promoting a default. Keep an unchanged baseline when an adapter changes unrelated parts of the scene.

The separate local Wan evaluation covers two animation styles, an orbit, two effects, a fast preview and two manual motion profiles. File compatibility and successful loading establish technical compatibility only. Verify distribution rights and project-specific results before publishing an offering. This harness change installs no weights and enables no new gateway route.

## Primary image-to-video engines

If a worker requires an initial image, declare `inputs.first_frame_required: true` and `tasks: ["i2v"]`. A role may put it first. The harness keeps text-only shots and projects on a compatible text-to-video engine. For fixed canvases, publish `size.fixed` and `size.default`. Set equal minimum and maximum durations for a fixed-length take. Only split a longer project into such takes when the whole project duration fits. Keep separately approved motion guides on their editor path.

The evaluated Wan worker uses a five-second silent 832×480 recipe. Pass a starting image and omit unsupported controls. Use a compatible fallback for text-only requests, sound generation, other durations, final-frame pinning, masks or references. The local proof ran an 81-frame job, downloaded its MP4 and verified removal of its project records at the gateway and worker. Shared availability still depends on the caller's current Connect document.

A non-destructive deployment probe can inspect `X-Nurel-Project-History: nurel.project-history/v1` on authenticated Connect discovery, including a 304. A 404 with `project_unknown` on a valid but unregistered scope indicates that the server has no matching project for the account. A plain `not_found` can indicate an older gateway. Neither status authorizes local erasure. Only the full receipt contract permits it.
