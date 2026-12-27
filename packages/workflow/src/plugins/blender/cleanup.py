# A model made elsewhere (workflow_mesh's image-to-3D result) made ready for a web scene before it is
# checked like any workflow_blender export (src/plugins/blender/run.js checkModel runs it headless):
#   blender -b --factory-startup --python-exit-code 1 -P cleanup.py -- MODEL OUTPUT REPORT SIZE MAX_TRIANGLES
# It imports MODEL (.glb), bakes every object's transform into its mesh and drops what is not a mesh
# (empties, cameras, lights), so three.js gets no stray node scales; merges vertices that sit on top of
# each other (doubled geometry, seams split apart), so the mesh is closed where it should be; puts the
# origin at the center of the model's base, so it stands on the ground where it is placed; scales it so
# its largest side is SIZE meters (0 keeps its size); decimates it to MAX_TRIANGLES when it has more (0
# never), leaving small parts whole; and writes OUTPUT as glTF 2.0 binary, Y up. Materials, textures
# and per-corner data go through the glTF importer and exporter unchanged. REPORT is a JSON summary of
# what changed. Measured on Blender 5.2.2 with the biplane export and a messy model.
# workflow_asset_use's static path (src/asset-use.js) adds OPTIONS, a JSON file of { movers: [{ name,
# node | piece, pivot, axis }], palette, pieces }: each mover (a named node with its mesh descendants,
# or a loose piece numbered as the report's pieces number them) stays a part of its own named after
# the mover, its origin at its declared pivot ("center", "base" or [x, y, z] in glTF meters, Y up);
# the other parts are joined into one per material (one culling group per asset); a palette maps each
# material to its nearest palette color (src/plugins/blender/modules/nurel_assets.py); pieces lists
# the model's loose pieces, so a coder can map a mover the names miss. Movers are never decimated.
import json
import sys

import nurel_assets

import bmesh
import bpy
import numpy
from mathutils import Matrix, Vector

# A part with fewer triangles than this keeps them all when the model is decimated.
SMALL_PART = 500


def main():
    args = sys.argv[sys.argv.index("--") + 1:]
    model, output, report, size, budget = args[0], args[1], args[2], float(args[3]), int(args[4])
    options = json.load(open(args[5], encoding="utf-8")) if len(args) > 5 else {}
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=model)
    meshes = [item for item in bpy.context.scene.objects if item.type == "MESH"]
    if not meshes:
        raise ValueError("the model has no meshes")
    before = measure(meshes)
    # A mover node takes its mesh descendants with it, read before the hierarchy goes.
    groups = {mover["name"]: [item for item in meshes if item.name == mover["node"] or is_below(item, mover["node"])] for mover in options.get("movers", []) if "node" in mover}
    # Every world transform is read before any is cleared: a child's depends on its parent's.
    worlds = [(item, item.matrix_world.copy()) for item in meshes]
    for item, world in worlds:
        if item.data.users > 1:
            item.data = item.data.copy()
        # Shape keys move with the mesh, or they would morph it back toward the old frame.
        item.data.transform(world, shape_keys=True)
    for item, _ in worlds:
        item.parent = None
        item.matrix_world = Matrix.Identity(4)
    for item in [item for item in bpy.context.scene.objects if item.type != "MESH"]:
        bpy.data.objects.remove(item, do_unlink=True)
    kept = len(meshes)
    low, high = bounds(meshes)
    largest = max(high - low)
    merged = sum(merge(item, largest * 1e-5) for item in meshes)
    # Blender is Z up: the base is the lowest Z, centered in X and Y.
    offset = Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, low.z))
    axis = options.get("sizeAxis")
    span = (high - low)[{"width": 0, "height": 2, "depth": 1}[axis]] if axis else largest
    if axis and span <= 0:
        raise ValueError(f"cannot size an object with zero {axis}")
    scale = size / span if size > 0 and span > 0 else 1.0
    placed = Matrix.Diagonal((scale, scale, scale, 1.0)) @ Matrix.Translation(-offset)
    wanted = options.get("movers", [])
    pieces = numbered_pieces(meshes) if options.get("pieces") or any("piece" in mover for mover in wanted) else None
    listed = [piece_summary(index, piece, offset, scale) for index, piece in enumerate(pieces[:64])] if pieces else None
    # Pieces are split out before any node mover is joined, while their faces are as numbered.
    movers = {mover["name"]: join([split_piece(pieces[mover["piece"] - 1], mover["name"])], mover["name"]) for mover in wanted if "piece" in mover and pieces and 0 < mover["piece"] <= len(pieces)}
    movers.update({mover["name"]: join(groups[mover["name"]], mover["name"]) for mover in wanted if "node" in mover and groups.get(mover["name"])})
    missing = [mover["name"] for mover in wanted if mover["name"] not in movers]
    if missing:
        raise ValueError(f"these movers map to nothing in the model: {', '.join(missing)}")
    meshes = [item for item in bpy.context.scene.objects if item.type == "MESH"]
    for item in meshes:
        item.data.transform(placed, shape_keys=True)
    pivots = {name: repivot(item, next(mover["pivot"] for mover in options["movers"] if mover["name"] == name)) for name, item in movers.items()}
    statics = [item for item in meshes if item not in movers.values()]
    joined = by_material(statics) if options else statics
    textures = nurel_assets.fit_textures(options.get("maxTexture"), options.get("maxDecodedMB")) if options else []
    palette = nurel_assets.restyle(options["palette"]) if options.get("palette") else None
    ratio = decimate(joined, budget)
    bpy.context.view_layer.update()
    bpy.ops.export_scene.gltf(filepath=output, export_format="GLB", export_yup=True, export_apply=True)
    summary = {"before": before, "after": measure([item for item in bpy.context.scene.objects if item.type == "MESH"]), "originMoved": [round(value, 4) for value in offset],
               "scale": round(scale, 6), "merged": merged, "decimated": round(ratio, 4) if ratio < 1.0 else None, "removed": before["objects"] - kept}
    if options:
        summary.update({"movers": [{"name": name, "pivot": pivots[name]} for name in movers],
                        "effectiveMovers": {name: item.name for name, item in movers.items()},
                        "joined": {"parts": len(statics), "into": len(joined)}, "palette": palette,
                        "textures": textures, "pieces": listed, "pieceCount": len(pieces) if pieces else None})
    with open(report, "w", encoding="utf-8") as handle:
        json.dump(summary, handle)


def is_below(item, name):
    parent = item.parent
    while parent:
        if parent.name == name:
            return True
        parent = parent.parent
    return False


# The model's loose pieces (connected faces) in a fixed order, each { object, faces }: objects by
# name, pieces by their lowest face index, so the same model numbers its pieces alike in every run.
def numbered_pieces(meshes):
    found = []
    for item in sorted(meshes, key=lambda item: item.name):
        mesh = bmesh.new()
        mesh.from_mesh(item.data)
        mesh.faces.ensure_lookup_table()
        seen = set()
        for face in mesh.faces:
            if face.index in seen:
                continue
            island, stack = [], [face]
            seen.add(face.index)
            while stack:
                current = stack.pop()
                island.append(current.index)
                for vertex in current.verts:
                    for other in vertex.link_faces:
                        if other.index not in seen:
                            seen.add(other.index)
                            stack.append(other)
            found.append({"object": item, "faces": sorted(island)})
        mesh.free()
    return found


# A piece's faces moved out of its object into an object of its own named name.
def split_piece(piece, name):
    item = piece["object"]
    keep = set(piece["faces"])
    copy = item.copy()
    copy.data = item.data.copy()
    copy.name = name
    bpy.context.scene.collection.objects.link(copy)
    for target, inside in ((copy, False), (item, True)):
        mesh = bmesh.new()
        mesh.from_mesh(target.data)
        mesh.faces.ensure_lookup_table()
        bmesh.ops.delete(mesh, geom=[face for face in mesh.faces if (face.index in keep) == inside], context="FACES")
        mesh.to_mesh(target.data)
        mesh.free()
    return copy


# The parts as one object named name (the first part, the others joined into it).
def join(parts, name):
    first = parts[0]
    if len(parts) > 1:
        with bpy.context.temp_override(active_object=first, object=first, selected_objects=parts, selected_editable_objects=parts):
            bpy.ops.object.join()
    first.name = name
    return first


# The mover's origin moved to its pivot ("center" or "base" of its own bounds, or [x, y, z] in glTF
# meters with Y up), its mesh moved back so nothing shifts. The pivot in glTF axes.
def repivot(item, pivot):
    low, high = bounds([item])
    point = Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, (low.z + high.z) / 2 if pivot == "center" else low.z)) if isinstance(pivot, str) else Vector((pivot[0], -pivot[2], pivot[1]))
    item.data.transform(Matrix.Translation(-point), shape_keys=True)
    item.location = point
    return [round(point.x, 4), round(point.z, 4), round(-point.y, 4)]


# The static parts joined into one object per material, each named static-<material>.
def by_material(parts):
    if not parts:
        return []
    whole = join(parts, "static")
    bpy.context.view_layer.objects.active = whole
    if len(whole.data.materials) > 1:
        with bpy.context.temp_override(active_object=whole, object=whole, selected_objects=[whole], selected_editable_objects=[whole]):
            bpy.ops.object.mode_set(mode="EDIT")
            bpy.ops.mesh.select_all(action="SELECT")
            bpy.ops.mesh.separate(type="MATERIAL")
            bpy.ops.object.mode_set(mode="OBJECT")
    separated = [item for item in bpy.context.scene.objects if item.type == "MESH" and (item == whole or item.name.startswith("static."))]
    for item in separated:
        used = item.data.materials[0].name if len(item.data.materials) and item.data.materials[0] else "default"
        item.name = f"static-{used}"
    return separated


# A piece as the report lists it: its number, triangles, and center and size in glTF meters (Y up) in
# the adapted model's frame.
def piece_summary(index, piece, offset, scale):
    data = piece["object"].data
    data.calc_loop_triangles()
    faces = set(piece["faces"])
    points = [data.vertices[vertex].co for polygon in data.polygons if polygon.index in faces for vertex in polygon.vertices]
    low = Vector([min(point[axis] for point in points) for axis in range(3)])
    high = Vector([max(point[axis] for point in points) for axis in range(3)])
    center = ((low + high) / 2 - offset) * scale
    size = (high - low) * scale
    return {"piece": index + 1, "object": piece["object"].name, "triangles": sum(1 for triangle in data.loop_triangles if triangle.polygon_index in faces),
            "center": [round(center.x, 3), round(center.z, 3), round(-center.y, 3)], "size": [round(size.x, 3), round(size.z, 3), round(size.y, 3)]}


# Vertices closer than distance become one; the count removed. Each corner keeps the normal it was
# imported with (a game model's flat or hard edges), unless the weld collapsed faces.
def merge(item, distance):
    data = item.data
    normals = [tuple(corner.vector) for corner in data.corner_normals] if data.has_custom_normals else None
    faces = len(data.polygons)
    mesh = bmesh.new()
    mesh.from_mesh(data)
    count = len(mesh.verts)
    bmesh.ops.remove_doubles(mesh, verts=mesh.verts[:], dist=distance)
    removed = count - len(mesh.verts)
    mesh.to_mesh(data)
    mesh.free()
    if normals and len(data.polygons) == faces and len(data.loops) == len(normals):
        data.normals_split_custom_set(normals)
    return removed


# The budget spread over the parts in proportion to their triangles, small parts kept whole; each
# large part is collapsed by the same ratio, taken from its evaluated mesh (no operator context
# needed). The ratio applied, 1.0 when the model is within budget.
def decimate(meshes, budget):
    counts = {item.name: triangles(item) for item in meshes}
    total = sum(counts.values())
    if budget <= 0 or total <= budget:
        return 1.0
    large = [item for item in meshes if counts[item.name] >= SMALL_PART]
    kept = total - sum(counts[item.name] for item in large)
    ratio = max(0.01, (budget - kept) / (total - kept)) if large else 1.0
    for item in large:
        item.modifiers.new("decimate", "DECIMATE").ratio = ratio
    depsgraph = bpy.context.evaluated_depsgraph_get()
    for item in large:
        reduced = bpy.data.meshes.new_from_object(item.evaluated_get(depsgraph), preserve_all_data_layers=True, depsgraph=depsgraph)
        item.modifiers.clear()
        item.data = reduced
    return ratio


def triangles(item):
    item.data.calc_loop_triangles()
    return len(item.data.loop_triangles)


# The world-space bounds of the meshes' vertices (object bounding boxes can lag behind edited data).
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


def measure(meshes):
    low, high = bounds(meshes)
    size = high - low
    # In glTF axes (Y up), as the inspection reports it.
    return {"objects": len(bpy.context.scene.objects), "triangles": sum(triangles(item) for item in meshes), "vertices": sum(len(item.data.vertices) for item in meshes),
            "size": [round(size.x, 4), round(size.z, 4), round(size.y, 4)]}


main()
