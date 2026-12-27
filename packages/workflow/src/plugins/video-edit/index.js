// The video edit plugin (src/plugins/catalog.js): videos in the project remade by the video-to-video
// model Nurel Connect serves as @video-edit, using their motion, camera and timing as guidance.
// It is ready while a gateway set up here lists that role for this key
// (../connect.js roleState); the inference server behind the gateway decides what answers, and
// NurelCode keeps no settings for it. workflow_video_edit (./run.js) is main's in src/media-plugin.js
// and each coder's in src/team-tool-hooks.js.
export const videoEdit = {
  id: "video-edit",
  title: "Video editing",
  description: "Videos in the project remade by the video-to-video model Nurel Connect serves as @video-edit: available modes and limits depend on the active editor",
  provides: "video-to-video editing",
  needs: { role: "@video-edit" },
  async state(context = {}) {
    return (await import("../connect.js")).roleState(context, "video-edit")
  },
  tools: { main: ["workflow_video_edit"], coder: ["workflow_video_edit"] },
  guidance: {
    main: "Use workflow_video_edit for the modes and reference frames the active editor offers. Check storyboard action studio for live limits. When offered, set motion.control to layout for framing or depth for spatial guidance. Prepare painted frames with workflow_image as needed. Select a supported source range, cover the full requested duration and check subjects, camera motion, timing and sound after editing. Verify joins for longer edits. target web or godot makes it ready to play there, as workflow_video's does. Swapping a real person's likeness needs the user's explicit go-ahead first. Never call a video API or install a video tool yourself.",
    with: { ffmpeg: "When precise timing or camera motion matters and edit mode is offered, plan timed beats, make or use a short rough animation and inspect it first with workflow_video_check. For storyboard motion, use action preview. Wait for user approval in /screens before action prepare and generation. Use that clip as source_video with previs true and a matching still for appearance. Compare both sheets in /screens. Fix the guide for staging errors, and finish local corrections without regenerating the whole shot." },
    team: "For delegated edits, give the coder the approved source, mode, reference frames and output path once inputs are available in its worktree.",
  },
  artifacts: [{ kind: "video", label: "a few frames of each remade video, read by Blender or the browser, under the task that made it" }],
}
