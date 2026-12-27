#!/usr/bin/env node
// post|wait|unread|log --exchange DIR; --shim prints a compatible bin/collab.mjs.
import { collabCLI } from "../src/collab-cli.js"

process.exitCode = await collabCLI()
