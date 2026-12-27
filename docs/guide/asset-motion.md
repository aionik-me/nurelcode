# Reusing animation across game assets

Keep one approved model per identity. Search for the specific appearance and actions, such as a courier walking and waving, or a door opening. Set the closest expected viewing distance in the asset plan. This lets the importer match texture resolution and detail to the shot. Review the asset in its intended environment.

## Import

1. Run `nurelcode assets sync /path/to/models` for a trusted local folder of GLBs. Re-sync older folders to measure keys and index separate clips. Put a PNG or JPEG preview beside the model with the same stem.
2. Use `workflow_asset_find` with the planned asset ID and a query. A model with its own working clips can be imported as usual. For a separate animation-only GLB the search can suggest a motion argument based on node names. This is a candidate until Blender checks the hierarchy, rest transforms and exported motion.
3. Pass the candidate and the suggested motion to `workflow_asset_use`. Use exact clip names. For example, using the actual key returned by search in place of the illustrative key below, a door can use this request.

```json
{
  "asset": "door",
  "candidate": "A",
  "motion": {
    "source": "folder/props-12345678/hinges.glb",
    "clips": ["open", "close"]
  }
}
```

The motion source must be a separate synced local catalogue entry. Select up to 16 distinct transform clips per import. Keep multiple actions for one actor together. Existing clips on the model are preserved. Search indexes the first 32 clip names and up to 128 targets per clip. A direct catalogue key can select other named clips. A difference in joint names, parent chain or rest transforms needs explicit retargeting before import.

## Travel and continuity

For straight locomotion where game code drives world position, specify `travel_node` and a subset of clips in `in_place`. Use a single linear translation in a Y-up frame with unit ancestor scale. The importer removes net horizontal travel while preserving the remaining sway and vertical motion. The receipt records the source digest, clip selection, original travel vector, duration and scaled metres per second. Use that speed at normal playback. Leave both options out when the animation owns world movement. Avoid applying the same displacement twice.

```json
{
  "source": "folder/couriers-12345678/actions.glb",
  "clips": ["walk", "idle", "wave"],
  "travel_node": "Pelvis",
  "in_place": ["walk"]
}
```

## Evidence

Check the exported GLB in the game engine. Use its actual clip names and explicitly loop only cyclic actions. Compare the same candidate at the start, midpoint and end of a cycle. Inspect feet, joint limits, hand contact, pivots and transitions. For a hinged part, measure its angle relative to the closed pose. For an actor, measure joint travel and inspect deformation under the game camera. Capture another comparison after integration if the rig, materials, lighting or camera changes.

The reader checks for changing transform samples. Clip names alone cannot establish natural movement. A measured joint can have negligible influence on visible vertices. Sparse and compressed source tracks can require expansion in Blender. The reader bounds work to one million samples per model. Missing evidence calls for an engine test.
