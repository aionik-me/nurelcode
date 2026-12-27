#!/bin/sh
# Runs NurelCode setup alone. On a new machine use ./install, which also offers to
# install Node.js 22+ with nvm before running this setup.
set -eu
if ! command -v node >/dev/null 2>&1; then
  echo 'Node.js 22+ is required: run ./install to set it up, or install it (https://nodejs.org) and run ./setup.sh again.' >&2
  exit 1
fi
task_script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$task_script_dir/packages/workflow/src/setup.js" "$@"
