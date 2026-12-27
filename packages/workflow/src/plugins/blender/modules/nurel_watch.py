# What a workflow_blender script really exported, for NurelCode's checks: every call of the glTF
# exporter prints one NURELCODE_GLTF_EXPORT line with the file it wrote and the up axis it used,
# so a check reads the arguments as Python evaluated them, not the script's text (a string or a
# comment that names an argument is not an export). Imported before the script runs.
import json
import os

import bpy

MARK = "NURELCODE_GLTF_EXPORT"


class _Gltf:
    def __init__(self, real):
        self._real = real

    def __getattr__(self, name):
        return getattr(self._real, name)

    def __dir__(self):
        return dir(self._real)

    def __repr__(self):
        return repr(self._real)

    @property
    def __doc__(self):
        return self._real.__doc__

    def __call__(self, *args, **options):
        # bpy.path expands // paths but leaves ordinary relative paths alone. Capture the
        # script's current directory before calling the operator, not the launcher's later one.
        file = os.path.abspath(bpy.path.abspath(str(options.get('filepath', ''))))
        result = self._real(*args, **options)
        if "FINISHED" in result:
            print(f"{MARK} {json.dumps({'file': file, 'yup': bool(options.get('export_yup', True))})}", flush=True)
        return result


class _Exports:
    def __init__(self, real):
        self._real = real

    def __getattr__(self, name):
        operator = getattr(self._real, name)
        return _Gltf(operator) if name == "gltf" else operator


bpy.ops.export_scene = _Exports(bpy.ops.export_scene)
