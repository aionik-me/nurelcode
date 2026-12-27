# NurelCode's look at one exported model (src/plugins/blender/run.js runs it with Blender headless):
#   blender -b --factory-startup --python-exit-code 1 -P blender-inspect.py -- MODEL REPORT [FOLDER ENGINE SAMPLES WIDTH HEIGHT [DISTANCE FOV VIEW_WIDTH VIEW_HEIGHT]]
# It imports MODEL (.glb or .gltf) into an empty scene, so what it reports and renders is what
# three.js gets from the file, not the scene that made it, and writes REPORT, a JSON summary: what
# the glTF file declares (version, generator, extensions, node scales and rotations, each material's
# texture maps), what Blender imported (triangles, meshes, materials, textures and their sizes,
# animations, each part's size and origin, the parts and mesh pieces apart from the model's main body) and the
# bounding box in glTF axes (Y up, meters). With FOLDER it also renders six labelled views there as
# PNG: four turntable views, a material close-up of the largest textured surface and a wireframe,
# lit by a sun and a gray sky, with the Standard view transform so colors read as three.js shows
# them without tone mapping; with DISTANCE (meters) a seventh, "distance", from that far with a
# vertical field of view of FOV degrees in the app's VIEW_WIDTH x VIEW_HEIGHT px viewport, one render
# px per viewport px, as the app shows the asset its target was made for: the report names the pixels
# per meter it measured on that camera. Each view's label is burned into its frame, so a reader of
# the pictures alone knows what each shows.
# Warnings are judged by NurelCode, not here.
import json
import math
import os
import struct
import sys
import time

import bpy
import numpy
import nurel_bpy
from mathutils import Matrix, Vector

# The turntable: name and azimuth, from ELEVATION degrees above.
TURNTABLE = [("front", 0), ("right", 90), ("back", 180), ("left", 270)]
ELEVATION = 20
FILL = (0.2, 0.21, 0.23)
BACKDROP = (0.045, 0.05, 0.06)
# The material close-up frames a patch about this share of the model's largest side.
PATCH = 0.25
# A render's largest side in px, as workflow_blender's renders take (src/plugins/blender/run.js).
LARGEST = 2048
# A mesh with more vertices than this is judged as one part, not taken apart into its loose pieces
# (about a second's work): glTF splits a vertex at every sharp edge and seam, so a model within the
# triangle budget imports with fewer. Pieces past PIECES in all keep their mesh whole, since
# comparing parts costs their count squared.
PIECE_VERTICES = 1000000
PIECES = 5000
# Texture slots of a glTF material, and where its JSON keeps each.
SLOTS = [("baseColor", ("pbrMetallicRoughness", "baseColorTexture")), ("metallicRoughness", ("pbrMetallicRoughness", "metallicRoughnessTexture")),
         ("normal", ("normalTexture",)), ("occlusion", ("occlusionTexture",)), ("emissive", ("emissiveTexture",))]


def main():
    args = sys.argv[sys.argv.index("--") + 1:]
    times = json.loads(args.pop()) if len(args) == 9 and args[7] == "motion" else None
    mode = args.pop() if len(args) > 7 and args[-1] in ("draft", "motion") else "full"
    model, report = args[0], args[1]
    bpy.ops.wm.read_factory_settings(use_empty=True)
    declared = gltf_header(model)
    bpy.ops.import_scene.gltf(filepath=model)
    drop_bone_shapes()
    summary = {"format": declared["format"], "gltf": declared["gltf"], "fileBytes": os.path.getsize(model), "externalBytes": external_bytes(model, declared["json"]),
               "materialMaps": material_maps(declared["json"])}
    summary.update(scene_stats())
    summary.update(animation_stats(declared["json"]))
    if len(args) > 2 and summary["meshes"]:
        seen = {"distance_m": float(args[7]), "fov": float(args[8]), "width": int(args[9]), "height": int(args[10])} if len(args) > 7 else None
        if mode == "motion" and (summary["animations"] != 1 or not bpy.data.actions or not summary["clips"][0].get("seconds")):
            summary["previewError"] = "Motion review needs one timed clip. Set scene.frame_start and frame_end, then use nb.export_glb(path, clip='Action')."
        elif times and times[-1] > summary["clips"][0]["seconds"] + 1e-6:
            summary["previewError"] = f"renders.times exceeds the {summary['clips'][0]['seconds']} s clip duration."
        else:
            summary["renders"] = render_views(args[2], args[3], int(args[4]), int(args[5]), int(args[6]), summary["triangles"], seen, mode, summary.get("clips", []), times)
    with open(report, "w", encoding="utf-8") as handle:
        json.dump(summary, handle)


# The importer's bone display shape (an icosphere mesh it adds for a skinned model) is no part of
# the file: left in, it counted as a 2 m mesh in the stats and the framing.
def drop_bone_shapes():
    shapes = {bone.custom_shape for item in bpy.context.scene.objects if item.type == "ARMATURE" for bone in item.pose.bones if bone.custom_shape}
    for shape in shapes:
        bpy.data.objects.remove(shape, do_unlink=True)


def gltf_header(model):
    with open(model, "rb") as handle:
        head = handle.read(12)
        if head[:4] == b"glTF":
            length, kind = struct.unpack("<II", handle.read(8))
            if kind != 0x4E4F534A:
                raise ValueError("the .glb's first chunk is not its JSON")
            document = json.loads(handle.read(length))
            container = struct.unpack("<I", head[4:8])[0]
            return {"format": "glb", "json": document, "gltf": declared_fields(document, container)}
    with open(model, "r", encoding="utf-8") as handle:
        document = json.load(handle)
    return {"format": "gltf", "json": document, "gltf": declared_fields(document, None)}


def declared_fields(document, container):
    asset = document.get("asset", {})
    nodes = document.get("nodes", [])
    scaled = [{"name": node.get("name", f"node {index}"), "scale": node["scale"]} for index, node in enumerate(nodes)
              if "scale" in node and any(abs(value - 1) > 1e-4 for value in node["scale"])]
    # A node turned in the file keeps its own axes: three.js spins it about those, not the model's.
    # Cameras and lights carry the exporter's own turn to glTF's axes.
    rotated = [{"name": node.get("name", f"node {index}"), "rotation": node["rotation"]} for index, node in enumerate(nodes)
               if "rotation" in node and "camera" not in node and "KHR_lights_punctual" not in node.get("extensions", {}) and turned(node["rotation"])]
    matrices = sum(1 for node in nodes if "matrix" in node)
    return {"version": asset.get("version"), "generator": asset.get("generator"), "container": container,
            "primitives": sum(len(mesh.get("primitives", [])) for mesh in document.get("meshes", [])),
            "extensionsUsed": document.get("extensionsUsed", []), "extensionsRequired": document.get("extensionsRequired", []),
            "scaledNodes": scaled[:10], "scaledNodeCount": len(scaled), "rotatedNodes": rotated[:10], "rotatedNodeCount": len(rotated), "matrixNodes": matrices}


# Count what the player receives. The importer can create many Blender actions for
# one glTF clip. Animation time accessors give seconds, independent of the scene FPS.
def animation_stats(document):
    animations = document.get("animations", [])
    accessors = document.get("accessors", [])
    clips = []
    for index, animation in enumerate(animations[:12]):
        inputs = [accessors[sampler["input"]] for sampler in animation["samplers"]]
        channels = animation["channels"]
        clip = {"name": animation.get("name", f"animation {index}"), "channels": len(channels),
                "paths": sorted({channel["target"]["path"] for channel in channels})}
        if inputs and all(item.get("min") and item.get("max") for item in inputs):
            clip["start"] = min(item["min"][0] for item in inputs)
            clip["seconds"] = max(item["max"][0] for item in inputs) - clip["start"]
        clips.append(clip)
    return {"animations": len(animations), "clips": clips, "skins": len(document.get("skins", [])),
            "morphTargets": sum(max((len(part.get("targets", [])) for part in mesh["primitives"]), default=0)
                                for mesh in document.get("meshes", []))}


def turned(rotation):
    # q and -q are the same turn; the identity is (0, 0, 0, 1).
    return min(sum(abs(value - unit) for value, unit in zip(rotation, (0, 0, 0, 1))), sum(abs(value + unit) for value, unit in zip(rotation, (0, 0, 0, 1)))) > 1e-3


def material_maps(document):
    # Each material's texture maps as the file declares them: slot (baseColor, normal, …, or an
    # extension's own, such as clearcoatTexture) to the image's name. No maps means flat color.
    textures, images = document.get("textures", []), document.get("images", [])

    def image_of(info):
        texture = textures[info["index"]] if isinstance(info.get("index"), int) and 0 <= info["index"] < len(textures) else {}
        source = texture.get("source")
        if source is None:
            source = next((extension.get("source") for extension in texture.get("extensions", {}).values() if isinstance(extension, dict) and "source" in extension), None)
        image = images[source] if isinstance(source, int) and 0 <= source < len(images) else {}
        return image.get("name") or image.get("uri", "")[:80] or f"image {source}"

    found = []
    for index, material in enumerate(document.get("materials", [])):
        maps = {}
        for slot, keys in SLOTS:
            info = material
            for key in keys:
                info = info.get(key, {}) if isinstance(info, dict) else {}
            if isinstance(info, dict) and info:
                maps[slot] = image_of(info)
        for extension in material.get("extensions", {}).values():
            for key, info in (extension.items() if isinstance(extension, dict) else []):
                if key.endswith("Texture") and isinstance(info, dict):
                    maps[key] = image_of(info)
        found.append({"name": material.get("name", f"material {index}"), "maps": maps})
    return found[:40]


# A .gltf keeps its buffers and images beside it; their bytes count toward what the web loads.
def external_bytes(model, document):
    folder = os.path.dirname(os.path.abspath(model))
    uris = [item.get("uri", "") for item in document.get("buffers", []) + document.get("images", [])]
    files = [os.path.join(folder, uri) for uri in uris if uri and not uri.startswith("data:")]
    return sum(os.path.getsize(file) for file in files if os.path.isfile(file))


def scene_stats():
    objects = [item for item in bpy.context.scene.objects if item.type == "MESH"]
    meshes = {item.data for item in objects}
    materials = {slot.material for item in objects for slot in item.material_slots if slot.material}
    images = [image for image in bpy.data.images if image.users and image.type == "IMAGE"]
    corners = [item.matrix_world @ Vector(corner) for item in objects for corner in item.bound_box]
    low, high = box(corners)
    return {"objects": len(bpy.context.scene.objects), "meshes": len(objects), "meshData": len(meshes),
            "triangles": sum(sum(len(polygon.vertices) - 2 for polygon in item.data.polygons) for item in objects),
            "vertices": sum(len(item.data.vertices) for item in objects),
            "materials": len(materials), "materialNames": sorted(material.name for material in materials)[:20],
            "textures": [{"name": image.name, "width": image.size[0], "height": image.size[1],
                          "bytes": image.packed_file.size if image.packed_file else None} for image in images][:40],
            "textureCount": len(images),
            "bounds": {"min": rounded(low), "max": rounded(high), "size": rounded([high[axis] - low[axis] for axis in range(3)]),
                       "center": rounded([(high[axis] + low[axis]) / 2 for axis in range(3)])},
            "parts": parts(objects), "apart": apart(objects)}


# The box around Blender points in glTF axes: Blender is Z up, glTF and three.js are Y up, so
# (x, y, z) in Blender is (x, z, -y) there.
def box(corners):
    points = [gltf_axes(point) for point in corners]
    low = [min(point[axis] for point in points) for axis in range(3)] if points else [0, 0, 0]
    high = [max(point[axis] for point in points) for axis in range(3)] if points else [0, 0, 0]
    return low, high


def gltf_axes(point):
    return (point.x, point.z, -point.y)


# The largest parts, each with its size and origin in glTF axes: a part three.js moves turns about
# its origin, and a disc-like part (propeller, wheel, rotary engine) spins about its thinnest axis.
def parts(objects):
    measured = []
    for item in objects:
        low, high = box([item.matrix_world @ Vector(corner) for corner in item.bound_box])
        measured.append({"name": item.name, "size": rounded([high[axis] - low[axis] for axis in range(3)]), "origin": rounded(gltf_axes(item.matrix_world.translation))})
    return sorted(measured, key=lambda part: -max(part["size"]))[:24]


# The parts that touch nothing joined to the model's main body, largest first, by nurel_bpy's rule
# (its report() names them before export): boxes that touch within 1% of the model's largest side
# are joined, and the main body is the joined group holding the largest part. A part is each loose piece
# of a mesh, so pieces joined into one object (roundels floating over a wing) are judged as if they
# were objects: a piece is named "<object> piece N (size, at its center)", N counting from the
# object's largest piece. A mesh too big to take apart is judged as one part, and unchecked says so.
def apart(objects):
    solid = [item for item in objects if item.data.vertices]
    names, lows, highs, unchecked = [], [], [], []
    for item in solid:
        big = len(item.data.vertices) > PIECE_VERTICES
        low, high = (None, None) if big else pieces(item)
        crowded = low is not None and len(low) > 1 and len(names) + len(low) > PIECES
        if big or crowded:
            unchecked.append(f"{item.name}: {len(item.data.vertices):,} vertices" if big else f"{item.name}: {len(low):,} pieces")
        if big or crowded or low is None:
            corners = numpy.array([tuple(item.matrix_world @ Vector(corner)) for corner in item.bound_box])
            low, high = corners.min(axis=0, keepdims=True), corners.max(axis=0, keepdims=True)
        names += [item.name] if len(low) == 1 else [piece_name(item.name, index, low[index], high[index]) for index in range(len(low))]
        lows.append(low)
        highs.append(high)
    loose = nurel_bpy.apart(numpy.concatenate(lows), numpy.concatenate(highs)) if names else []
    return {"count": len(loose), "names": [names[index] for index in loose[:10]], **({"unchecked": unchecked[:10]} if unchecked else {})}


# The world boxes of a mesh's loose pieces, largest first, or (None, None) when it has no faces.
# glTF splits a vertex wherever its normal or UV changes, so the imported mesh comes apart at every
# sharp edge and seam: points at the same place are one vertex here. Pieces are found by hooking
# each piece's root to its smallest neighbor's and jumping every label to its root, round by round:
# each round at least halves the pieces of a connected run, and memory stays linear in its size.
def pieces(item):
    mesh = item.data
    mesh.calc_loop_triangles()
    if not len(mesh.loop_triangles):
        return None, None
    coordinates = numpy.empty(len(mesh.vertices) * 3, dtype=numpy.float32)
    mesh.vertices.foreach_get("co", coordinates)
    corners = numpy.empty(len(mesh.loop_triangles) * 3, dtype=numpy.int64)
    mesh.loop_triangles.foreach_get("vertices", corners)
    # Adding 0 makes -0.0 into 0.0, which unique would otherwise keep apart as other bytes.
    points, same = numpy.unique(coordinates.reshape(-1, 3) + numpy.float32(0), axis=0, return_inverse=True)
    triangles = same.reshape(-1)[corners].reshape(-1, 3)
    starts, ends = numpy.concatenate([triangles[:, 0], triangles[:, 0]]), numpy.concatenate([triangles[:, 1], triangles[:, 2]])
    label = numpy.arange(len(points))
    while len(starts):
        first, second = label[starts], label[ends]
        split = first != second
        starts, ends, first, second = starts[split], ends[split], first[split], second[split]
        smaller = numpy.minimum(first, second)
        numpy.minimum.at(label, first, smaller)
        numpy.minimum.at(label, second, smaller)
        while True:
            jumped = label[label]
            if (jumped == label).all():
                break
            label = jumped
    used = numpy.unique(triangles)
    matrix = numpy.array(item.matrix_world)
    world = points[used].astype(numpy.float64) @ matrix[:3, :3].T + matrix[:3, 3]
    order = numpy.argsort(label[used], kind="stable")
    grouped, labels = world[order], label[used][order]
    firsts = numpy.flatnonzero(numpy.r_[True, labels[1:] != labels[:-1]])
    low, high = numpy.minimum.reduceat(grouped, firsts), numpy.maximum.reduceat(grouped, firsts)
    largest = numpy.argsort(-(high - low).max(axis=1), kind="stable")
    return low[largest], high[largest]


def piece_name(name, index, low, high):
    size, center = gltf_axes(Vector(high - low)), gltf_axes(Vector((low + high) / 2))
    return f"{name} piece {index + 1} ({abs(size[0]):.2f} m wide, {abs(size[1]):.2f} m tall, {abs(size[2]):.2f} m long, at {', '.join(f'{round(value, 2) + 0:.2f}' for value in center)})"


def rounded(values):
    return [round(value, 4) for value in values]


def render_views(folder, engine, samples, width, height, triangles, seen, mode, clips, times):
    scene = bpy.context.scene
    objects = [item for item in scene.objects if item.type == "MESH"]
    poses = []
    if mode == "motion":
        clip = clips[0]
        fps = scene.render.fps / scene.render.fps_base
        for seconds in times or [clip["seconds"] * index / 4 for index in range(5)]:
            frame = (clip["start"] + seconds) * fps
            scene.frame_set(math.floor(frame), subframe=frame % 1)
            graph = bpy.context.evaluated_depsgraph_get()
            evaluated = [item.evaluated_get(graph) for item in objects]
            points = [item.matrix_world @ Vector(corner) for item in evaluated for corner in item.bound_box]
            poses.append((seconds, frame, points))
    # One fixed camera encloses all sampled poses so travel remains visible.
    corners = [point for _, _, points in poses for point in points] if poses else [
        item.matrix_world @ Vector(corner) for item in objects for corner in item.bound_box]
    low = Vector([min(point[axis] for point in corners) for axis in range(3)])
    high = Vector([max(point[axis] for point in corners) for axis in range(3)])
    center = (low + high) / 2
    radius = max((high - low).length / 2, 1e-3)
    setup_render(scene, engine, samples, width, height, preview=mode != "full")
    sun = light(scene)
    camera_data = bpy.data.cameras.new("NurelCode camera")
    camera_data.lens = 50
    camera = bpy.data.objects.new("NurelCode camera", camera_data)
    scene.collection.objects.link(camera)
    scene.camera = camera
    # The camera's angle spans the wider side; the model's bounding sphere fits the narrower one.
    narrow = 2 * math.atan(math.tan(camera_data.angle / 2) * min(width, height) / max(width, height))
    distance = radius / math.sin(narrow / 2) * 1.08
    camera_data.clip_start = max(distance * 0.001, 1e-4)
    camera_data.clip_end = distance * 4 + radius * 4
    rendered = []

    def shoot(name, label):
        scene.render.stamp_note_text = label
        scene.render.filepath = os.path.join(folder, f"{len(rendered) + 1}-{name}.png")
        started = time.time()
        denoised = scene.render.engine == "CYCLES" and scene.cycles.use_denoising
        try:
            bpy.ops.render.render(write_still=True)
        except RuntimeError as error:
            # Custom Blender builds can omit OpenImageDenoise. Never mask unrelated render errors.
            if not denoised or "denois" not in str(error).lower():
                raise
            scene.cycles.use_denoising = denoised = False
            bpy.ops.render.render(write_still=True)
        rendered.append({"view": name, "denoised": denoised, "label": label, "file": scene.render.filepath, "seconds": round(time.time() - started, 2)})

    def orbit(azimuth, elevation, near=1.0):
        # Azimuth 0 looks from Blender's front (-Y), which is glTF's +Z, the side three.js faces.
        turn, tilt = math.radians(azimuth), math.radians(elevation)
        direction = Vector((math.sin(turn) * math.cos(tilt), -math.cos(turn) * math.cos(tilt), math.sin(tilt)))
        camera.location = center + direction * distance * near
        camera.rotation_euler = (center - camera.location).to_track_quat("-Z", "Y").to_euler()

    if mode != "full":
        if mode == "draft":
            for name, azimuth in [("draft-front", 32), ("draft-back", 212)]:
                orbit(azimuth, ELEVATION)
                shoot(name, f"{name}, three-quarter")
        else:
            orbit(32, ELEVATION)
            for index, (seconds, frame, points) in enumerate(poses):
                scene.frame_set(math.floor(frame), subframe=frame % 1)
                shoot(f"pose-{index}", f"{clip['name'][:28]}  {seconds:.3f} s")
                minimum, maximum = box(points)
                rendered[-1]["pose"] = {"seconds": seconds, "min": rounded(minimum), "max": rounded(maximum)}
        return {"mode": mode, "engine": engine, "samples": samples if engine == "cycles" else None,
                "width": width, "height": height, "views": rendered}

    for name, azimuth in TURNTABLE:
        orbit(azimuth, ELEVATION)
        shoot(name, f"{name}, from {ELEVATION} degrees above")
    sunlit = sun.rotation_euler.copy()
    label = close_up(objects, camera, sun, narrow, max(high - low) * PATCH, radius, max(width, height) / min(width, height) if width >= height else min(width, height) / max(width, height))
    if label is None:
        orbit(35, 30, 0.65)
        label = "material close-up: no surface found, three-quarter close view"
    shoot("material", label)
    sun.rotation_euler = sunlit
    camera_data.clip_start = max(distance * 0.001, 1e-4)
    camera_data.clip_end = distance * 4 + radius * 4
    wireframe(scene, engine, samples, width, height)
    # Preserve the single-pixel edges used to inspect topology.
    scene.cycles.use_denoising = False
    orbit(35, 30)
    shoot("wireframe", f"wireframe: {triangles:,} triangles")
    if not seen:
        return {"engine": engine, "samples": samples if engine == "cycles" else None, "width": width, "height": height, "views": rendered}
    # From the three-quarter front, as far away as the app's view has it, in the app's viewport at
    # one px per px: the size it reads at, at the target's pixels per meter. A viewport wider or taller
    # than a render may be keeps that scale and is cropped to its middle, where the model is.
    bpy.context.view_layer.material_override = None
    setup_render(scene, engine, samples, seen["width"], seen["height"])
    crop = [min(seen["width"], LARGEST), min(seen["height"], LARGEST)]
    render = scene.render
    render.use_border = render.use_crop_to_border = crop != [seen["width"], seen["height"]]
    render.border_min_x, render.border_max_x = (1 - crop[0] / seen["width"]) / 2, (1 + crop[0] / seen["width"]) / 2
    render.border_min_y, render.border_max_y = (1 - crop[1] / seen["height"]) / 2, (1 + crop[1] / seen["height"]) / 2
    camera_data.sensor_fit = "VERTICAL"
    camera_data.angle_y = math.radians(seen["fov"])
    camera_data.clip_start = max(min(seen["distance_m"], distance) * 0.001, 1e-4)
    camera_data.clip_end = seen["distance_m"] + radius * 4
    orbit(35, ELEVATION, seen["distance_m"] / distance)
    measured = measure_ppm(scene, camera, center)
    view = f"{seen['width']}x{seen['height']} px view" + (f" cropped to its middle {crop[0]}x{crop[1]}" if render.use_border else "")
    shoot("distance", f"distance: from {seen['distance_m']:g} m with a {seen['fov']:g} degree {view}, {measured:.1f} px per meter, as the app shows it")
    return {"engine": engine, "samples": samples if engine == "cycles" else None, "width": width, "height": height, "views": rendered,
            "distance": {"distance_m": seen["distance_m"], "fov": seen["fov"], "width": seen["width"], "height": seen["height"], "crop": crop, "ppm": measured}}


def measure_ppm(scene, camera, center):
    # Pixels per meter as this camera renders them: the frame's px between the model's center and a
    # point one meter above it across the view, both at the center's depth.
    from bpy_extras.object_utils import world_to_camera_view
    bpy.context.view_layer.update()
    up = camera.matrix_world.to_quaternion() @ Vector((0, 1, 0))
    low, high = (world_to_camera_view(scene, camera, point) for point in (center, center + up))
    return (high.y - low.y) * scene.render.resolution_y * scene.render.resolution_percentage / 100


def close_up(objects, camera, sun, narrow, cell, radius, aspect):
    # Frames the largest textured surface face on, about one patch across its narrower side, so its
    # texture's detail fills the frame. Whatever sits between the camera and that surface (an upper
    # wing over the lower one) is clipped away, and the sun rakes across it at 45 degrees, so relief
    # from normal maps shows. aspect is the frame's width over its height. Resolves the view's label,
    # naming the frame's size in meters, or None when no surface has any area.
    patch = largest_surface(objects, cell)
    if not patch:
        return None
    side = cell * 1.2
    direction = patch["normal"]
    up = Vector((0, 0, 1)) if abs(direction.z) < 0.9 else Vector((0, -1, 0))
    right = up.cross(direction).normalized()
    upward = direction.cross(right)
    distance = side / 2 / math.tan(narrow / 2)
    camera.location = patch["center"] + direction * distance
    camera.rotation_euler = Matrix((right, upward, direction)).transposed().to_euler()
    nearest = float(((patch["points"] - numpy.array(patch["center"])) @ numpy.array(direction)).max())
    camera.data.clip_start = max(distance - nearest - side * 0.05, distance * 0.02)
    camera.data.clip_end = distance + radius * 4
    sun.rotation_euler = (-(direction + upward)).normalized().to_track_quat("-Z", "Y").to_euler()
    images = patch["images"]
    texture = f"image textures {', '.join(images[:3])}" if images else "no image texture, flat color"
    across, tall = (side * aspect, side) if aspect >= 1 else (side, side / aspect)
    return f"material close-up: {patch['material'] or 'no material'}, frame {across:.2f} x {tall:.2f} m, {texture}"


def largest_surface(objects, cell):
    # Triangles grouped by material, the side they face (the axis their normal leans to most) and a
    # grid of cells `cell` meters wide: the group with the most area, among materials with an image
    # texture when any has one. Resolves its material, images, center, normal and corners, or None.
    cell = max(cell, 1e-4)
    groups = {}
    measured = []
    for item in objects:
        mesh = item.data
        mesh.calc_loop_triangles()
        count = len(mesh.loop_triangles)
        if not count:
            continue
        coordinates = numpy.empty(len(mesh.vertices) * 3)
        mesh.vertices.foreach_get("co", coordinates)
        matrix = numpy.array(item.matrix_world)
        world = coordinates.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3]
        corners = numpy.empty(count * 3, dtype=numpy.int32)
        mesh.loop_triangles.foreach_get("vertices", corners)
        slots = numpy.empty(count, dtype=numpy.int32)
        mesh.loop_triangles.foreach_get("material_index", slots)
        names = [slot.material.name if slot.material else "" for slot in item.material_slots] or [""]
        slots = numpy.clip(slots.astype(numpy.int64), 0, len(names) - 1)
        a, b, c = (world[corners.reshape(-1, 3)[:, index]] for index in range(3))
        cross = numpy.cross(b - a, c - a)
        doubled = numpy.linalg.norm(cross, axis=1)
        normals = cross / numpy.maximum(doubled, 1e-12)[:, None]
        centers = (a + b + c) / 3
        axes = numpy.abs(normals).argmax(axis=1)
        signs = (normals[numpy.arange(count), axes] > 0).astype(numpy.int64)
        keys = numpy.column_stack([slots, axes, signs, numpy.floor(centers / cell).astype(numpy.int64)])
        unique, inverse = numpy.unique(keys, axis=0, return_inverse=True)
        inverse = inverse.reshape(-1)
        area = doubled / 2
        sums = [numpy.bincount(inverse, weights=area * values, minlength=len(unique)) for values in (numpy.ones(count), *centers.T, *normals.T)]
        for row, key in enumerate(unique):
            group = groups.setdefault((names[key[0]], *key[1:].tolist()), numpy.zeros(7))
            group += [total[row] for total in sums]
        measured.append((names, slots, keys[:, 1:], a, b, c))
    if not groups:
        return None
    textured = {material.name: sorted({node.image.name for node in material.node_tree.nodes if node.type == "TEX_IMAGE" and node.image})
                for material in bpy.data.materials if material.node_tree}
    candidates = [key for key in groups if textured.get(key[0])] or list(groups)
    chosen = max(candidates, key=lambda key: groups[key][0])
    total = groups[chosen]
    if total[0] <= 0:
        return None
    normal = Vector(total[4:7])
    sign = 1 if chosen[2] else -1
    normal = normal.normalized() if normal.length > 1e-9 else Vector([sign if axis == chosen[1] else 0 for axis in range(3)])
    rest = numpy.array(chosen[1:])
    points = [numpy.concatenate([a[mask], b[mask], c[mask]]) for names, slots, keys, a, b, c in measured
              for mask in [(numpy.array(names, dtype=object)[slots] == chosen[0]) & (keys == rest).all(axis=1)] if mask.any()]
    return {"material": chosen[0], "images": textured.get(chosen[0], []), "center": Vector(total[1:4] / total[0]), "normal": normal, "points": numpy.concatenate(points)}


def wireframe(scene, engine, samples, width, height):
    # Every face drawn light with its triangle edges dark, one pixel wide, through the view layer's
    # material override: the triangles three.js draws, and where they crowd. The Wireframe node is
    # Cycles', so a workbench run renders this view with Cycles at a few samples.
    material = bpy.data.materials.new("NurelCode wireframe")
    if material.node_tree is None:
        material.use_nodes = True
    tree = material.node_tree
    for node in list(tree.nodes):
        tree.nodes.remove(node)
    output, wire, face, edge, mix = (tree.nodes.new(kind) for kind in ("ShaderNodeOutputMaterial", "ShaderNodeWireframe", "ShaderNodeBsdfDiffuse", "ShaderNodeEmission", "ShaderNodeMixShader"))
    wire.use_pixel_size = True
    wire.inputs["Size"].default_value = 1.0
    face.inputs["Color"].default_value = (0.75, 0.75, 0.72, 1)
    edge.inputs["Color"].default_value = (0.02, 0.02, 0.02, 1)
    tree.links.new(wire.outputs["Fac"], mix.inputs["Fac"])
    tree.links.new(face.outputs["BSDF"], mix.inputs[1])
    tree.links.new(edge.outputs["Emission"], mix.inputs[2])
    tree.links.new(mix.outputs["Shader"], output.inputs["Surface"])
    bpy.context.view_layer.material_override = material
    if engine != "cycles":
        setup_render(scene, "cycles", min(samples, 16), width, height)


def setup_render(scene, engine, samples, width, height, preview=False):
    scene.render.resolution_x, scene.render.resolution_y, scene.render.resolution_percentage = width, height, 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.film_transparent = False
    scene.view_settings.view_transform = "Standard"
    stamp(scene, height)
    if engine == "workbench":
        scene.render.engine = "BLENDER_WORKBENCH"
        scene.display.shading.light = "STUDIO"
        scene.display.shading.color_type = "MATERIAL"
        return
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    cycles = scene.cycles
    cycles.use_denoising = True
    cycles.denoiser = "OPENIMAGEDENOISE"
    if hasattr(cycles, "denoising_quality"):
        cycles.denoising_quality = "FAST" if preview else "BALANCED"
    cycles.denoising_prefilter = "NONE" if preview else "ACCURATE"
    # At low sample counts use the whole allowance. On longer inspections let
    # converged regions stop early while glossy surfaces retain the full ceiling.
    cycles.use_adaptive_sampling = samples > 8
    if cycles.use_adaptive_sampling:
        cycles.adaptive_min_samples = 8
        cycles.adaptive_threshold = 0.02
    scene.cycles.max_bounces = 4
    # The scene stays loaded between views; only the camera, the light and the override change.
    scene.render.use_persistent_data = True


def stamp(scene, height):
    # Only the note (each view's label) is burned in, small, on a dark band.
    render = scene.render
    render.use_stamp = True
    for prop in render.bl_rna.properties:
        if prop.identifier.startswith("use_stamp_"):
            setattr(render, prop.identifier, False)
    render.use_stamp_note = True
    render.stamp_font_size = max(12, round(height / 40))
    render.stamp_foreground = (1, 1, 1, 1)
    render.stamp_background = (0, 0, 0, 0.6)


def light(scene):
    world = bpy.data.worlds.new("NurelCode sky")
    scene.world = world
    world.color = FILL
    if world.node_tree is None and hasattr(world, "use_nodes"):
        world.use_nodes = True
    tree = world.node_tree
    # The sky lights the model with a soft fill; the camera sees a darker backdrop, so faces turned
    # from the sun still stand out from it. Workbench ignores the sky and uses its studio light.
    if tree:
        output = next(node for node in tree.nodes if node.type == "OUTPUT_WORLD")
        fill, backdrop = tree.nodes.new("ShaderNodeBackground"), tree.nodes.new("ShaderNodeBackground")
        fill.inputs["Color"].default_value = (*FILL, 1)
        backdrop.inputs["Color"].default_value = (*BACKDROP, 1)
        path, mix = tree.nodes.new("ShaderNodeLightPath"), tree.nodes.new("ShaderNodeMixShader")
        tree.links.new(path.outputs["Is Camera Ray"], mix.inputs["Fac"])
        tree.links.new(fill.outputs["Background"], mix.inputs[1])
        tree.links.new(backdrop.outputs["Background"], mix.inputs[2])
        tree.links.new(mix.outputs["Shader"], output.inputs["Surface"])
    sun_data = bpy.data.lights.new("NurelCode sun", type="SUN")
    sun_data.energy = 2.4
    sun_data.angle = math.radians(8)
    sun = bpy.data.objects.new("NurelCode sun", sun_data)
    # From the front left, above: the light travels back, right and down.
    sun.rotation_euler = Vector((0.45, 0.6, -1)).to_track_quat("-Z", "Y").to_euler()
    scene.collection.objects.link(sun)
    return sun


main()
