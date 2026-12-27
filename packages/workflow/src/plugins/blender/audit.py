# NurelCode's look at the scene a workflow_blender script leaves behind (src/plugins/blender/run.js
# runs it right after the script, in the same Blender process, as a second -P):
#   blender -b --factory-startup --python-exit-code 1 -P SCRIPT -P audit.py -- ARGS
# It finds the materials on meshes whose look comes from nodes Blender computes at render time
# (noise, voronoi, wave and the other procedural textures, shader bevel, ambient occlusion). glTF
# keeps only image textures, so three.js shows those materials as flat color unless they are baked
# to images first. With NURELCODE_BLENDER_PHYSICS set (workflow_blender physics: true) it also audits
# the scene's physics, without a render: each mesh's size, its lowest point against the ground, and
# whether it floats with nothing under it or sinks below the ground, plus the pairs of meshes whose
# surfaces cross (BVH overlap). It writes the JSON report NURELCODE_BLENDER_AUDIT names, and it never
# fails the script's run: when it cannot read the scene, it writes nothing, and a physics audit that
# fails reports its error in the report.
import json
import os

import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

RENDER_TIME = {"TEX_NOISE", "TEX_VORONOI", "TEX_WAVE", "TEX_MUSGRAVE", "TEX_MAGIC", "TEX_BRICK", "TEX_CHECKER", "TEX_GRADIENT", "TEX_WHITE_NOISE", "TEX_GABOR",
               "TEX_POINTDENSITY", "BEVEL", "AMBIENT_OCCLUSION"}
# The physics audit's bounds: meshes read, bounding-box-overlapping pairs tested, entries reported,
# and how far (meters) a lowest point may sit off its support and still touch it.
MAX_OBJECTS = 200
MAX_PAIRS = 2000
MAX_LISTED = 40
TOLERANCE = 0.01
# A mesh read as the ground: named so and flat (its height under 2% of its width).
GROUND_NAMES = ("ground", "floor", "terrain", "plane")


def main():
    materials = {slot.material for item in bpy.data.objects if item.type == "MESH" for slot in item.material_slots if slot.material and slot.material.node_tree}
    found = [{"name": material.name, "procedural": sorted(set(feeding(material.node_tree, "OUTPUT_MATERIAL", set())))} for material in sorted(materials, key=lambda item: item.name)]
    report = {"materials": [item for item in found if item["procedural"]][:40]}
    if os.environ.get("NURELCODE_BLENDER_PHYSICS"):
        try:
            report["physics"] = physics()
        except Exception as error:  # The rest of the audit still reports.
            report["physics"] = {"error": f"The physics audit could not read the scene: {error}"[:300]}
    with open(os.environ["NURELCODE_BLENDER_AUDIT"], "w", encoding="utf-8") as handle:
        json.dump(report, handle)


def feeding(tree, output, seen):
    # The render-time nodes that reach the tree's active output, through node groups (each group's
    # tree read once); muted links feed nothing.
    if tree.name in seen:
        return []
    seen.add(tree.name)
    sources = {}
    for link in tree.links:
        if not link.is_muted:
            sources.setdefault(link.to_node.name, []).append(link.from_node)
    outputs = [node for node in tree.nodes if node.type == output]
    stack = [node for node in outputs if getattr(node, "is_active_output", True)] or outputs
    found, visited = [], set()
    while stack:
        node = stack.pop()
        if node.name in visited:
            continue
        visited.add(node.name)
        if node.type in RENDER_TIME:
            found.append(node.bl_label)
        if node.type == "GROUP" and node.node_tree:
            found.extend(feeding(node.node_tree, "GROUP_OUTPUT", seen))
        stack.extend(sources.get(node.name, []))
    return found


def physics():
    # Every mesh object the scene renders, with its modifiers applied, in world space (meters, Z up).
    # A metric or imperial scene's unit scale says how many meters one Blender unit is; every size,
    # height, gap and the tolerance are in meters, whatever the scene's scale.
    units = bpy.context.scene.unit_settings
    meters = units.scale_length if units.system != "NONE" and units.scale_length > 0 else 1.0
    depsgraph = bpy.context.evaluated_depsgraph_get()
    items = [item for item in bpy.context.scene.objects if item.type == "MESH" and not item.hide_render]
    read = []
    for item in items[:MAX_OBJECTS]:
        evaluated = item.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        try:
            points = [(item.matrix_world @ vertex.co) * meters for vertex in mesh.vertices]
            polygons = [tuple(polygon.vertices) for polygon in mesh.polygons]
        finally:
            evaluated.to_mesh_clear()
        if not points or not polygons:
            continue
        low = Vector((min(point.x for point in points), min(point.y for point in points), min(point.z for point in points)))
        high = Vector((max(point.x for point in points), max(point.y for point in points), max(point.z for point in points)))
        lowest = min(points, key=lambda point: point.z)
        read.append({"item": item, "low": low, "high": high, "lowest": lowest.copy(), "tree": BVHTree.FromPolygons(points, polygons)})
    size = lambda entry: entry["high"] - entry["low"]
    grounds = [entry for entry in read if entry["item"].name.lower().startswith(GROUND_NAMES) and size(entry).z <= 0.02 * max(size(entry).x, size(entry).y)]
    ground = max(grounds, key=lambda entry: size(entry).x * size(entry).y, default=None)
    level = ground["high"].z if ground else 0.0
    others = [entry for entry in read if entry is not ground]
    objects = [placement(entry, others, level) for entry in others]
    # Pairs whose boxes meet, up to MAX_PAIRS BVH tests; the ground is left out, since what stands on
    # it touches it.
    pairs = [(a, b) for index, a in enumerate(others) for b in others[index + 1:] if all(a["low"][axis] <= b["high"][axis] and b["low"][axis] <= a["high"][axis] for axis in range(3))]
    overlaps = []
    for a, b in pairs[:MAX_PAIRS]:
        crossing = a["tree"].overlap(b["tree"])
        if crossing:
            overlaps.append({"a": a["item"].name, "b": b["item"].name, "faces": len(crossing), "related": related(a["item"], b["item"])})
    overlaps.sort(key=lambda pair: (pair["related"], -pair["faces"]))
    flagged = lambda entry: bool(entry.get("unsupported") or entry.get("belowGround"))
    objects.sort(key=lambda entry: (not flagged(entry), entry["name"]))
    return {"ground": {"z": round(level, 4), "from": ground["item"].name if ground else "z = 0 (no flat mesh named ground, floor, terrain or plane)"},
            "checked": {"objects": len(read), "skippedObjects": max(0, len(items) - MAX_OBJECTS), "pairs": min(len(pairs), MAX_PAIRS), "skippedPairs": max(0, len(pairs) - MAX_PAIRS)},
            "objects": objects[:MAX_LISTED], "overlaps": overlaps[:MAX_LISTED], "tolerance": TOLERANCE,
            "units": {"system": units.system, "scaleLength": round(units.scale_length, 6), "metersPerUnit": round(meters, 6)},
            "note": "Meters (Blender units times metersPerUnit), Z up. faces counts crossing triangle pairs; surfaces that only touch can count too. related: one is the other's parent, so the parts may cross on purpose."}


def placement(entry, others, level):
    # One mesh's size and where it stands: its lowest point against the ground, and when it is above
    # the ground, whether anything lies right under that point or its box's bottom center.
    item = entry["item"]
    low, high = entry["low"], entry["high"]
    shown = {"name": item.name, "size": [round(value, 4) for value in high - low], "minZ": round(low.z, 4), "aboveGround": round(low.z - level, 4)}
    if any(abs(value - 1) > 1e-4 for value in item.scale):
        shown["scale"] = [round(value, 4) for value in item.scale]
    if low.z < level - TOLERANCE:
        shown["belowGround"] = round(level - low.z, 4)
    if low.z - level <= TOLERANCE:
        return shown
    down = Vector((0, 0, -1))
    starts = [entry["lowest"], Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, low.z))]
    gaps = []
    for start in starts:
        origin = start + Vector((0, 0, TOLERANCE))
        hits = [other["tree"].ray_cast(origin, down, low.z - level + TOLERANCE) for other in others if other is not entry]
        gaps.extend(hit[3] - TOLERANCE for hit in hits if hit[0] is not None)
    gap = min(gaps, default=low.z - level)
    if gap > TOLERANCE:
        shown["unsupported"] = True
        shown["gap"] = round(gap, 4)
    return shown


def related(a, b):
    # Whether one object is the other's parent, at any depth: parts of one model may cross on purpose.
    return a.name in ancestors(b) or b.name in ancestors(a)


def ancestors(item):
    names = set()
    while item.parent:
        item = item.parent
        names.add(item.name)
    return names


try:
    main()
except Exception as error:  # The audit is advice: a scene it cannot read must not fail the script's run.
    print(f"NurelCode's material audit was skipped: {error}")
