# A video made ready for where a project uses it (src/plugins/blender/run.js videoConvert runs it with
# Blender headless):
#   blender -b --factory-startup --python-exit-code 1 -P convert.py -- VIDEO TARGET FOLDER POSTER REPORT
# Blender reads VIDEO with its own FFmpeg (no system ffmpeg), puts it and its sound on the video
# sequencer and renders it into FOLDER as TARGET wants it: "web" an MP4 with H.264 video and AAC sound,
# which every browser plays; "godot" an Ogg file with Theora video and Vorbis sound, the only video
# Godot 4 plays itself; "poster" nothing but POSTER. Size and frame rate stay the video's, colors as they are (Standard view
# transform). POSTER, unless "-", gets its first frame as a PNG. REPORT is a JSON summary: the file
# written, size, frame rate, frames, duration and whether sound came along.
import json
import os
import sys

import bpy

FORMATS = {
    "web": ("MPEG4", "H264", "AAC"),
    "godot": ("OGG", "THEORA", "VORBIS"),
}


def main():
    args = sys.argv[sys.argv.index("--") + 1:]
    video, target, folder, poster, report = args[0], args[1], args[2], args[3], args[4]
    if target not in FORMATS and target != "poster":
        raise ValueError(f"target is web, godot or poster, not {target}")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    clip = bpy.data.movieclips.load(video)
    width, height = clip.size
    if not width or not height or clip.frame_duration < 1:
        raise ValueError("Blender could not read any frame of the video")
    scene = bpy.context.scene
    editor = scene.sequence_editor_create()
    # Blender 4.4 renamed the sequencer's strips; 5.x has only the new name.
    strips = editor.strips if hasattr(editor, "strips") else editor.sequences
    strip = strips.new_movie("video", video, 1, 1)
    frames = strip.frame_final_duration
    fps = clip.fps or scene.render.fps
    # A video without sound gives a sound strip with no sample rate (or none at all): it is removed.
    try:
        track = strips.new_sound("sound", video, 2, 1)
        sound = getattr(track.sound, "samplerate", 0) > 0
        if not sound:
            strips.remove(track)
    except Exception:
        sound = False
    render = scene.render
    render.resolution_x, render.resolution_y, render.resolution_percentage = width, height, 100
    # Blender plays fps / fps_base frames a second: a whole fps alone would make a 29.97 fps video
    # 30 fps, drifting from its sound by about 0.6 s every 10 minutes.
    render.fps = max(1, int(round(fps)))
    render.fps_base = render.fps / fps
    scene.frame_start, scene.frame_end = 1, frames
    scene.view_settings.view_transform = "Standard"
    if poster != "-":
        render.image_settings.file_format = "PNG"
        scene.frame_set(1)
        render.filepath = poster
        bpy.ops.render.render(write_still=True)
    if target == "poster":
        # Only the first frame: nothing is encoded.
        with open(report, "w") as out:
            json.dump({"file": None, "target": target, "width": width, "height": height, "fps": fps, "frames": frames, "seconds": round(frames / fps, 2), "sound": sound}, out)
        return
    container, codec, audio = FORMATS[target]
    settings = render.image_settings
    # Blender 5 chooses video output by media type; 4.x had FFMPEG among the image formats.
    if "media_type" in settings.bl_rna.properties:
        settings.media_type = "VIDEO"
    settings.file_format = "FFMPEG"
    ffmpeg = render.ffmpeg
    ffmpeg.format, ffmpeg.codec = container, codec
    ffmpeg.constant_rate_factor = "HIGH"
    ffmpeg.ffmpeg_preset = "GOOD"
    ffmpeg.audio_codec = audio if sound else "NONE"
    if sound:
        ffmpeg.audio_channels = "STEREO"
        ffmpeg.audio_mixrate = 48000
    render.use_file_extension = True
    render.filepath = os.path.join(folder, "converted")
    bpy.ops.render.render(animation=True)
    written = [name for name in os.listdir(folder) if name.startswith("converted")]
    if len(written) != 1:
        raise ValueError(f"Blender wrote {written or 'nothing'} instead of one video")
    with open(report, "w") as out:
        json.dump({"file": os.path.join(folder, written[0]), "target": target, "width": width, "height": height, "fps": fps, "frames": frames,
                   "seconds": round(frames / fps, 2), "sound": sound}, out)


main()
