// The video plugin (src/plugins/catalog.js): short videos made by the video model Nurel Connect serves
// as @video. It is ready while a gateway set up here lists that role for this key (its connect
// document says so; ../connect.js roleState), so the inference server behind the gateway decides
// what answers, and NurelCode keeps no settings for it. workflow_video (./run.js) is main's in
// src/media-plugin.js and each coder's in src/team-tool-hooks.js.
export const video = {
  id: "video",
  title: "Video generation",
  description: "Videos from a prompt or a reference image, made by the video model Nurel Connect serves as @video, with frames for review",
  provides: "video generation",
  needs: { role: "@video" },
  async state(context = {}) {
    return (await import("../connect.js")).roleState(context, "video")
  },
  tools: { main: ["workflow_video", "workflow_storyboard"], coder: ["workflow_video"] },
  guidance: {
    main: "Use workflow_video for simple standalone clips. Put only explicit requirements in intent and acceptance checks. Default audio false unless needed. Render the same GLB for exact identity. On hold use the returned take and retry template, never unpublished output. Try one repair then report unresolved holds. Story cutscenes share one storyboard even when each is a single take. Before delegation, generation or reuse, save workflow_storyboard with cast, numbered shots, action, camera, end states and visible checks. Verify reused footage. Review frames with the user and follow continuity notes. Set output only for the chosen take. Web video needs poster, autoplay muted loop playsinline. Godot uses .ogv in VideoStreamPlayer. Never install video tools or call APIs directly.",
    with: { "video-edit": "For precise action, camera movement or recurring subjects, direct motion before generation. Check workflow_storyboard action studio without a number. Use Studio if available. Otherwise render an editable animation (C++, Blender or the game engine), set motion.scene, motion.file and timed beats, then preview. Wait for approval in /screens. Use action prepare and pass its approved guide to workflow_video_edit with previs true. For longer approved guides use workflow_video with continuity high, shot and seconds. Omit quality for guided shots. Prefer depth for vehicles and machinery when offered. Plan physical interactions in Blender and continue wildlife from a reference frame. If blocked, report the missing capability before changing approach.",
      browser: "Check that a page plays its video with workflow_app_view.", godot: "Check a game's intro with workflow_godot.", image: "Make a video's first frame with workflow_image when its words or layout must be exact.",
      ffmpeg: "For a continuous 15–60 second shot use workflow_video with seconds, continuity high, quality standard, timed beats and audio as requested. Start beats at 0. Specify how motion evolves without repeating the setting. Keep the same project and original brief for redo. Check all joins and review holds. Words a viewer must read can also go over the finished video with workflow_video_compose, which also joins separate shots." },
    team: "Main owns the storyboard. Assign editable scenes and rough renders to a capable coder first. Include the shared plan and shot number in each brief. Never split a story into standalone plans to skip review.",
  },
  artifacts: [{ kind: "video", label: "a few frames of each video, read by Blender or the browser, under the task that made it" }],
}
