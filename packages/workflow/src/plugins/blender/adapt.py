# workflow_asset_use's articulated path (src/asset-use.js; src/plugins/blender/run.js adaptModel runs
# it headless): a catalogue model with skins, animations or a hierarchy of moving parts, normalized
# without touching any of them:
#   blender -b --factory-startup --python-exit-code 1 -P adapt.py -- MODEL OUTPUT REPORT OPTIONS
# It imports MODEL (.glb or .gltf) and puts one empty, Root, above every top-level object: Root alone
# carries the units, scale and origin, so the model's largest side is size_m meters (0 keeps its size)
# with the center of its base at the origin, and exports OUTPUT as glTF 2.0 binary, Y up, with its
# skins and animations. Nodes, their pivots and transforms, armatures, skin weights and actions stay
# as they came. OPTIONS (JSON) is { size_m, movers: [{ name, node }], palette }: a mapped mover's node
# is renamed after the mover, and a palette restyles the materials (modules/nurel_assets.py). REPORT
# says what was done.
import json
import sys

import bpy
import numpy
import nurel_assets
from mathutils import Matrix, Vector


def main():
    args = sys.argv[sys.argv.index("--") + 1:]
    model, output, report = args[0], args[1], args[2]
    options = json.load(open(args[3], encoding="utf-8"))
    bpy.ops.wm.read_factory_settings(use_empty=True)
    travel = []
    if options.get("motion"):
        import nurel_motion
        bound = output + ".bound.glb"
        travel = nurel_motion.bind(model, options["motion"], bound)
        model = bound
    bpy.ops.import_scene.gltf(filepath=model)
    scene = bpy.context.scene
    # The importer's bone display shape (an icosphere mesh) is no part of the model.
    for shape in {bone.custom_shape for item in scene.objects if item.type == "ARMATURE" for bone in item.pose.bones if bone.custom_shape}:
        bpy.data.objects.remove(shape, do_unlink=True)
    meshes = [item for item in scene.objects if item.type == "MESH"]
    if not meshes:
        raise ValueError("the model has no meshes")
    before = {"objects": len(scene.objects), "skins": sum(1 for item in meshes if any(modifier.type == "ARMATURE" for modifier in item.modifiers)),
              "actions": len(bpy.data.actions), "size": size_of(meshes)}
    armatures = [item for item in scene.objects if item.type == "ARMATURE"]
    bone_names = {bone.name for item in armatures for bone in item.data.bones}
    renamed = {}
    effective_movers = {}
    for mover in options.get("movers", []):
        source = mover["node"]
        if mover.get("joint") and source in bone_names:
            # Keep mapped skin bones and their animation bindings untouched; record the exported joint name.
            effective_movers[mover["name"]] = source
            continue
        node = bpy.data.objects.get(source)
        if node is not None:
            renamed[mover["name"]] = node.name
            node.name = mover["name"]
            effective_movers[mover["name"]] = node.name
            continue
        if source in bone_names:
            effective_movers[mover["name"]] = source
            continue
        raise ValueError(f"the mover {mover['name']} names no node or bone: {source}")
    tops = [item for item in scene.objects if item.parent is None]
    low, high = bounds(meshes)
    largest = max(high - low)
    size = float(options.get("size_m") or 0)
    scale = size / largest if size > 0 and largest > 0 else 1.0
    offset = Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, low.z))
    root = bpy.data.objects.new("Root", None)
    scene.collection.objects.link(root)
    root.matrix_world = Matrix.Translation(-offset * scale) @ Matrix.Diagonal((scale, scale, scale, 1.0))
    # Each top-level object keeps its own transform under Root: Root's is all that moves the model.
    for item in tops:
        item.parent = root
        item.matrix_parent_inverse = Matrix.Identity(4)
    for track in travel:
        track["metres_per_second"] = round(float(numpy.linalg.norm(track["delta"])) * scale / track["seconds"], 6)
    textures = nurel_assets.fit_textures(options.get("maxTexture"), options.get("maxDecodedMB"))
    palette = nurel_assets.restyle(options["palette"]) if options.get("palette") else None
    bpy.context.view_layer.update()
    bpy.ops.export_scene.gltf(filepath=output, export_format="GLB", export_yup=True, export_apply=False, export_animations=True, export_skins=True)
    with open(report, "w", encoding="utf-8") as handle:
        # The holder by its own name: a model with a node named Root already makes this one Root.001.
        json.dump({"travel": travel, "root": root.name, "scale": round(scale, 6), "originMoved": [round(value, 4) for value in glTF(offset)], "before": before,
                   "after": {"size": size_of(meshes)}, "renamed": renamed, "effectiveMovers": effective_movers, "palette": palette, "textures": textures, "topLevel": [item.name for item in tops]}, handle)


# The world-space bounds of the meshes' vertices in their rest pose.
def bounds(meshes):
    points = []
    for item in meshes:
        count = len(item.data.vertices)
        corners = numpy.empty(count * 3, dtype=numpy.float64)
        item.data.vertices.foreach_get("co", corners)
        matrix = numpy.array(item.matrix_world)
        points.append(corners.reshape(count, 3) @ matrix[:3, :3].T + matrix[:3, 3])
    every = numpy.concatenate(points)
    return Vector(every.min(axis=0)), Vector(every.max(axis=0))


# The meshes' size in glTF axes (width, height, length), rounded.
def size_of(meshes):
    low, high = bounds(meshes)
    return [round(value, 4) for value in (high.x - low.x, high.z - low.z, high.y - low.y)]


# A Blender vector in glTF axes (Y up), rounded.
def glTF(vector):
    return [round(vector.x, 4), round(vector.z, 4), round(-vector.y, 4)]


main()
