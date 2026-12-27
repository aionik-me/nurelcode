"""Bind named glTF transform tracks inside the existing Blender import slot."""
import json
import struct
import os

import numpy as np


def read_glb(file, metadata_only=False):
    # Blender decodes the donor directly. Read only its metadata here, and
    # load the target into one growable buffer for the bound result.
    with open(file, "rb") as stream:
        magic, version, size, length, kind = struct.unpack("<4s4I", stream.read(20))
        if (magic, version, size, kind) != (b"glTF", 2, os.fstat(stream.fileno()).st_size, 0x4e4f534a) or length > min(size - 20, 16 * 1024 * 1024):
            raise ValueError("Motion binding requires GLB 2.0 with bounded JSON")
        doc = json.loads(stream.read(length))
        if any("uri" in entry for key in ("buffers", "images") for entry in doc.get(key, [])):
            raise ValueError("Motion binding requires embedded GLB resources")
        binary = bytearray()
        if size > 20 + length:
            count = size - 28 - length
            if struct.unpack("<II", stream.read(8)) != (count, 0x004e4942):
                raise ValueError("Invalid GLB binary chunk")
            if not metadata_only:
                binary = bytearray(count)
                if stream.readinto(binary) != count:
                    raise ValueError("Truncated GLB binary chunk")
        return doc, binary


def hierarchy(nodes):
    parents = {}
    for i, node in enumerate(nodes):
        for child in node.get("children", []):
            if child in parents or not 0 <= child < len(nodes):
                raise ValueError("Ambiguous node hierarchy")
            parents[child] = i
    return parents


def binding(body, bank):
    nodes = body["nodes"]
    source = bank["nodes"]
    names = {}
    for i, node in enumerate(nodes):
        name = node.get("name")
        names[name] = i if name not in names else None
    parents, original = hierarchy(nodes), hierarchy(source)
    verified = {}
    used = set()

    def match(index):
        if index in verified:
            return verified[index]
        if not isinstance(index, int) or not 0 <= index < len(source):
            raise ValueError("Missing animation target")
        name = source[index].get("name")
        target = names.get(name)
        if not name or target is None or target in used:
            raise ValueError(f"Missing or ambiguous motion node {name!r}")
        used.add(target)
        a, b = source[index], nodes[target]
        for key, default in (("translation", [0]*3), ("rotation", [0, 0, 0, 1]), ("scale", [1]*3), ("matrix", np.eye(4).flatten())):
            x, y = np.array(a.get(key, default)), np.array(b.get(key, default))
            if x.shape != (len(default),) or y.shape != x.shape or not np.isfinite([x, y]).all():
                raise ValueError(f"Invalid rest transform on {name}")
            if not np.allclose(x, y, atol=0.0001) and not (key == "rotation" and np.allclose(x, -y, atol=0.0001)):
                raise ValueError(f"Rest transform differs on {name}. Retarget the clip first.")
        if parents.get(target) != (match(original[index]) if index in original else None):
            raise ValueError(f"Parent differs on {name}. Retarget the clip first.")
        verified[index] = target
        return target
    return match


def bind(model, options, dest):
    # Blender's GLB decoder handles meshopt and normalized integer channels. Only
    # selected float tracks are copied. Donor meshes and scene objects stay out.
    from io_scene_gltf2.io.imp.gltf2_io_binary import BinaryData
    from io_scene_gltf2.io.imp.gltf2_io_gltf import glTFImporter
    body, binary = read_glb(model)
    bank, _ = read_glb(options["source"], metadata_only=True)
    match = binding(body, bank)
    sizes = [v["byteLength"] for v in bank.get("bufferViews", [])]
    if any(size < 0 for size in sizes) or sum(sizes) > 256 * 1024**2:
        raise ValueError("Animation buffer views exceed 256 MiB")
    for view in bank.get("bufferViews", []):
        for key in ("EXT_meshopt_compression", "KHR_meshopt_compression"):
            ext = view.get("extensions", {}).get(key)
            if ext and (not 0 < ext["byteStride"] <= 256 or ext["count"] * ext["byteStride"] != view["byteLength"]):
                raise ValueError("Invalid compressed animation buffer size")
    reader = glTFImporter(options["source"], {"import_user_extensions": []})
    reader.read()
    reader.checks()
    timelines = {}
    views = body.setdefault("bufferViews", [])
    accessors = body.setdefault("accessors", [])
    animations = body.setdefault("animations", [])
    travel = []
    remaining = 2_000_000

    def decode(index, kind):
        nonlocal remaining
        if not isinstance(index, int) or not 0 <= index < len(bank["accessors"]):
            raise ValueError("Invalid motion accessor")
        item = bank["accessors"][index]
        if "bufferView" not in item or item["type"] != kind or not 0 < item["count"] <= remaining or "sparse" in item:
            raise ValueError("Unsupported motion keys or key budget exceeded")
        remaining -= item["count"]
        array = BinaryData.decode_accessor(reader, index).astype("<f4", order="C", copy=False)
        if not np.isfinite(array).all():
            raise ValueError("Nonfinite motion data")
        return array

    def append(array, kind):
        views.append({"buffer": 0, "byteOffset": len(binary), "byteLength": array.nbytes})
        binary.extend(memoryview(array).cast("B"))
        item = {"bufferView": len(views)-1, "type": kind, "componentType": 5126, "count": len(array)}
        if kind == "SCALAR":
            item.update(min=[float(array.min())], max=[float(array.max())])
        accessors.append(item)
        return len(accessors)-1

    for name in options["clips"]:
        clips = [a for a in bank["animations"] if a.get("name") == name]
        if len(clips) != 1 or any(a.get("name") == name for a in animations):
            raise ValueError(f"Missing or duplicate clip {name!r}")
        clip = clips[0]
        channels, samplers = [], []
        found = False
        for channel in clip["channels"]:
            target = channel["target"]
            node = match(target.get("node"))
            path = target["path"]
            if path not in ("rotation", "translation", "scale"):
                raise ValueError("Only TRS motion tracks can be bound")
            kind = "VEC4" if path == "rotation" else "VEC3"
            if not 0 <= channel["sampler"] < len(clip["samplers"]):
                raise ValueError("Unknown sampler")
            sampler = clip["samplers"][channel["sampler"]]
            mode = sampler.get("interpolation", "LINEAR")
            # Bones often share a clock. Validate and emit it only once,
            # while still charging every logical channel to the key limit.
            clock = sampler["input"]
            if type(clock) is not int:
                raise ValueError("Invalid timeline accessor")
            if clock in timelines:
                times, timeline = timelines[clock]
                remaining -= len(times)
            else:
                times = decode(clock, "SCALAR")
                if times[0, 0] < 0 or np.any(np.diff(times[:, 0]) <= 0):
                    raise ValueError(f"Invalid timeline for {name}")
                timeline = append(times, "SCALAR")
                timelines[clock] = times, timeline
            values = decode(sampler["output"], kind)
            if mode not in ("LINEAR", "STEP", "CUBICSPLINE") or len(values) != len(times)*(3 if mode == "CUBICSPLINE" else 1):
                raise ValueError(f"Invalid sampler for {name}")
            if name in options.get("in_place", []) and path == "translation" and body["nodes"][node]["name"] == options["travel_node"]:
                if mode != "LINEAR" or len(times) < 2 or found:
                    raise ValueError("Expected one linear travel track")
                delta = values[-1] - values[0]
                delta[1] = 0
                duration = float(times[-1, 0] - times[0, 0])
                values = values - (times - times[0]) / duration * delta
                if np.linalg.norm(delta) < 1e-6:
                    raise ValueError(f"No net travel in {name}. Keep this clip unchanged.")
                travel.append({"clip": name, "seconds": duration, "delta": delta.tolist()})
                found = True
            channels.append({"sampler": len(samplers), "target": {"node": node, "path": path}})
            samplers.append({"input": timeline, "output": append(values, kind), "interpolation": mode})
        if name in options.get("in_place", []) and not found:
            raise ValueError(f"No translation on the specified travel node for {name}")
        animations.append({"name": name, "channels": channels, "samplers": samplers})
    body["buffers"][0]["byteLength"] = len(binary)
    meta = json.dumps(body, allow_nan=False, separators=(",", ":")).encode()
    meta += b" " * (-len(meta) % 4)
    with open(dest, "xb") as out:
        out.write(struct.pack("<4s4I", b"glTF", 2, 28 + len(meta) + len(binary), len(meta), 0x4e4f534a))
        out.write(meta)
        out.write(struct.pack("<II", len(binary), 0x004e4942))
        out.write(binary)
    return travel
