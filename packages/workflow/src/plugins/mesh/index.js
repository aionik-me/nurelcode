// The mesh plugin (src/plugins/catalog.js): 3D models made from a picture or description by the mesh
// model Nurel Connect serves as @mesh. It is ready while a gateway set up here lists that role for
// this key in /v1/meshes/capabilities (../connect.js roleState), and keeps no settings for it. workflow_mesh (./run.js) is main's
// in src/media-plugin.js and each coder's in src/team-tool-hooks.js; with the Blender plugin ready its
// models are cleaned up, measured and rendered by workflow_blender's own code.
export const mesh = {
  id: "mesh",
  title: "3D models",
  description: "3D models (.glb) made from an image or description by the model Nurel Connect serves as @mesh, cleaned up and rendered in Blender",
  provides: "image-to-3D models and text-to-3D props",
  needs: { role: "@mesh" },
  async state(context = {}) {
    return (await import("../connect.js")).roleState(context, "mesh")
  },
  tools: { main: ["workflow_mesh"], coder: ["workflow_mesh"] },
  guidance: {
    main: "After required asset search, use workflow_mesh for static textured props with an isolated reference, or textured true with prompt when offered. Prompt alone gives a procedural draft. Include exact output, size_m and max_triangles. For strict limits subtract one triangle. For height set size_axis height. Check Y-up orientation and dimensions. Keep the first export until its replacement passes. Never call a 3D API directly.",
    with: {
      blender: "Blender cleanup enforces size and polygon limits. Check turntables in /screens. Repair the same GLB where possible. Use Blender for precise modular parts, pivots and rigs. Verify joint deformation in motion before accepting a character.",
      godot: "Use verify_godot true and retest edits in engine.",
    },
    team: "Main plans and searches before assigning the shared path. Judge candidates before none_fit. Choose by required geometry and materials. Verify the integrated version.",
  },
  artifacts: [{ kind: "render", label: "turntable renders of each model, with Blender, under the task that made it" }],
}
