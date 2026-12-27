import path from "node:path"
import { setUserGoal } from "../../../src/goal.js"

await setUserGoal(path.join(process.argv[2], "project"), "Keep this synthetic project's goal details readable in a small terminal. ".repeat(12))
