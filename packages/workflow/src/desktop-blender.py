"""One Blender process per environment. A probe always uses the factory scene."""
import bpy
import json
import sys
import time

scene = bpy.context.scene
output, requested = sys.argv[sys.argv.index("--") + 1:]
probe = requested == "probe"
if probe:
    scene.render.engine = "CYCLES"
    scene.render.resolution_percentage = 100
    scene.render.resolution_x = scene.render.resolution_y = 64
    scene.cycles.samples = 2
    scene.cycles.use_denoising = False

backend = "scene"
if scene.render.engine == "CYCLES":
    backend = "CPU"
    scene.cycles.device = "CPU"
    if requested != "CPU":
        settings = bpy.context.preferences.addons["cycles"].preferences
        for kind in (["OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"] if probe else [requested]):
            try:
                settings.compute_device_type = kind
                settings.refresh_devices()
            except (TypeError, ValueError, RuntimeError):
                continue
            if any(device.type == kind for device in settings.devices):
                for device in settings.devices:
                    device.use = device.type == kind
                scene.cycles.device = "GPU"
                backend = kind
                break
        if not probe and backend != requested:
            raise RuntimeError("Selected device unavailable. Run nurelcode desktop gpu again.")

scene.render.image_settings.file_format = "PNG"
scene.render.filepath = output
started = time.monotonic()
if "FINISHED" not in bpy.ops.render.render(write_still=True):
    raise RuntimeError("Blender did not finish the render")
print("NUREL_RENDER " + json.dumps({"backend": backend, "ms": round(1000 * (time.monotonic() - started))}))
