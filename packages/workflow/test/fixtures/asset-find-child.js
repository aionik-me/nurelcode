import { runAssetFind } from "../../src/asset-find.js"
import { assetTarget } from "./asset-target.js"

const [workspace, home, registry, sessionID] = process.argv.slice(2)
const result = await runAssetFind({ workspace, home, registry, args: { asset: "plane" }, target: assetTarget(), context: { sessionID } })
console.log(JSON.stringify(result.metadata))
