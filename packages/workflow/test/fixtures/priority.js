import { getPriority } from "node:os"

// The nice level a NurelCode command inherits after lowering its priority. The increment adds
// to the level it inherited (a loaded runner may already be niced, as a coder at nice 5 that a
// heavy command lowers to 15), and the kernel caps the result at its lowest priority: 20 on macOS
// and the BSDs, 19 on Linux.
export const lowered = (increment) => Math.min(process.platform === "linux" ? 19 : 20, getPriority() + increment)
