# A few frames of a video for review (src/plugins/blender/run.js videoFrames runs it with Blender headless):
#   blender -b --factory-startup --python-exit-code 1 -P frames.py -- VIDEO FOLDER REPORT COUNT
# Blender reads VIDEO with its own FFmpeg (no system ffmpeg), puts it on the video sequencer and
# renders COUNT evenly spaced frames to FOLDER as PNG at the video's size, with the Standard view
# transform so its colors stay as they are. REPORT is a JSON summary: size, frame rate, duration and
# each frame's file, frame number and time in seconds.
import json
import os
import sys

import bpy


def main():
    args = sys.argv[sys.argv.index("--") + 1:]
    video, folder, report, count = args[0], args[1], args[2], int(args[3])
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
    scene.render.resolution_x, scene.render.resolution_y, scene.render.resolution_percentage = width, height, 100
    scene.render.fps = max(1, int(round(fps)))
    scene.render.fps_base = scene.render.fps / fps
    scene.frame_start, scene.frame_end = 1, frames
    scene.render.image_settings.file_format = "PNG"
    scene.view_settings.view_transform = "Standard"
    shots = []
    for index in range(count):
        frame = 1 + min(frames - 1, int((index + 0.5) * frames / count))
        scene.frame_set(frame)
        scene.render.filepath = os.path.join(folder, f"frame-{index + 1}.png")
        bpy.ops.render.render(write_still=True)
        shots.append({"file": scene.render.filepath, "frame": frame, "time": round((frame - 1) / fps, 2)})
    with open(report, "w", encoding="utf-8") as handle:
        json.dump({"width": width, "height": height, "fps": fps, "frames": frames, "seconds": round(frames / fps, 2), "shots": shots}, handle)


main()
