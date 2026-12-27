// nurelcode --allow-all, or NURELCODE_ALLOW_ALL=1 for scripts: for one launch, main runs without
// permission prompts (src/config.js). It is never saved: a reload repeats it as the launch's own
// choice, and /restart starts again with the launch's arguments and environment. Coders, reviewers
// and the council keep their limits, which refuse rather than ask.
export const ALLOW_ALL_VARIABLE = "NURELCODE_ALLOW_ALL"
export const ALLOW_ALL_NOTICE = "Allow-all: main runs without permission prompts this session (coders keep their limits)"
// The saved case (nurelcode permissions skip on, src/permissions.js): said at every launch in that folder.
export const SKIP_NOTICE = "Permission prompts are off in this project, as you saved: main and chat agents run without asking (denies, coders' limits, production steps and testing.json trust stay). nurelcode permissions skip off turns them on"
// Beside the chat prompt and on the home screen, in the theme's warning colour, while it is on.
export const ALLOW_ALL_MARKER = "allow-all"
