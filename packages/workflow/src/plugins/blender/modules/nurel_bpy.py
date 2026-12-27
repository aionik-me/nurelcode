# NurelCode's helpers for workflow_blender scripts: every Blender run (src/plugins/blender/run.js
# runInBlender) has this folder at the end of sys.path, so a script's `import nurel_bpy as nb` finds
# it, and the script's own modules and Python's come first. Each shape is valid geometry (mesh.validate()
# finds nothing to fix) in meters in Blender's Z-up frame, the model's front toward -Y and its width
# along X, with its rotation and scale in the mesh: an object keeps only its location, its origin.
# Lathe, loft and wing have no UVs (bake_pbr unwraps them); primitives keep Blender's own. Measured
# on Blender 5.2.2 (test/blender.test.js). When the task freezes a target for the asset a script
# builds (NURELCODE_ASSET, target()), round shapes take their segments from it, bevels it cannot see
# are skipped, bake_pbr makes one atlas set, export_glb sends fewer, lighter parts and report()
# measures against it; without one every helper does what it always did.
import datetime
import hashlib
import json
import math
import os
import re
import sys
import tempfile

import blf
import bmesh
import bpy
import imbuf
import numpy
from mathutils import Matrix, Vector

# Two parts' boxes this share of the model's largest side apart still touch (apart, report).
TOUCH = 0.01
UP = Vector((0, 0, 1))
# Where a lathe's profile z runs: along Z, or turned onto X or Y.
AXES = {"Z": Matrix.Identity(4), "X": Matrix.Rotation(math.pi / 2, 4, "Y"), "Y": Matrix.Rotation(-math.pi / 2, 4, "X")}
# The Principled BSDF input each baked map is read from and rewired to.
BAKED = {"base_color": "Base Color", "roughness": "Roughness", "metallic": "Metallic", "normal": "Normal"}
# Blender's name for a datablock made under a name already taken (a re-run script, a copied object,
# a bake): Name.001, Name.002, …
COPY = re.compile(r"^(.*)\.\d{3}$")
# The channels bake_pbr(size="auto") bakes when they vary, in the order a target's map count keeps them.
CHANNELS = ("base_color", "normal", "roughness", "metallic")
# What the helpers did differently for the target (explicit segments, skipped bevels): report() prints it.
_NOTES = []
# The asset target(output or id) picked for the rest of the script, once one was picked.
_PICKED = []


# The asset this script builds as NurelCode froze it for the task, a dict (id, role, size_m,
# distance_m, ppm, feature_m, tris, prims, atlas, maps, decodedMB, ceiling, movers), or None without
# one. With output (the file it is exported to) or id it picks that asset for the rest of the script;
# else it is the asset whose file the script's arguments name, or the only one.
def target(output=None, id=None):
    targets = _targets()
    if output is not None or id is not None:
        _PICKED[:] = [next((entry for file, entry in targets.items() if (id is not None and entry.get("id") == id) or (output is not None and _same_file(file, output))), None)]
    if _PICKED:
        return _PICKED[0]
    args = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    named = [entry for file, entry in targets.items() if any(_same_file(file, arg) for arg in args)]
    return named[0] if len(named) == 1 else next(iter(targets.values())) if len(targets) == 1 else None


# The segments a round part of radius meters gets from asset (the target by default): one per 4 px
# of its circumference as the target's view sees it, 6 to 48 (src/assets.js segmentsFor, its twin).
# None without a target.
def segments(radius, asset=None):
    chosen = asset if asset is not None else target()
    if not chosen:
        return None
    # floor(x + 0.5) is JavaScript's Math.round; Python's round() rounds halves to even.
    return min(48, max(6, math.floor(2 * math.pi * radius * chosen["ppm"] / 4 + 0.5)))


# A capped cylinder from p1 to p2, its origin at the middle.
def tube(p1, p2, radius, segments=None, name="Tube"):
    return cone(p1, p2, radius, radius, segments, name)


# A capped cone from p1 (radius1) to p2 (radius2; 0 ends in a point), its origin at the middle.
def cone(p1, p2, radius1, radius2=0.0, segments=None, name="Cone"):
    start, end = Vector(p1), Vector(p2)
    if (end - start).length < 1e-6:
        raise ValueError(f"{name} needs two different points")
    mesh = _uv_bmesh()
    bmesh.ops.create_cone(mesh, cap_ends=True, segments=_sized(name, max(radius1, radius2), segments, 16), radius1=radius1, radius2=radius2, depth=(end - start).length,
                          matrix=UP.rotation_difference(end - start).to_matrix().to_4x4(), calc_uvs=True)
    return _mesh_object(name, mesh, (start + end) / 2)


# A box of size (x, y, z), or a cube of that side, centered at center, its origin there; bevel rounds
# its edges to that width with a Bevel modifier (export_glb applies it), unless a target's view
# cannot see it (narrower than its feature_m).
def box(size, center=(0, 0, 0), bevel=0.0, name="Box"):
    sides = (size,) * 3 if isinstance(size, (int, float)) else tuple(size)
    mesh = _uv_bmesh()
    bmesh.ops.create_cube(mesh, size=1.0, matrix=Matrix.Diagonal((*sides, 1.0)), calc_uvs=True)
    item = _mesh_object(name, mesh, center)
    chosen = target()
    if bevel > 0 and chosen and bevel < chosen["feature_m"]:
        _NOTES.append(f"{name}: bevel {bevel:g} m skipped, under the {chosen['feature_m']:.3g} m the view can show")
        return item
    if bevel > 0:
        modifier = item.modifiers.new("Bevel", "BEVEL")
        modifier.width, modifier.segments, modifier.limit_method = bevel, 3, "ANGLE"
    return item


# A run of recessed panels facing -Y. Share boundaries and material slots across
# cells so the number of draw calls need not grow with the number of repeats.
def panel_grid(size, columns, rows, frame, recess, rim, panels, center=(0, 0, 0), angle=0, name="Panels"):
    width, depth, height = size
    if not all(isinstance(count, int) and count > 0 for count in (columns, rows)) or columns * rows > 10000:
        raise ValueError("panel_grid needs positive integer counts and at most 10000 cells")
    dx, dz = width / columns, height / rows
    if not (0 < frame * 2 < min(dx, dz) and 0 <= recess < depth):
        raise ValueError("panel_grid needs room for a panel inside each frame and a back behind the recess")
    faces = list(panels) if isinstance(panels, (list, tuple)) else [panels]
    if len(faces) not in (1, columns * rows):
        raise ValueError("panels takes one material or one per cell, left to right from the bottom row")
    slots = list(dict.fromkeys([rim, *faces]))
    indices = {material: i for i, material in enumerate(slots)}
    mesh = _uv_bmesh()
    uv = mesh.loops.layers.uv.active
    rotation = Matrix.Rotation(math.radians(angle), 3, "Z")
    def point(x, y, z):
        return mesh.verts.new(rotation @ Vector((x - width / 2, y - depth / 2, z - height / 2)))
    def quad(vertices, slot=0):
        face = mesh.faces.new(vertices)
        face.material_index = slot
        for loop, coord in zip(face.loops, [(0, 0), (1, 0), (1, 1), (0, 1)]):
            loop[uv].uv = coord
    def bridge(outer, inner):
        for i in range(4):
            quad([outer[i-1], outer[i], inner[i], inner[i-1]])
    grids = [[[point(i * dx, y, j * dz) for i in range(columns + 1)] for j in range(rows + 1)] for y in (0, depth)]
    for j in range(rows):
        for i in range(columns):
            outer, back = [[g[j][i], g[j][i+1], g[j+1][i+1], g[j+1][i]] for g in grids]
            quad(back[::-1])
            for side, edge in enumerate((j == 0, i == columns-1, j == rows-1, i == 0)):
                if edge:
                    k = (side + 1) % 4
                    quad([outer[k], outer[side], back[side], back[k]])
            previous = outer
            for y in ([0, recess] if recess else [0]):
                inset = [point(i * dx + x, y, j * dz + z) for x, z in
                         [(frame, frame), (dx-frame, frame), (dx-frame, dz-frame), (frame, dz-frame)]]
                bridge(previous, inset)
                previous = inset
            quad(previous, indices[faces[(j * columns + i) % len(faces)]])
    item = _mesh_object(name, mesh, center)
    for material in slots:
        item.data.materials.append(material)
    return item


# A UV sphere; without a target, 32 segments and 16 rings unless given.
def sphere(radius, center=(0, 0, 0), segments=None, rings=None, name="Sphere"):
    count = _sized(name, radius, segments, 32)
    mesh = _uv_bmesh()
    bmesh.ops.create_uvsphere(mesh, u_segments=count, v_segments=rings if rings is not None else 16 if target() is None else max(3, count // 2), radius=radius, calc_uvs=True)
    return _mesh_object(name, mesh, center)


# A solid of revolution: profile is (r, z) points, revolved about the axis through center ("Z", or
# "X" or "Y" with z running along it), its origin at center. A point with r = 0 closes that end to
# a point; an end with r > 0 gets a flat cap. Fuselages, wheels, bottles, nose cones. Without a
# target, 32 segments unless given.
def lathe(profile, segments=None, center=(0, 0, 0), axis="Z", name="Lathe"):
    points = [(max(0.0, float(r)), float(z)) for r, z in profile]
    points = [point for index, point in enumerate(points) if index == 0 or point != points[index - 1]]
    if len(points) < 2 or axis not in AXES:
        raise ValueError(f"{name} needs two or more (r, z) points and an axis of X, Y or Z")
    count = _sized(name, max(r for r, z in points), segments, 32)
    turn = [(math.cos(2 * math.pi * step / count), math.sin(2 * math.pi * step / count)) for step in range(count)]
    rings = [[(r * x, r * y, z) for x, y in turn] if r > 1e-9 else [(0.0, 0.0, z)] for r, z in points]
    return _skin(name, rings, AXES[axis], center)
# A solid skinned through closed cross-sections (each a list of 3D points, all of the same count and
# winding; a one-point section closes an end to a point), its ends capped, its origin at its center.
def loft(sections, name="Loft"):
    item = _skin(name, sections, Matrix.Identity(4), (0, 0, 0))
    set_origin(item, "center")
    return item


# A capped tube through an open 3D path. Cubic interpolation rounds handles, pipes and
# tapered limbs. Transport the cross section along the curve so it stays aligned through
# inflections and vertical tangents. Like loft, this leaves UVs to bake_pbr.
def sweep(points, radius, segments=None, steps=4, name="Sweep"):
    path = [Vector(p) for p in points]
    radii = [radius] * len(path) if isinstance(radius, (float, int)) else list(radius)
    if len(path) < 2 or any(len(p) != 3 or not all(map(math.isfinite, p)) for p in path):
        raise ValueError(f"{name} needs at least two 3D points")
    if len(radii) != len(path) or not all(math.isfinite(r) and r > 0 for r in radii):
        raise ValueError(f"{name} needs a positive radius or one positive radius per point")
    count = _sized(name, max(radii), segments, 12)
    if not isinstance(count, int) or count < 3 or not isinstance(steps, int) or steps < 1:
        raise ValueError(f"{name} needs at least 3 segments and 1 step per span")
    edges = [b - a for a, b in zip(path, path[1:])]
    if any(edge.length < 1e-6 for edge in edges):
        raise ValueError(f"{name} needs distinct consecutive points")
    directions = [edge.normalized() for edge in edges]
    tangents = [directions[0]] + [(a + b).normalized() for a, b in zip(directions, directions[1:])] + [directions[-1]]
    if any(t.length < 0.5 for t in tangents):
        raise ValueError(f"{name} cannot double back at a point")
    circle = [(math.cos(math.tau * k / count), math.sin(math.tau * k / count)) for k in range(count)]
    rings = []
    previous = tangents[0]
    side = previous.orthogonal().normalized()
    for i, edge in enumerate(edges):
        # Hermite tangents scaled to this span avoid overshoot beside a much shorter span.
        a, b = tangents[i] * edge.length, tangents[i + 1] * edge.length
        for k in range(steps + (i == len(edges) - 1)):
            t = k / steps
            center = path[i] + edge * (t*t*(3 - 2*t)) + a * (t*(1 - t)**2) - b * (t*t*(1 - t))
            tangent = (edge * (6*t*(1 - t)) + a * (1 - 4*t + 3*t*t) + b * (3*t*t - 2*t)).normalized()
            side = previous.rotation_difference(tangent) @ side
            up = tangent.cross(side).normalized()
            side = up.cross(tangent)
            r = radii[i] * (1 - t) + radii[i + 1] * t
            rings.append([center + r * (side * x + up * y) for x, y in circle])
            previous = tangent
    return smooth_by_angle(loft(rings, name=name), 60)


# A wing of NACA 00xx section (thickness_ratio of the chord), chord along Y with the leading edge to
# the front (-Y), thickness along Z: span tip to tip along X through center as one closed piece, or
# with mirrored=False one panel from center out to +X (turn it for a fin). sweep moves the tips'
# leading edge back and dihedral raises the tips, both in degrees. Its origin is center, the middle
# of the root chord. segments is the stations along each surface: 12 without a target, else one per
# 4 px of the wider chord as the target's view sees it.
def wing(span, root_chord, tip_chord, thickness_ratio=0.12, sweep=0.0, dihedral=0.0, center=(0, 0, 0), mirrored=True, segments=None, name="Wing"):
    reach = span / 2 if mirrored else span
    count = _sized(name, max(root_chord, tip_chord) / (2 * math.pi), segments, 12)
    along = [(1 - math.cos(math.pi * step / count)) / 2 for step in range(count + 1)]
    half = [5 * thickness_ratio * (0.2969 * math.sqrt(t) - 0.1260 * t - 0.3516 * t ** 2 + 0.2843 * t ** 3 - 0.1036 * t ** 4) for t in along]
    # Upper surface from the leading edge back, then the lower one forward: the edges are shared points.
    airfoil = list(zip(along, half)) + [(t, -h) for t, h in zip(along[-2:0:-1], half[-2:0:-1])]

    def section(x):
        chord = root_chord + (tip_chord - root_chord) * abs(x) / reach
        lead = -root_chord / 2 + abs(x) * math.tan(math.radians(sweep))
        lift = abs(x) * math.tan(math.radians(dihedral))
        return [(x, lead + t * chord, lift + h * chord) for t, h in airfoil]

    stations = [-reach, 0.0, reach] if mirrored else [0.0, reach]
    return _skin(name, [section(x) for x in stations], Matrix.Identity(4), center)


# A Principled BSDF material. Colors are linear RGB(A), as Blender's inputs take them, or "#rrggbb"
# as a color picker shows it (sRGB); emission glows that color at emission_strength; alpha below 1
# is blended.
def pbr_material(name, base_color, metallic=0.0, roughness=0.5, emission=None, emission_strength=1.0, alpha=1.0):
    material = bpy.data.materials.new(name)
    shader = _principled(material)
    shader.inputs["Base Color"].default_value = _color(base_color)
    shader.inputs["Metallic"].default_value = metallic
    shader.inputs["Roughness"].default_value = roughness
    shader.inputs["Alpha"].default_value = alpha
    if emission is not None:
        shader.inputs["Emission Color"].default_value = _color(emission)
        shader.inputs["Emission Strength"].default_value = emission_strength
    if alpha < 1:
        material.surface_render_method = "BLENDED"
    return material


# The material on every face of each object, as its only slot.
def assign(objs, material):
    for item in _listed(objs):
        item.data.materials.clear()
        item.data.materials.append(material)
        item.data.polygons.foreach_set("material_index", [0] * len(item.data.polygons))
    return objs


# Smooth shading with edges sharper than degrees kept sharp (Blender 4.1+, no auto smooth).
def smooth_by_angle(objs, degrees=30):
    for item in _listed(objs):
        item.data.shade_smooth()
        item.data.set_sharp_from_angle(angle=math.radians(degrees))
    return objs


# Each object's rotation and scale (and with location=True its location) moved into its mesh, so
# three.js turns and scales the part about the model's axes; children stay where they are.
def apply_transforms(objs, location=False):
    for item in _listed(objs):
        _own_data(item)
        kept = Matrix.Identity(4) if location else Matrix.Translation(item.matrix_basis.translation)
        applied = kept.inverted() @ item.matrix_basis
        item.data.transform(applied)
        for child in item.children:
            child.matrix_parent_inverse = applied @ child.matrix_parent_inverse
        item.matrix_basis = kept
    return objs


# Each object's origin moved to where, its mesh staying in place: "center" of its bounds, "base" (the
# middle of its lowest Z, where it stands) or a world point (a hinge, an axle).
def set_origin(objs, where="center"):
    for item in _listed(objs):
        if where not in ("center", "base") and (isinstance(where, str) or len(where) != 3):
            raise ValueError("set_origin takes 'center', 'base' or a point (x, y, z)")
        _own_data(item)
        low, high = bounds([item])
        target = (low + high) / 2 if where == "center" else Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, low.z)) if where == "base" else Vector(where)
        local = item.matrix_world.inverted() @ target
        item.data.transform(Matrix.Translation(-local))
        for child in item.children:
            child.matrix_parent_inverse = Matrix.Translation(-local) @ child.matrix_parent_inverse
        item.matrix_world = item.matrix_world @ Matrix.Translation(local)
    return objs


# One object named name from objs, their modifiers applied and transforms baked in, each face keeping
# its material; its origin is the world origin. The parts are removed. Bake before joining, so each
# part's UVs keep their own images.
def join(objs, name="Joined"):
    items = _listed(objs)
    merged, materials = _merged(items)
    for item in items:
        bpy.data.objects.remove(item)
    joined = _mesh_object(name, merged, (0, 0, 0))
    for material in materials:
        joined.data.materials.append(material)
    return joined


# The object's mirror image across the model's center plane (world X = 0) added to its own mesh:
# the left wheel makes the right one. Faces lying on the plane (a half's cut face) are dropped and
# the halves welded there, so a half built up to X = 0 becomes one closed part.
def mirror_x(obj, weld=0.0001):
    bpy.context.view_layer.update()
    _own_data(obj)
    world = obj.matrix_world.copy()
    on_plane = lambda vert: abs((world @ vert.co).x) <= weld
    mesh = bmesh.new()
    mesh.from_mesh(obj.data)
    bmesh.ops.delete(mesh, geom=[face for face in mesh.faces if all(on_plane(vert) for vert in face.verts)], context="FACES_ONLY")
    copied = bmesh.ops.duplicate(mesh, geom=mesh.verts[:] + mesh.edges[:] + mesh.faces[:])["geom"]
    bmesh.ops.transform(mesh, matrix=world.inverted() @ Matrix.Scale(-1, 4, (1, 0, 0)) @ world, verts=[item for item in copied if isinstance(item, bmesh.types.BMVert)])
    bmesh.ops.reverse_faces(mesh, faces=[item for item in copied if isinstance(item, bmesh.types.BMFace)])
    bmesh.ops.remove_doubles(mesh, verts=[vert for vert in mesh.verts if on_plane(vert)], dist=weld)
    mesh.to_mesh(obj.data)
    mesh.free()
    obj.data.validate()
    return obj


# A smart UV projection of the object's mesh, for image textures and baking; several objects are
# packed into one UV square together, as an atlas they share. They are left selected.
def unwrap(objs, margin=0.02):
    items = _listed(objs)
    # Edit mode takes in every selected object, whatever the override names: another part still
    # selected would be projected too, under an image already painted through its UVs.
    _select(items)
    bpy.context.view_layer.objects.active = items[0]
    with bpy.context.temp_override(active_object=items[0], object=items[0], selected_objects=items, selected_editable_objects=items):
        bpy.ops.object.mode_set(mode="EDIT")
        bpy.ops.mesh.select_all(action="SELECT")
        bpy.ops.uv.smart_project(island_margin=margin)
        bpy.ops.object.mode_set(mode="OBJECT")
    return objs


# Text painted into the object's base color image, never modelled: words height meters tall,
# centered at `at` (a world point on its surface), facing out along normal (the surface's own there
# by default), upright toward up (world Z, or +Y on a face that looks up or down), in color (as
# pbr_material takes it). The object first gets a base color image of its look when it has none
# (bake_pbr, at the target's atlas size or 1024 px). font is a .ttf or .otf file, else Blender's own.
# Returns the object. nb.text(body, "G-EBKY", at=(-0.31, 0.5, 1.1), height=0.25)
def text(obj, words, at, height=0.1, color="#ffffff", normal=None, up=None, font=None):
    face = blf.load(font) if font else 0
    if face < 0:
        raise ValueError(f"text could not load the font {font}")
    shade = _srgb(color)

    def draw(tall):
        size = max(4, round(tall / 0.72))
        blf.size(face, size)
        width = blf.dimensions(face, words)[0]
        canvas = imbuf.new((int(width + size), size * 2))
        with blf.bind_imbuf(face, canvas):
            blf.color(face, 1, 1, 1, 1)
            blf.position(face, size / 2, size / 2, 0)
            blf.draw_buffer(face, words)
        with canvas.with_buffer() as pixels:
            alpha = numpy.array(pixels)[..., 3].astype(numpy.float32) / 255
        canvas.free()
        rows, columns = numpy.nonzero(alpha.any(axis=1))[0], numpy.nonzero(alpha.any(axis=0))[0]
        if not len(rows):
            raise ValueError(f"text {words!r} draws nothing")
        alpha = alpha[rows[0]:rows[-1] + 1, columns[0]:columns[-1] + 1]
        return numpy.dstack([alpha * channel for channel in shade] + [alpha])

    probe = draw(64)
    return _paint(obj, at, (height * probe.shape[1] / probe.shape[0], height), normal, up, draw)


# An image (a file, or a Blender image) or a color painted into the object's base color image like
# text: size meters wide, or (width, height), an image keeping its aspect by default; disc=True
# paints the ellipse inside that box (a roundel, a light, a rivet head). Returns the object.
# nb.decal(wing, "#c8102e", at=(1.6, 0, 1.03), size=0.6, disc=True)
def decal(obj, image_or_color, at, size=0.2, normal=None, up=None, disc=False):
    picture = image_or_color if isinstance(image_or_color, bpy.types.Image) else None
    if isinstance(image_or_color, str) and not image_or_color.startswith("#"):
        picture = bpy.data.images.load(os.path.abspath(image_or_color), check_existing=True)
    shade = None if picture else _srgb(image_or_color)
    across = (size, size * picture.size[1] / max(1, picture.size[0]) if picture else size) if isinstance(size, (int, float)) else tuple(size)

    def draw(tall):
        wide = max(1, round(tall * across[0] / across[1]))
        if picture:
            copy = picture.copy()
            copy.scale(wide, tall)
            pixels = numpy.empty(wide * tall * 4, dtype=numpy.float32)
            copy.pixels.foreach_get(pixels)
            bpy.data.images.remove(copy)
            colors = pixels.reshape(tall, wide, 4)
        else:
            colors = numpy.broadcast_to(numpy.array([*shade, 1.0], dtype=numpy.float32), (tall, wide, 4)).copy()
        if disc:
            ys, xs = numpy.mgrid[0:tall, 0:wide]
            reach = numpy.hypot((xs + 0.5) / wide * 2 - 1, (ys + 0.5) / tall * 2 - 1)
            colors[..., 3] *= numpy.clip((1 - reach) * min(wide, tall) / 2 + 0.5, 0, 1)
        colors[..., :3] *= colors[..., 3:]
        return colors

    return _paint(obj, at, across, normal, up, draw)


# Each object's look baked into size px images, since glTF keeps only image textures: base_color,
# roughness and metallic as their Principled BSDF inputs compute them (procedural nodes included),
# through an emission pass; normal from the shading normal (bump and normal-map nodes). Each
# Principled BSDF is then wired to its images, so export_glb carries them. It sets up the bake
# itself: Cycles, a smart UV projection for an object without UVs, an object's own copy of a shared
# material, the objects selected and one active, a new active Image Texture node per material,
# Non-Color images but base color, and a margin (size / 64 px by default). Bake before join.
# size="auto" with a target bakes the asset's atlas instead (_bake_atlas), and without one is 1024.
# Returns {material name: {map: image}}.
def bake_pbr(objs, size="auto", maps=None, margin=None):
    items = [item for item in _listed(objs) if item.type == "MESH"]
    asked = maps if maps is not None else ("base_color", "normal", "roughness")
    unknown = [name for name in asked if name not in BAKED]
    bare = [item.name for item in items if not item.material_slots or not all(slot.material for slot in item.material_slots)]
    if unknown or bare or not items:
        raise ValueError(f"bake_pbr bakes {', '.join(BAKED)} of mesh objects that each have a material in every slot"
                         f"{f'; not {unknown}' if unknown else ''}{f'; assign a material to {bare}' if bare else ''}")
    chosen = target()
    if size == "auto" and chosen:
        return _bake_atlas(items, chosen, maps if maps is not None else CHANNELS, margin)
    size = 1024 if size == "auto" else size
    remapped = {}
    for item in items:
        for slot in item.material_slots:
            if slot.material.users > 1:
                slot.material = _copy(slot.material, f"{slot.material.name} {item.name}")
        layer = next((layer for layer in item.data.uv_layers if layer.active_render), None)
        if layer is None:
            unwrap(item)
        elif _missing_uv_faces(item.data, layer):
            # Joining a mapped primitive to a loft or lathe fills the latter's loops with (0,0).
            # Bake into a fresh projection. Existing textures still read their original UVs.
            _own_data(item)
            for slot in item.material_slots:
                _pin_uvs(slot.material, item)
            layers = item.data.uv_layers
            layers.active = layers.new(name="Bake")
            layers.active.active_render = True
            unwrap(item)
            for slot in item.material_slots:
                remapped[slot.material] = layers.active.name
    _select(items)
    bpy.context.view_layer.objects.active = items[0]
    materials = list(dict.fromkeys(slot.material for item in items for slot in item.material_slots))
    shaders = {material: _principled(material) for material in materials}
    pad = margin if margin is not None else max(2, size // 64)

    def image_of(material, name):
        image = bpy.data.images.new(f"{material.name} {name.replace('_', ' ')}", size, size)
        if name != "base_color":
            image.colorspace_settings.name = "Non-Color"
        # Its UVs are this object's alone, so nb.text and nb.decal may paint into it.
        image["nurelcode"] = "bake"
        return image

    baked = _bake_once(lambda: {name: _bake_channel(materials, shaders, name, lambda material: image_of(material, name), pad) for name in asked})
    for material in materials:
        tree, shader = material.node_tree, shaders[material]
        # A later join can change which UV layer is active. Keep the bake on its own layer.
        if material in remapped:
            uv = tree.nodes.new("ShaderNodeUVMap")
            uv.uv_map = remapped[material]
        for name in asked:
            node = baked[name][material]
            node.image.pack()
            if material in remapped:
                tree.links.new(uv.outputs["UV"], node.inputs["Vector"])
            if name == "normal":
                mapper = tree.nodes.new("ShaderNodeNormalMap")
                mapper.uv_map = remapped.get(material, "")
                tree.links.new(node.outputs["Color"], mapper.inputs["Color"])
                tree.links.new(mapper.outputs["Normal"], shader.inputs["Normal"])
            else:
                tree.links.new(node.outputs["Color"], shader.inputs[BAKED[name]])
    _claim_names([(baked[name][material].image, f"{material.name} {name.replace('_', ' ')}") for material in materials for name in asked])
    return {material.name: {name: baked[name][material].image for name in asked} for material in materials}


# Blender stores each polygon's loops contiguously. A whole face at the UV origin
# has no texel to bake into. A single corner there is normal.
def _missing_uv_faces(mesh, layer):
    if not mesh.polygons:
        return False
    uv = numpy.empty((len(mesh.loops), 2), dtype=numpy.float32)
    layer.data.foreach_get("uv", uv.ravel())
    starts = numpy.empty(len(mesh.polygons), dtype=numpy.int32)
    mesh.polygons.foreach_get("loop_start", starts)
    return numpy.logical_and.reduceat((uv == 0).all(axis=1), starts).any()


# bake_pbr(size="auto") for an asset with a target: only the channels that vary on some material (a
# Principled BSDF input fed by nodes), up to the target's map count, each baked into one image at the
# target's atlas size that every baked part shares through one "Atlas" UV map unwrapped across them
# all; colour and data maps stay separate images. Parts whose materials are all flat keep their
# factors and bake nothing. Alpha-blended and tiling materials keep their own look: their faces bake
# into a scratch image that is dropped. Returns {material name: {map: image}} of the baked materials.
def _bake_atlas(items, chosen, maps, margin):
    wanted = [name for name in CHANNELS if name in maps]
    kept = {slot.material for item in items for slot in item.material_slots if _blended(slot.material) or _tiling(slot.material, item)}
    varying = {slot.material: [name for name in wanted if _principled(slot.material).inputs[BAKED[name]].is_linked] for item in items for slot in item.material_slots if slot.material not in kept}
    channels = [name for name in wanted if any(name in names for names in varying.values())]
    channels = channels[:max(0, chosen["maps"])] if isinstance(chosen.get("maps"), int) else channels
    baked = [item for item in items if any(set(varying.get(slot.material, ())) & set(channels) for slot in item.material_slots)]
    if not baked:
        _NOTES.append("bake_pbr: no channel varies, so nothing was baked; flat colors export as factors")
        return {}
    for item in baked:
        if not item.data.uv_layers:
            unwrap(item)
    # A material that parts outside the atlas also use gets a copy for the parts in it.
    outside = [item for item in bpy.data.objects if item.type == "MESH" and item not in baked]
    for material in {slot.material for item in baked for slot in item.material_slots} - kept:
        if any(slot.material == material for item in outside for slot in item.material_slots):
            copy = _copy(material, f"{material.name} {chosen['id']}")
            for slot in (slot for item in baked for slot in item.material_slots if slot.material == material):
                slot.material = copy
    materials = list(dict.fromkeys(slot.material for item in baked for slot in item.material_slots))
    for material in materials:
        _pin_uvs(material, next(item for item in baked if any(slot.material == material for slot in item.material_slots)))
    # Bakes write through the render UV map: Atlas is both it and the one unwrapped.
    for item in baked:
        item.data.uv_layers.active = item.data.uv_layers.get("Atlas") or item.data.uv_layers.new(name="Atlas")
        item.data.uv_layers.active.active_render = True
    size = chosen["atlas"]
    pad = margin if margin is not None else max(2, size // 64)
    unwrap(baked, margin=pad / size)
    _select(baked)
    bpy.context.view_layer.objects.active = baked[0]
    shaders = {material: _principled(material) for material in materials if material not in kept}
    scratch = bpy.data.images.new("nurel_bpy scratch", 8, 8)
    images = {}
    for name in channels:
        image = images[name] = bpy.data.images.new(f"{chosen['id']} {name.replace('_', ' ')}", size, size)
        if name != "base_color":
            image.colorspace_settings.name = "Non-Color"
        image["nurelcode"] = "atlas"
    nodes = _bake_once(lambda: {name: _bake_channel(materials, shaders, name, lambda material: images[name] if material in shaders else scratch, pad) for name in channels})
    for material in materials:
        tree = material.node_tree
        if material not in shaders:
            for by_material in nodes.values():
                tree.nodes.remove(by_material[material])
            continue
        uv = tree.nodes.new("ShaderNodeUVMap")
        uv.uv_map = "Atlas"
        for name in channels:
            node = nodes[name][material]
            tree.links.new(uv.outputs["UV"], node.inputs["Vector"])
            if name == "normal":
                mapper = tree.nodes.new("ShaderNodeNormalMap")
                mapper.uv_map = "Atlas"
                tree.links.new(node.outputs["Color"], mapper.inputs["Color"])
                tree.links.new(mapper.outputs["Normal"], shaders[material].inputs["Normal"])
            else:
                tree.links.new(node.outputs["Color"], shaders[material].inputs[BAKED[name]])
    bpy.data.images.remove(scratch)
    for image in images.values():
        image.pack()
    # Another UV map than Atlas stays only while a kept material reads it.
    for item in baked:
        layers = item.data.uv_layers
        read = {node.uv_map for slot in item.material_slots for node in _upstream(slot.material) if node.type == "UVMAP"}
        for name in [layer.name for layer in layers if layer.name != "Atlas" and layer.name not in read]:
            layers.remove(layers[name])
    # The copies painting made (one per part) look alike once they read the same atlas: one is kept.
    looks = {}
    for material in sorted(shaders, key=lambda material: material.name):
        same = looks.setdefault(_look(material, shaders[material]), material)
        if same is not material:
            material.user_remap(same)
            bpy.data.materials.remove(material)
    _claim_names([(image, f"{chosen['id']} {name.replace('_', ' ')}") for name, image in images.items()])
    return {material.name: dict(images) for material in looks.values()}


# A glTF 2.0 binary file of the scene, or of objects only, as three.js takes it: +Y up, modifiers
# applied, images as they are (PNG stays PNG), its materials and images under their own names, not
# Blender's .001 copies (_own_names, each change printed). For a file the task has a target for,
# _export_asset.
def export_glb(path, objects=None, *, clip=None):
    file = os.path.abspath(path)
    os.makedirs(os.path.dirname(file), exist_ok=True)
    items = _listed(objects) if objects is not None else list(bpy.context.scene.objects)
    # Blender can export animation weights without their morph targets when it
    # evaluates a modifier on a keyed mesh. The resulting GLB fails on import.
    for item in items:
        if item.type == "MESH" and item.data.shape_keys:
            for modifier in item.modifiers:
                if modifier.type != "ARMATURE" and modifier.show_viewport:
                    raise ValueError(f"{item.name}: apply {modifier.name} before adding shape keys. "
                                     "Otherwise glTF export can discard the morph targets.")
    for line in _own_names(items, rename=True):
        print(f"export_glb: {line}")
    asset = next((entry for name, entry in _targets().items() if _same_file(name, file)), None)
    if asset:
        return _export_asset(file, items, asset, clip)
    if objects is not None:
        _select(items)
    _write_glb(file, objects is not None, clip)
    return file


def _write_glb(file, selected, clip, webp=False):
    options = dict(filepath=file, export_format="GLB", export_yup=True, export_apply=True, use_selection=selected)
    if webp:
        options.update(export_image_format="WEBP", export_image_quality=100)
    if clip is None:
        bpy.ops.export_scene.gltf(**options)
        return
    if not isinstance(clip, str) or not clip.strip() or len(clip.encode()) > 63:
        raise ValueError("clip needs a nonempty animation name up to 63 UTF-8 bytes")
    # SCENE samples the whole timeline into a single clip, named after the scene.
    # Separate actions on props, skeletons and shape keys then play together in the engine.
    scene = bpy.context.scene
    name = scene.name
    frame, subframe = scene.frame_current, scene.frame_subframe
    try:
        scene.name = clip
        if scene.name != clip:
            raise ValueError(f"Blender could not use {clip!r} as the scene name. Choose a unique clip name.")
        bpy.ops.export_scene.gltf(**options, export_animation_mode="SCENE", export_anim_scene_split_object=False,
                                  export_frame_range=True, export_anim_slide_to_zero=True)
    finally:
        scene.name = name
        scene.frame_set(frame, subframe=subframe)


# export_glb of an asset with a target: its static parts joined into one mesh per culling group (one
# primitive per material), what moves kept apart, repeated parts sharing one mesh, images as WebP
# where the app reads it (colour lossy, data maps lossless), and its provenance record beside it,
# <file>.asset.json. The scene is left as it was.
def _export_asset(file, items, asset, clip):
    groups = _export_groups(items, asset)
    restore, made, transforms, swapped = [], [], [], []
    # The scene is put back however the export ends: a join or the exporter that fails leaves no
    # renamed part, shared mesh, joined object or WebP copy behind.
    try:
        for group in [group for group in groups if len(group) > 1]:
            name = group[0].name
            for item in group:
                restore.append((item, item.name, item.data))
                item.name = f"{item.name} (joined)"
            merged, materials = _merged(group)
            joined = _mesh_object(name, merged, (0, 0, 0))
            for material in materials:
                joined.data.materials.append(material)
            made.append(joined)
            transforms.append(f"joined {len(group)} static parts into {name}: {', '.join(item.name.removesuffix(' (joined)') for item in group[1:6])}{', ...' if len(group) > 6 else ''}")
        singles = [group[0] for group in groups if len(group) == 1]
        first = {}
        for item in [item for item in singles if not item.modifiers and not item.vertex_groups and not item.data.shape_keys]:
            same = first.setdefault(_geometry_key(item), item)
            if same is not item and same.data is not item.data:
                restore.append((item, item.name, item.data))
                item.data = same.data
                transforms.append(f"{item.name} shares {same.name}'s mesh")
        exported = made + singles + [item for item in items if item.type != "MESH"]
        names = {item.name for item in exported}
        webp = _reads_webp(file)
        with tempfile.TemporaryDirectory() as folder:
            swapped.extend(_webp_images(exported, folder) if webp else [])
            _select(exported)
            # Images the exporter encodes itself (a metallic-roughness pair it packs) are data: lossless.
            _write_glb(file, True, clip, webp)
    finally:
        for copy, image, name in swapped:
            copy.user_remap(image)
            bpy.data.images.remove(copy)
            image.name = name
        for joined in made:
            mesh = joined.data
            bpy.data.objects.remove(joined)
            bpy.data.meshes.remove(mesh)
        for item, name, data in restore:
            item.name, item.data = name, data
    record = {"version": 1, "id": asset["id"], "route": "build", "transforms": transforms + ([f"{len(swapped)} images as WebP"] if swapped else []),
              "parts": {mover["name"]: mover["name"] for mover in asset.get("movers", []) if mover["name"] in names}, "tool": f"nurelcode/{_version()}",
              "at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")}
    with open(f"{file}.asset.json", "w", encoding="utf-8") as handle:
        handle.write(json.dumps(record, indent=2) + "\n")
    return file


# Prints each part's size as NurelCode's inspection of the export names it (width along X, height
# along Z, length along Y: glTF's x, y and z), the parts it touches, a rotation or scale it keeps,
# then the model's size and the parts that touch nothing joined to its main body (the inspection
# warns of those), the .001 copies of material and image names export_glb would normalize or keep
# (_own_names); with a target, its use of it (_report_use). Returns the parts as dicts: name,
# size (width, height, length), touches, apart.
def report(objs=None):
    items = [item for item in (_listed(objs) if objs is not None else bpy.context.scene.objects) if item.type == "MESH"]
    if not items:
        print("report: no mesh objects")
        return []
    boxes = [bounds([item]) for item in items]
    low, high = numpy.array([list(box[0]) for box in boxes]), numpy.array([list(box[1]) for box in boxes])
    reach, loose = _reach(low, high), apart(low, high)
    parts = []
    for index, item in enumerate(items):
        size = high[index] - low[index]
        near = [items[other].name for other in _touching(low, high, index, reach) if other != index]
        kept = max(abs(value) for row in item.matrix_basis.to_3x3() - Matrix.Identity(3) for value in row) > 1e-6
        parts.append({"name": item.name, "size": tuple(round(float(size[axis]), 4) for axis in (0, 2, 1)), "touches": near, "apart": index in loose})
        print(f"{item.name}: {_extent(size)}, touches {', '.join(near[:6]) + (', ...' if len(near) > 6 else '') if near else 'nothing'}"
              f"{'; apart from the main body' if index in loose else ''}{'; keeps a rotation or scale (apply_transforms)' if kept else ''}")
    whole = high.max(axis=0) - low.min(axis=0)
    print(f"model: {_extent(whole)}, {len(items)} parts, {f'{len(loose)} apart from the main body: ' + ', '.join(items[index].name for index in loose) if loose else 'all joined'}")
    for line in _own_names(items):
        print(line)
    chosen = target()
    if chosen:
        _report_use(items, (high - low).max(axis=1), chosen)
    return parts


# report()'s lines for a target: the parts' use of it (triangles as they render, the primitives
# export_glb would send, decoded texture, atlas), the five heaviest parts, parts smaller than the
# view can show, what the helpers did differently for it, and movers no part is named for.
def _report_use(items, sides, asset):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    counts = []
    for item in items:
        evaluated = item.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        mesh.calc_loop_triangles()
        counts.append(len(mesh.loop_triangles))
        evaluated.to_mesh_clear()
    total = sum(counts)
    primitives = sum(max(1, len({slot.material for item in group for slot in item.material_slots})) for group in _export_groups(items, asset))
    images = {node.image for item in items for slot in item.material_slots for node in _upstream(slot.material) if node.type == "TEX_IMAGE" and node.image}
    decoded = sum(image.size[0] * image.size[1] * 4 * 4 / 3 for image in images) / 1024 / 1024
    movers = [mover["name"] for mover in asset.get("movers", [])]
    print(f"target {asset['id']} ({asset['role']}, {asset['size_m']:g} m, seen from {asset['distance_m']:g} m): {total:,} triangles, aim {asset['tris']:,} "
          f"(ceiling {asset['ceiling']['tris']:,}); {primitives} primitives once exported, aim {asset['prims']} with {len(movers)} movers; "
          f"{decoded:.1f} MB decoded texture, aim {asset['decodedMB']:g}; atlas {asset['atlas']} px"
          f"{f', largest image {max(max(image.size) for image in images)} px' if images else ''}")
    heaviest = sorted(zip(items, counts), key=lambda pair: -pair[1])[:5]
    print("heaviest: " + ", ".join(f"{item.name} {count:,} ({count * 100 // max(total, 1)}%)" for item, count in heaviest))
    small = [item.name for item, side in zip(items, sides) if side < asset["feature_m"]]
    if small:
        print(f"{len(small)} part{'' if len(small) == 1 else 's'} under the {asset['feature_m']:.3g} m the view can show: {', '.join(small[:8])}{', ...' if len(small) > 8 else ''}; paint them (nb.text, nb.decal) or drop them")
    missing = [name for name in movers if not bpy.data.objects.get(name)]
    if missing:
        print(f"no part is named for the movers {', '.join(missing)}")
    for note in dict.fromkeys(_NOTES):
        print(note)


# Prints (and returns) what thing has, as this Blender describes it, so no name is guessed: a node's
# inputs and outputs by index, name and type and its settings ("ShaderNodeBsdfPrincipled",
# "GeometryNodeMeshCone", or a node), an operator's keywords (bpy.ops.export_scene.gltf or
# "export_scene.gltf"), or a type's properties ("Mesh", bpy.types.Object, or any Blender value).
def api(thing):
    if isinstance(thing, str) and "." in thing:
        group, name = thing.split(".", 1)
        thing = getattr(getattr(bpy.ops, group), name)
    if isinstance(thing, str):
        if not hasattr(bpy.types, thing):
            raise ValueError("api takes a bpy.types name or node idname ('Mesh', 'ShaderNodeMix'), an operator ('export_scene.gltf') or a Blender value")
        thing = getattr(bpy.types, thing)
    if hasattr(thing, "get_rna_type"):
        text = "\n".join(f"{prop.identifier}: {_kind(prop)}" for prop in thing.get_rna_type().properties if prop.identifier != "rna_type")
    elif isinstance(thing, bpy.types.Node) or isinstance(thing, type) and issubclass(thing, bpy.types.Node):
        text = _node_text(thing)
    else:
        rna = thing.bl_rna
        text = "\n".join([f"{prop.identifier}: {_kind(prop)}" for prop in rna.properties if prop.identifier != "rna_type"]
                         + [f"{function}()" for function in rna.functions.keys()])
    print(text)
    return text


# The parts (indices into low and high, numpy arrays of each part's world-space box corners) that
# touch nothing joined to the model's main body, largest first: parts are joined when their boxes
# touch, and the main body is the joined group holding the largest part (the one with more parts on
# a tie). A box is larger than its part, so this names only parts that cannot meet another.
# src/plugins/blender/inspect.py warns of the same for an exported model.
def apart(low, high):
    if len(low) < 2:
        return []
    group = list(range(len(low)))

    def root(index):
        while group[index] != index:
            group[index] = group[group[index]]
            index = group[index]
        return index

    reach = _reach(low, high)
    for index in range(len(low)):
        for other in _touching(low, high, index, reach):
            group[root(int(other))] = root(index)
    members = {}
    for index in range(len(low)):
        members.setdefault(root(index), []).append(index)
    sides = (high - low).max(axis=1)
    # Not the group with the most parts: once a mesh's loose pieces count as parts, thirty floating
    # letters must not outvote the hull.
    main = set(max(members.values(), key=lambda indices: (sides[indices].max(), len(indices))))
    return sorted((index for index in range(len(low)) if index not in main), key=lambda index: -sides[index])


# How near two boxes may be and still touch: TOUCH of the model's largest side, at least 1 mm, so a
# part set on another with a modelling gap (a wheel at its axle's end) still meets it.
def _reach(low, high):
    return max(float((high.max(axis=0) - low.min(axis=0)).max()) * TOUCH, 0.001)


# The boxes that touch box index, itself included: one row at a time, so a model of many parts never
# holds every pair at once (10,000 parts would be 100 MB as one matrix).
def _touching(low, high, index, reach):
    return numpy.nonzero(((low[index] <= high + reach) & (high[index] >= low - reach)).all(axis=1))[0]


# The world-space bounds of the objects' meshes as they render, modifiers applied.
def bounds(items):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    points = []
    for item in items:
        evaluated = item.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        corners = numpy.empty(len(mesh.vertices) * 3)
        mesh.vertices.foreach_get("co", corners)
        evaluated.to_mesh_clear()
        matrix = numpy.array(evaluated.matrix_world)
        points.append(corners.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3])
    every = numpy.concatenate(points)
    if not len(every):
        return Vector(items[0].matrix_world.translation), Vector(items[0].matrix_world.translation)
    return Vector(every.min(axis=0)), Vector(every.max(axis=0))


# A Blender size (x, y, z) in the inspection's words: glTF's x, y (up) and z are Blender's x, z and y.
def _extent(size):
    return f"{size[0]:.2f} m wide, {size[2]:.2f} m tall, {size[1]:.2f} m long"


# Closed rings of points (one-point rings close an end) skinned with quads, or triangles to a point,
# the open end rings capped, normals outward; matrix places the points, location is the origin.
def _skin(name, rings, matrix, location):
    mesh = bmesh.new()
    loops = [[mesh.verts.new(matrix @ Vector(point)) for point in ring] for ring in rings]
    if len(loops) < 2:
        raise ValueError(f"{name} needs two or more sections")
    for a, b in zip(loops, loops[1:]):
        if len(a) > 1 and len(b) > 1 and len(a) != len(b):
            raise ValueError(f"{name}'s sections need the same number of points ({len(a)} and {len(b)})")
        count = max(len(a), len(b))
        if count < 3:
            continue
        for step in range(count):
            corners = [a[step % len(a)], a[(step + 1) % count % len(a)], b[(step + 1) % count % len(b)], b[step % len(b)]]
            mesh.faces.new(list(dict.fromkeys(corners)))
    for ring in (loops[0], loops[-1]):
        if len(ring) > 2:
            mesh.faces.new(ring)
    bmesh.ops.recalc_face_normals(mesh, faces=mesh.faces[:])
    return _mesh_object(name, mesh, location)


# The items' meshes as they render (modifiers applied, transforms baked in) in one bmesh, in world
# space, each face's material index into the materials returned with it.
def _merged(items):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    materials, merged = [], bmesh.new()
    for item in items:
        evaluated = item.evaluated_get(depsgraph)
        mesh = bpy.data.meshes.new_from_object(evaluated, preserve_all_data_layers=True, depsgraph=depsgraph)
        mesh.transform(evaluated.matrix_world)
        slots = [material for material in mesh.materials] or [None]
        for material in slots:
            if material not in materials:
                materials.append(material)
        mesh.polygons.foreach_set("material_index", [materials.index(slots[min(polygon.material_index, len(slots) - 1)]) for polygon in mesh.polygons])
        merged.from_mesh(mesh)
        bpy.data.meshes.remove(mesh)
    return merged, materials


# A new object named name holding the bmesh (freed), linked to the active collection at location.
def _mesh_object(name, mesh, location):
    data = bpy.data.meshes.new(name)
    mesh.to_mesh(data)
    mesh.free()
    data.validate()
    item = bpy.data.objects.new(name, data)
    item.location = location
    bpy.context.collection.objects.link(item)
    return item


def _uv_bmesh():
    mesh = bmesh.new()
    mesh.loops.layers.uv.new("UVMap")
    return mesh


# The material's Principled BSDF: the one its output shows, or its first.
def _principled(material):
    nodes = [node for node in material.node_tree.nodes if node.type == "BSDF_PRINCIPLED"]
    output = material.node_tree.get_output_node("ALL")
    shown = [link.from_node for link in output.inputs["Surface"].links] if output else []
    found = next((node for node in nodes if node in shown), nodes[0] if nodes else None)
    if found is None:
        raise ValueError(f"Material {material.name} has no Principled BSDF")
    return found


# One baked map of the materials: each gets a new Image Texture node holding image_of(material),
# selected and active, then Cycles bakes the selected objects into them; a map other than normal
# shows each shader's (shaders: {material: Principled BSDF}) input as emission meanwhile. Returns
# {material: node}.
def _bake_channel(materials, shaders, name, image_of, pad):
    nodes = {}
    for material in materials:
        image = image_of(material)
        node = material.node_tree.nodes.new("ShaderNodeTexImage")
        node.image = image
        for other in material.node_tree.nodes:
            other.select = False
        node.select = True
        material.node_tree.nodes.active = node
        nodes[material] = node
    if name == "normal":
        bpy.ops.object.bake(type="NORMAL", margin=pad, use_clear=True)
        return nodes
    # Each material's output shows the input as emission for the pass, then gets its shader back.
    restore = [_emit_input(material, shader.inputs[BAKED[name]]) for material, shader in shaders.items()]
    try:
        bpy.ops.object.bake(type="EMIT", margin=pad, use_clear=True)
    finally:
        for undo in restore:
            undo()
    return nodes


# bake() run with Cycles at one sample (the emission and normal passes have no noise: one sample is
# the whole answer), the scene's engine and samples put back however it ends: a bake that fails
# leaves the scene rendering as it did.
def _bake_once(bake):
    scene = bpy.context.scene
    engine, samples = scene.render.engine, scene.cycles.samples
    scene.render.engine, scene.cycles.samples = "CYCLES", 1
    try:
        return bake()
    finally:
        scene.render.engine, scene.cycles.samples = engine, samples


# The material's image textures and normal maps that read the active render UV map read item's by
# name instead, so they keep reading it once another map becomes active.
def _pin_uvs(material, item):
    name = next((layer.name for layer in item.data.uv_layers if layer.active_render), "")
    tree = material.node_tree
    for node in [node for node in tree.nodes if node.type == "TEX_IMAGE" and not node.inputs["Vector"].links]:
        uv = tree.nodes.new("ShaderNodeUVMap")
        uv.uv_map = name
        tree.links.new(uv.outputs["UV"], node.inputs["Vector"])
    for node in [node for node in tree.nodes if node.type == "NORMAL_MAP" and not node.uv_map]:
        node.uv_map = name


def _blended(material):
    alpha = _principled(material).inputs["Alpha"]
    return material.surface_render_method == "BLENDED" or alpha.is_linked or alpha.default_value < 1


# Whether the material repeats an image across item: an image texture read through anything but a
# UV map (a Mapping node's scale), or item's UVs reaching past the unit square.
def _tiling(material, item):
    images = [node for node in _upstream(material) if node.type == "TEX_IMAGE"]
    if any(node.inputs["Vector"].links and node.inputs["Vector"].links[0].from_node.type != "UVMAP" for node in images):
        return True
    layer = next((layer for layer in item.data.uv_layers if layer.active_render), None)
    if not images or layer is None or not len(item.data.loops):
        return False
    uv = numpy.empty(len(item.data.loops) * 2)
    layer.data.foreach_get("uv", uv)
    return bool(uv.min() < -0.01 or uv.max() > 1.01)


# What a material shows: its blending, and each Principled BSDF input's value, image (through a
# normal map too) or another node of its own.
def _look(material, shader):
    def source(socket):
        if not socket.links:
            value = getattr(socket, "default_value", None)
            return tuple(value) if hasattr(value, "__len__") else value
        node = socket.links[0].from_node
        if node.type == "NORMAL_MAP" and node.inputs["Color"].links:
            node = node.inputs["Color"].links[0].from_node
        return ("image", node.image.name) if node.type == "TEX_IMAGE" and node.image else ("node", node.id_data.as_pointer(), node.name)

    return (material.surface_render_method, material.use_backface_culling, *(source(socket) for socket in shader.inputs))


# The nodes that feed the material's output, through any links.
def _upstream(material):
    output = material.node_tree.get_output_node("ALL") if material and material.node_tree else None
    seen, stack = set(), [output] if output else []
    while stack:
        node = stack.pop()
        if node not in seen:
            seen.add(node)
            stack += [link.from_node for socket in node.inputs for link in socket.links if not link.is_muted]
    return seen


# A copy of the material named name, as bake_pbr names one deterministically instead of Name.001.
def _copy(material, name):
    copy = material.copy()
    copy.name = name
    return copy


# Each (image, name) bake_pbr made takes name from the image an earlier bake made under it, now read
# by nothing but the stale Image Texture nodes it leaves, which go with it: a bake run twice leaves
# one image of each name, no .001. An old image something still reads keeps its name.
def _claim_names(made):
    for image, name in made:
        old = bpy.data.images.get(name)
        if old is None or old == image or "nurelcode" not in old:
            continue
        stale = [(material, node) for material in bpy.data.materials if material.node_tree for node in material.node_tree.nodes
                 if node.type == "TEX_IMAGE" and node.image == old and node not in _upstream(material)]
        if old.users != len(stale):
            continue
        for material, node in stale:
            material.node_tree.nodes.remove(node)
        bpy.data.images.remove(old)
        image.name = name


# The materials and images items export under their own names, since an app finds them by name:
# a copy Blender named Name.001 takes Name back when no other exported one has it (an unexported
# holder of Name is renamed aside); copies that look alike merge their users into the first, which
# keeps Name; ones that differ keep their names and are named here, to be renamed deliberately. Only
# names ending in exactly .NNN are read as copies. Returns a line for each; with rename=False
# (report()) nothing changes and the lines say what export_glb would do.
def _own_names(items, rename=False):
    materials = list(dict.fromkeys(slot.material for item in items for slot in item.material_slots if slot.material))
    images = list(dict.fromkeys(node.image for material in materials for node in _upstream(material) if node.type == "TEX_IMAGE" and node.image))
    same, lines = {}, []
    for kind, blocks, key, data in (("image", images, _image_key, bpy.data.images), ("material", materials, lambda material: _material_key(material, same), bpy.data.materials)):
        groups = {}
        for block in sorted(blocks, key=lambda block: block.name):
            groups.setdefault(COPY.sub(r"\1", block.name), []).append(block)
        for base, members in sorted(groups.items()):
            if [block.name for block in members] == [base]:
                continue
            looks = {}
            for block in members:
                looks.setdefault(key(block), []).append(block)
            copied = [block.name for block in members if block.name != base]
            merged = [f"{copy.name} into {group[0].name}" for group in looks.values() for copy in group[1:]]
            for first, *copies in looks.values():
                for copy in copies:
                    same[copy] = first
                    if rename:
                        copy.user_remap(first)
            kept = [group[0] for group in looks.values()]
            holder = data.get(base) if kept[0].name != base else None
            if rename and holder:
                kept[0].rename(base, mode="ALWAYS")
            elif rename:
                kept[0].name = base
            aside = f"; the unexported {kind} {base} is now {holder.name}" if rename and holder else ""
            together = f" (alike, merged: {', '.join(merged)})" if merged else ""
            if len(kept) == 1:
                lines.append(f"{kind} {', '.join(copied)} {'exported' if rename else 'exports'} as {base}{together}{aside}")
                continue
            names = [base] + [block.name for block in kept[1:]]
            lines.append(f"{kind}s {', '.join(names)} differ, so each keeps its name and the app finds only one of them as {base}: rename them deliberately{together}{aside}")
    return lines


# What an image holds, for telling a copy from a different image: its source, size, colour space,
# alpha and pixels.
def _image_key(image):
    pixels = numpy.empty(len(image.pixels), dtype=numpy.float32)
    image.pixels.foreach_get(pixels)
    return (image.source, tuple(image.size), image.colorspace_settings.name, image.alpha_mode, hashlib.sha256(pixels.tobytes()).hexdigest())


# What a material shows, for telling a copy from a different material: its blending and the nodes
# that feed its output in the order they are reached, each with its type, settings, unlinked input
# values and links; an image counts as the one its copies merge into (same).
def _material_key(material, same):
    output = material.node_tree.get_output_node("ALL") if material.node_tree else None
    order = [output] if output else []
    for node in order:
        order += [source for source in dict.fromkeys(link.from_node for socket in node.inputs for link in socket.links if not link.is_muted) if source not in order]
    index = {node: position for position, node in enumerate(order)}
    common = {prop.identifier for prop in bpy.types.Node.bl_rna.properties}

    def source(socket):
        links = [link for link in socket.links if not link.is_muted]
        return ("link", index[links[0].from_node], links[0].from_socket.identifier) if links else _plain(getattr(socket, "default_value", None), same)

    return (material.surface_render_method, material.use_backface_culling,
            *((node.bl_idname, node.mute, tuple((prop.identifier, _plain(getattr(node, prop.identifier), same)) for prop in node.bl_rna.properties if prop.identifier not in common),
               tuple(source(socket) for socket in node.inputs)) for node in order))


# A Blender value as plain data to compare: an ID as itself (or what same merges it into), a struct
# as its properties (a color ramp's stops), floats rounded.
def _plain(value, same, depth=0):
    if isinstance(value, bpy.types.ID):
        return same.get(value, value).as_pointer()
    if isinstance(value, bpy.types.bpy_struct):
        return tuple((prop.identifier, _plain(getattr(value, prop.identifier), same, depth + 1)) for prop in value.bl_rna.properties if prop.identifier != "rna_type") if depth < 4 else None
    if isinstance(value, float):
        return round(value, 5)
    if isinstance(value, (set, frozenset)):
        return tuple(sorted(value))
    if hasattr(value, "__len__") and not isinstance(value, str):
        return tuple(_plain(item, same, depth + 1) for item in value)
    return value


# The material's output shows source (a Principled BSDF input: what feeds it, or its value) as
# emission; the function returned puts its shader back.
def _emit_input(material, source):
    tree = material.node_tree
    output = tree.get_output_node("ALL")
    before = [link.from_socket for link in output.inputs["Surface"].links]
    emit = tree.nodes.new("ShaderNodeEmission")
    if source.links:
        tree.links.new(source.links[0].from_socket, emit.inputs["Color"])
    else:
        value = source.default_value
        emit.inputs["Color"].default_value = tuple(value) if hasattr(value, "__len__") else (value, value, value, 1.0)
    tree.links.new(emit.outputs["Emission"], output.inputs["Surface"])

    def undo():
        tree.nodes.remove(emit)
        for socket in before:
            tree.links.new(socket, output.inputs["Surface"])
    return undo


# A stamp painted into obj's base color images, no geometry added: draw(rows) returns it as a
# premultiplied sRGB (rows, columns, 4) array, bottom row first, drawn about as fine as the texture
# where it lands. It covers across (width, height) meters centered at `at` in the plane facing
# normal, and lands on every face of obj turned toward normal within that box and as deep as it is
# wide, through each face's UVs into its material's image, a pixel past each face's edge so no seam
# shows.
def _paint(obj, at, across, normal, up, draw):
    images = _base_images(obj)
    mesh = obj.data
    mesh.calc_loop_triangles()
    count = len(mesh.loop_triangles)
    corners, loops, slots = (numpy.empty(count * 3, dtype=numpy.int64), numpy.empty(count * 3, dtype=numpy.int64), numpy.empty(count, dtype=numpy.int64))
    mesh.loop_triangles.foreach_get("vertices", corners)
    mesh.loop_triangles.foreach_get("loops", loops)
    mesh.loop_triangles.foreach_get("material_index", slots)
    points = numpy.empty(len(mesh.vertices) * 3)
    mesh.vertices.foreach_get("co", points)
    matrix = numpy.array(obj.matrix_world)
    world = (points.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3])[corners].reshape(-1, 3, 3)
    center = numpy.array(at, dtype=float)
    facing = numpy.array(normal if normal is not None else _surface_normal(obj, at), dtype=float)
    facing /= numpy.linalg.norm(facing)
    upward = numpy.array(up if up is not None else (0, 1, 0) if abs(facing[2]) > 0.9 else (0, 0, 1), dtype=float)
    right = numpy.cross(upward, facing)
    right /= numpy.linalg.norm(right)
    upright = numpy.cross(facing, right)
    half = numpy.array(across, dtype=float) / 2
    local = numpy.stack([(world - center) @ axis for axis in (right, upright, facing)], axis=-1)
    turned = numpy.cross(world[:, 1] - world[:, 0], world[:, 2] - world[:, 0])
    area = numpy.linalg.norm(turned, axis=1)
    hit = ((turned @ facing) > 0.2 * area) & (local[..., 0].min(axis=1) < half[0]) & (local[..., 0].max(axis=1) > -half[0]) \
        & (local[..., 1].min(axis=1) < half[1]) & (local[..., 1].max(axis=1) > -half[1]) & (numpy.abs(local[..., 2]).min(axis=1) < half.max())
    found = numpy.flatnonzero(hit)
    if not len(found):
        raise ValueError(f"No face of {obj.name} faces {tuple(round(float(value), 3) for value in facing)} within {across[0]:g} x {across[1]:g} m of {tuple(at)}: give a point on its surface")
    uvs = {}
    for name in {image[1] for image in images}:
        layer = mesh.uv_layers[name] if name else next(layer for layer in mesh.uv_layers if layer.active_render)
        values = numpy.empty(len(mesh.loops) * 2)
        layer.data.foreach_get("uv", values)
        uvs[name] = values.reshape(-1, 2)[loops].reshape(-1, 3, 2)
    # Texels per meter where it lands, so the stamp is drawn as fine as the texture shows it.
    def texels_per_meter(index):
        image, name = images[slots[index]]
        first, second, third = uvs[name][index] * tuple(image.size)
        return math.sqrt(abs((second - first)[0] * (third - first)[1] - (second - first)[1] * (third - first)[0]) / max(area[index], 1e-12))

    density = numpy.median([texels_per_meter(index) for index in found])
    stamp = draw(int(min(1024, max(8, round(across[1] * density)))))
    for image in {images[slots[index]][0] for index in found}:
        width, height = image.size
        layer = numpy.zeros((height * width, 4), dtype=numpy.float32)
        for index in [index for index in found if images[slots[index]][0] == image]:
            corner = uvs[images[slots[index]][1]][index] * (width, height)
            low, high = numpy.floor(corner.min(axis=0)).astype(int) - 1, numpy.ceil(corner.max(axis=0)).astype(int) + 1
            low, high = numpy.maximum(low, 0), numpy.minimum(high, (width - 1, height - 1))
            if (high < low).any():
                continue
            ys, xs = numpy.mgrid[low[1]:high[1] + 1, low[0]:high[0] + 1]
            texels = numpy.column_stack([xs.ravel() + 0.5, ys.ravel() + 0.5])
            edge, other = corner[1] - corner[0], corner[2] - corner[0]
            twice = edge[0] * other[1] - edge[1] * other[0]
            if abs(twice) < 1e-9:
                continue
            offset = texels - corner[0]
            second = (offset[:, 0] * other[1] - offset[:, 1] * other[0]) / twice
            third = (edge[0] * offset[:, 1] - edge[1] * offset[:, 0]) / twice
            weights = numpy.column_stack([1 - second - third, second, third])
            # Each weight times its corner's height over the opposite edge is the texel's distance in
            # pixels inside that edge: a pixel outside still paints, against seams.
            heights = abs(twice) / numpy.maximum(numpy.linalg.norm(corner[[2, 0, 1]] - corner[[1, 2, 0]], axis=1), 1e-9)
            inside = (weights * heights >= -1).all(axis=1)
            spot = weights[inside] @ local[index]
            within = (numpy.abs(spot[:, 0]) < half[0]) & (numpy.abs(spot[:, 1]) < half[1]) & (numpy.abs(spot[:, 2]) < half.max())
            if not within.any():
                continue
            colors = _sample(stamp, spot[within, 0] / (2 * half[0]) + 0.5, spot[within, 1] / (2 * half[1]) + 0.5)
            at_texel = (ys.ravel()[inside][within] * width + xs.ravel()[inside][within])
            better = colors[:, 3] > layer[at_texel, 3]
            layer[at_texel[better]] = colors[better]
        pixels = numpy.empty(width * height * 4, dtype=numpy.float32)
        image.pixels.foreach_get(pixels)
        pixels = pixels.reshape(-1, 4)
        pixels[:, :3] = pixels[:, :3] * (1 - layer[:, 3:]) + layer[:, :3]
        image.pixels.foreach_set(pixels.ravel())
        image.update()
        image.pack()
    return obj


# Each material slot's base color image as (image, UV map name, "" for the active render one), after
# baking the object's base color into images NurelCode made for it when a slot has none.
def _base_images(obj):
    found = [_base_image(slot.material) for slot in obj.material_slots]
    if found and all(found):
        return found
    chosen = target()
    bake_pbr(obj, size=chosen["atlas"] if chosen else 1024, maps=("base_color",))
    return [_base_image(slot.material) for slot in obj.material_slots]


# The image NurelCode baked (bake_pbr) that feeds the material's base color straight through its UV
# map, as (image, UV map name), or None: painting into any other image (a tiling texture, one a part
# outside this object shares) would show where it should not.
def _base_image(material):
    links = _principled(material).inputs["Base Color"].links if material else ()
    node = links[0].from_node if links else None
    if node is None or node.type != "TEX_IMAGE" or not node.image or "nurelcode" not in node.image:
        return None
    vector = node.inputs["Vector"].links
    if vector and vector[0].from_node.type != "UVMAP":
        return None
    return node.image, vector[0].from_node.uv_map if vector else ""


# The world normal of obj's surface nearest the world point at.
def _surface_normal(obj, at):
    found, location, normal, index = obj.closest_point_on_mesh(obj.matrix_world.inverted() @ Vector(at))
    if not found:
        raise ValueError(f"{obj.name} has no surface near {tuple(at)}")
    return tuple((obj.matrix_world.to_3x3().inverted().transposed() @ normal).normalized())


# The stamp's (rows, columns, 4) colors at (s, t) in 0..1 across and up, bilinear.
def _sample(stamp, s, t):
    rows, columns = stamp.shape[:2]
    x, y = numpy.clip(s * columns - 0.5, 0, columns - 1), numpy.clip(t * rows - 0.5, 0, rows - 1)
    left, bottom = numpy.floor(x).astype(int), numpy.floor(y).astype(int)
    right, top = numpy.minimum(left + 1, columns - 1), numpy.minimum(bottom + 1, rows - 1)
    across, up = (x - left)[:, None], (y - bottom)[:, None]
    return (stamp[bottom, left] * (1 - across) + stamp[bottom, right] * across) * (1 - up) + (stamp[top, left] * (1 - across) + stamp[top, right] * across) * up


# A color as pbr_material takes it, in sRGB as an image stores it.
def _srgb(value):
    return tuple(channel * 12.92 if channel <= 0.0031308 else 1.055 * channel ** (1 / 2.4) - 0.055 for channel in _color(value)[:3])


# Linear RGBA from linear RGB(A) or an sRGB "#rrggbb".
def _color(value):
    if isinstance(value, str):
        channels = [int(value.lstrip("#")[index:index + 2], 16) / 255 for index in (0, 2, 4)]
        return tuple(channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4 for channel in channels) + (1.0,)
    return tuple(value) + (1.0,) * (4 - len(value))


def _kind(prop):
    if prop.type == "ENUM":
        return f"enum {', '.join(prop.enum_items.keys())}" if prop.enum_items else "enum"
    if prop.type in ("POINTER", "COLLECTION"):
        return f"{prop.type.lower()} {prop.fixed_type.identifier}"
    length = getattr(prop, "array_length", 0)
    return f"{prop.type.lower()}{f'[{length}]' if length else ''}"


# A node's sockets and own settings, read from a node of that type in a scratch tree when given its type.
def _node_text(node):
    if isinstance(node, bpy.types.Node):
        return _sockets_text(node)
    idname = node.bl_rna.identifier
    tree_type = next((tree for prefix, tree in (("Geometry", "GeometryNodeTree"), ("Function", "GeometryNodeTree"), ("Compositor", "CompositorNodeTree"),
                                                ("Texture", "TextureNodeTree")) if idname.startswith(prefix)), "ShaderNodeTree")
    tree = bpy.data.node_groups.new("nurel_bpy api", tree_type)
    text = _sockets_text(tree.nodes.new(idname))
    bpy.data.node_groups.remove(tree)
    return text


def _sockets_text(node):
    shared = bpy.types.Node.bl_rna.properties.keys()
    settings = [f"{prop.identifier}: {_kind(prop)}" for prop in node.bl_rna.properties if prop.identifier not in shared]
    listed_sockets = lambda side, sockets: [f"{side}[{index}] {socket.name} ({socket.type}{'' if socket.enabled else ', hidden'})" for index, socket in enumerate(sockets)]
    return "\n".join([node.bl_idname] + settings + listed_sockets("inputs", node.inputs) + listed_sockets("outputs", node.outputs))


# Exactly items selected. Objects made since the view layer last updated are missing from it (a
# script whose parts all have UVs never updates it before bake_pbr), so it is updated first.
def _select(items):
    bpy.context.view_layer.update()
    for item in bpy.context.view_layer.objects:
        item.select_set(item in items)


def _listed(objs):
    return [objs] if isinstance(objs, bpy.types.ID) else list(objs)


# The object's own copy of mesh data it shares with others, so changing it moves only this object.
def _own_data(item):
    if item.data.users > 1:
        item.data = item.data.copy()


# NurelCode's frozen targets by output file (NURELCODE_ASSET, set by run.js for a task's assets).
def _targets():
    text = os.environ.get("NURELCODE_ASSET", "")
    parsed = json.loads(text) if text else {}
    return {file: entry for file, entry in parsed.items() if isinstance(entry, dict)} if isinstance(parsed, dict) else {}


def _same_file(a, b):
    return isinstance(b, str) and os.path.realpath(a) == os.path.realpath(b)


# The segments a helper uses: given ones win, noted for report() when the target's differ; else the
# target's for radius, or default without a target.
def _sized(name, radius, given, default):
    wanted = segments(radius)
    if given is not None and wanted is not None and given != wanted:
        _NOTES.append(f"{name}: {given} segments given; the target's would be {wanted}")
    return given if given is not None else wanted or default


# How export_glb sends an asset's mesh objects, as groups each exported as one object: a part that
# moves alone (a target's mover or what hangs from one, a skinned or animated part), and static
# parts gathered largest first while a group's box stays within twice its largest part's side (one
# culling group), joined into one mesh with one primitive per material.
def _export_groups(items, asset):
    movers = {mover["name"] for mover in asset.get("movers", [])}
    meshes = [item for item in items if item.type == "MESH"]
    moving = [item for item in meshes if _moves(item, movers)]
    boxes = {item: tuple(numpy.array(corner) for corner in bounds([item])) for item in meshes if item not in moving}
    groups = []
    for item in sorted(boxes, key=lambda item: -float((boxes[item][1] - boxes[item][0]).max())):
        low, high = boxes[item]
        home = next((group for group in groups if (numpy.maximum(group["high"], high) - numpy.minimum(group["low"], low)).max() <= 2 * group["side"]), None)
        if home is None:
            groups.append({"items": [item], "low": low, "high": high, "side": float((high - low).max())})
            continue
        home["items"].append(item)
        home["low"], home["high"] = numpy.minimum(home["low"], low), numpy.maximum(home["high"], high)
    return [[item] for item in moving] + [group["items"] for group in groups]


def _moves(item, movers):
    chain = [item]
    while chain[-1].parent:
        chain.append(chain[-1].parent)
    # Joining a morph target into a static group would discard its shape keys. A parent
    # can also move the mesh through NLA tracks, drivers or constraints without an action.
    return bool(item.data.shape_keys) or any(
        part.name in movers or part.type == "ARMATURE" or part.animation_data or part.constraints
        or any(modifier.type == "ARMATURE" for modifier in part.modifiers) for part in chain)


# What makes two meshes the same part, so one may take the other's mesh: their faces, materials and
# every attribute an exporter can carry (points, UVs, colour attributes with their domain, custom
# normals, smoothing, any other per-element data) and which colour attribute is active. Blender's
# own internal attributes (selection, topology already in the faces) are left out.
def _geometry_key(item):
    mesh = item.data
    arrays = []
    for collection, key in ((mesh.loops, "vertex_index"), (mesh.polygons, "loop_start")):
        values = numpy.empty(len(collection), dtype=numpy.int64)
        collection.foreach_get(key, values)
        arrays.append(values.tobytes())
    attributes = sorted((attribute for attribute in mesh.attributes if not attribute.is_internal), key=lambda attribute: attribute.name)
    colors = mesh.color_attributes
    return (tuple(material.name if material else "" for material in mesh.materials), colors.active_color_name, colors.render_color_index,
            tuple((attribute.name, attribute.domain, attribute.data_type) for attribute in attributes), b"".join(arrays + [_attribute_bytes(attribute) for attribute in attributes]))


# An attribute's values as bytes, floats rounded as the points are, so copies made alike match.
def _attribute_bytes(attribute):
    data = attribute.data
    if attribute.data_type == "STRING":
        return b"".join(len(datum.value).to_bytes(4, "little") + datum.value for datum in data)
    key = "color" if attribute.data_type in ("FLOAT_COLOR", "BYTE_COLOR") else "vector" if attribute.data_type in ("FLOAT2", "FLOAT_VECTOR") else "value"
    size = numpy.asarray(getattr(data[0], key)).size if len(data) else 0
    values = numpy.empty(len(data) * size, dtype=numpy.float64)
    data.foreach_get(key, values)
    return values.round(5).tobytes()


# Whether the app loading file decodes WebP textures: three.js and Godot 4 do, Godot 3 (a
# project.godot of config_version below 5) does not. The app is Godot when the file's folder, or
# one above it inside the working folder (the project), holds a Godot project, as run.js finds it.
def _reads_webp(file):
    root = os.path.realpath(os.getcwd())
    relative = os.path.relpath(os.path.dirname(os.path.realpath(file)), root)
    parts = [] if relative == "." or relative.startswith("..") else relative.split(os.sep)
    for folder in [os.path.join(root, *parts[:count]) for count in range(len(parts), -1, -1)]:
        project = os.path.join(folder, "project.godot")
        if os.path.isfile(project):
            with open(project, encoding="utf-8") as handle:
                return any(line.strip().startswith("config_version=") and line.split("=", 1)[1].strip().isdigit() and int(line.split("=", 1)[1]) >= 5 for line in handle)
    return True


# The exported objects' images swapped for WebP copies encoded in folder, colour at quality 90 and
# data maps (Non-Color) lossless, which the exporter keeps byte for byte; returns (copy, image,
# name) for each, to swap back.
def _webp_images(items, folder):
    images = {node.image for item in items if item.type == "MESH" for slot in item.material_slots for node in _upstream(slot.material)
              if node.type == "TEX_IMAGE" and node.image and node.image.size[0] and not (node.image.packed_file and node.image.packed_file.data[8:12] == b"WEBP")}
    swapped = []
    for image in sorted(images, key=lambda image: image.name):
        file, name, kept = os.path.join(folder, f"{len(swapped)}.webp"), image.name, image.file_format
        image.file_format = "WEBP"
        image.save(filepath=file, quality=100 if image.colorspace_settings.is_data else 90)
        image.file_format = kept
        copy = bpy.data.images.load(file)
        copy.colorspace_settings.name = image.colorspace_settings.name
        copy.alpha_mode = image.alpha_mode
        copy.pack()
        image.user_remap(copy)
        image.name, copy.name = f"{name} (source)", name
        swapped.append((copy, image, name))
    return swapped


# NurelCode's version, for a provenance record's tool.
def _version():
    file = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "..", "package.json")
    if not os.path.isfile(file):
        return "unknown"
    with open(file, encoding="utf-8") as handle:
        return json.load(handle).get("version", "unknown")
