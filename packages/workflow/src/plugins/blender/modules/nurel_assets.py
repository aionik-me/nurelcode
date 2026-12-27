# What workflow_asset_use's two Blender paths share (src/plugins/blender/cleanup.py for static
# models, adapt.py for articulated ones): texture-ceiling downscaling and palette restyling.
import bpy
import numpy

# Images larger than this are left as they are by palette restyling: mapping their texels would take too long.
MAX_TEXELS = 2048 * 2048
# Minimum atlas edge when downscaling to fit a decoded texture ceiling (matches ATLAS.min in src/assets.js).
MIN_TEXTURE = 64
# Matches glbStats and assets.js: RGBA (4 bytes) + mipmap pyramid (+1/3) in MiB.
TEXEL_MB = (4.0 * 4.0 / 3.0) / (1024.0 * 1024.0)


def fit_textures(max_texture=None, max_decoded_mb=None):
    """Downscales embedded material textures in place before export so oversized catalogue atlases
    fit target.atlas / target.ceiling.decodedMB without touching skins, clips, materials or UVs.
    Never upscales and never shrinks below MIN_TEXTURE. Returns [{ image, from, to }] for changed images."""
    max_edge = int(max_texture) if max_texture and max_texture > 0 else 0
    max_mb = float(max_decoded_mb) if max_decoded_mb and max_decoded_mb > 0 else 0.0
    if max_edge <= 0 and max_mb <= 0.0:
        return []
    images = material_images()
    if not images:
        return []
    originals = {image: [int(image.size[0]), int(image.size[1])] for image in images}
    sizes = {image: list(dims) for image, dims in originals.items()}
    total_mb = lambda current: sum(dims[0] * dims[1] * TEXEL_MB for dims in current.values())
    # When a decoded-MB ceiling is given and the model already fits it, leave its textures untouched
    # (so an explicit raised decodedMB limit preserves e.g. a 512 px colormap).
    if max_mb > 0.0 and total_mb(sizes) <= max_mb:
        return []
    if max_edge > 0:
        for image, dims in sizes.items():
            largest = max(dims)
            if largest > max_edge:
                scale = max_edge / largest
                sizes[image] = [max(1, round(dims[0] * scale)), max(1, round(dims[1] * scale))]
    # If multiple textures still exceed max_decoded_mb, halve the largest image until within ceiling
    # or every image reaches MIN_TEXTURE (never raise the ceiling; an unreached ceiling fails normally).
    while max_mb > 0.0 and total_mb(sizes) > max_mb:
        candidates = [image for image, dims in sizes.items() if max(dims) > MIN_TEXTURE]
        if not candidates:
            break
        heaviest = max(candidates, key=lambda image: (sizes[image][0] * sizes[image][1], image.name))
        w, h = sizes[heaviest]
        if max(w, h) // 2 >= MIN_TEXTURE:
            sizes[heaviest] = [max(1, w // 2), max(1, h // 2)]
        else:
            scale = MIN_TEXTURE / max(w, h)
            sizes[heaviest] = [max(1, round(w * scale)), max(1, round(h * scale))]
    changed = []
    for image in images:
        before = originals[image]
        after = sizes[image]
        if after == before:
            continue
        image.scale(after[0], after[1])
        # Pack scaled pixels so glTF export writes the resized bytes instead of any external file.
        image.pack()
        changed.append({"image": image.name, "from": before, "to": after})
    return changed


def material_images():
    found = []
    seen = set()
    for material in bpy.data.materials:
        if not material.node_tree:
            continue
        for node in material.node_tree.nodes:
            if node.type != "TEX_IMAGE" or node.image is None:
                continue
            image = node.image
            if image.name in seen or image.size[0] <= 0 or image.size[1] <= 0:
                continue
            seen.add(image.name)
            found.append(image)
    return found


def restyle(palette):
    """Every material's base color mapped to its nearest palette color (hex sRGB strings): a flat color
    is replaced, and a base-color image (an atlas such as Kenney's colormap) has each texel mapped, so
    its UV layout keeps working. Returns what changed, one { material, to } or { image, texels } each."""
    colors = numpy.array([[int(code[index:index + 2], 16) / 255 for index in (1, 3, 5)] for code in palette])
    changed = []
    images = set()
    for material in bpy.data.materials:
        principled = next((node for node in (material.node_tree.nodes if material.node_tree else []) if node.type == "BSDF_PRINCIPLED"), None)
        if principled is None:
            continue
        socket = principled.inputs["Base Color"]
        source = socket.links[0].from_node if socket.links else None
        if source is not None and source.type == "TEX_IMAGE" and source.image is not None:
            if source.image.name not in images and source.image.size[0] * source.image.size[1] <= MAX_TEXELS:
                images.add(source.image.name)
                changed.append({"image": source.image.name, "texels": map_image(source.image, colors)})
            continue
        current = numpy.array([to_srgb(value) for value in socket.default_value[:3]])
        nearest = colors[numpy.argmin(((colors - current) ** 2).sum(axis=1))]
        socket.default_value = (*[to_linear(value) for value in nearest], 1.0)
        changed.append({"material": material.name, "to": "#" + "".join(f"{round(value * 255):02x}" for value in nearest)})
    return changed


# Each texel of image (sRGB) set to its nearest palette color; the image packed so the export takes
# the mapped pixels. The number of texels mapped.
def map_image(image, colors):
    pixels = numpy.empty(image.size[0] * image.size[1] * 4, dtype=numpy.float32)
    image.pixels.foreach_get(pixels)
    texels = pixels.reshape(-1, 4)
    # In chunks, so the distances to every palette color never hold more than a few MB.
    for start in range(0, len(texels), 65536):
        chunk = texels[start:start + 65536]
        chunk[:, :3] = colors[numpy.argmin(((chunk[:, None, :3] - colors[None, :, :]) ** 2).sum(axis=2), axis=1)]
    image.pixels.foreach_set(texels.ravel())
    image.pack()
    return int(len(texels))


def to_srgb(value):
    return value * 12.92 if value <= 0.0031308 else 1.055 * value ** (1 / 2.4) - 0.055


def to_linear(value):
    return value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4
