import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { removeLast } from "./remove-last.js"

const DOCS = fileURLToPath(new URL("godot/docs/", import.meta.url))

// The one program standing in for Godot's editor in tests, in its own folder (bin). Each call's
// arguments go to calls.log in bin, check.gd's list too, and the path it ran as to exe.log (so a copy
// of it run from elsewhere still logs there). --version prints bin's version file; --import makes
// .godot/imported, a .uid beside each script without one and a .import beside each model, image or
// sound without one, unless the file holds UNIMPORTABLE; check.gd's list is answered file by file, a file
// holding BROKEN with a parse error at its line 2 and one holding GUESSED with a name Godot does not
// know, then each path of its second file answered ok when the file is there (a model, image or sound
// only with its .import); audit.gd and runner.gd copy the project's audit-fixture.json or runner-fixture.json to their
// --out; an export writes a build whose page is the project's page-fixture.html, else bin's page.html
// (options.page), else a plain page, printing the project's export-log.txt, and fails when
// export-fails is in the project or in bin;
// --doctool copies the fixture class reference into its folder unless bin holds no-dump; --editor
// writes a help cache under HOME unless bin holds no-help; docs.gd copies bin's help.json
// (options.help) to its output when given a cache that exists; any other script writes each argument
// as a file, or with "hang" starts a child and waits, or with "stall" logs a script error and idles
// ("late" after 3 MB of other lines), or with "flood" writes 70 MB to its log and idles.
// own says whether it stands for NurelCode's own Godot. Resolves the found Godot, with bin and its
// calls() and ran() logs.
export async function fakeGodot(t, { help = {}, page, own = true } = {}) {
  const bin = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-fake-godot-")))
  removeLast(t, bin)
  const executable = path.join(bin, "godot")
  await writeFile(path.join(bin, "version"), "4.7.2.stable.custom_build\n")
  await writeFile(path.join(bin, "help.json"), JSON.stringify(help))
  if (page !== undefined) await writeFile(path.join(bin, "page.html"), page)
  await writeFile(executable, `#!/bin/sh
bin='${bin}'
printf '%s\\n' "$*" >> "$bin/calls.log"
printf '%s\\n' "$0" >> "$bin/exe.log"
log=""; project=""; script=""; target=""; import=0; dump=""; editor=0
while [ $# -gt 0 ]; do
  case "$1" in
    --version) cat "$bin/version"; exit 0 ;;
    --log-file) log="$2"; shift 2 ;;
    --path) project="$2"; shift 2 ;;
    --import) import=1; shift ;;
    --script) script="$2"; shift 2 ;;
    --export-debug) target="$3"; shift 3 ;;
    --doctool) dump="$2"; shift 2 ;;
    --editor) editor=1; shift ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
say() { printf '%s\\n' "$1" >&2; if [ -n "$log" ]; then printf '%s\\n' "$1" >> "$log"; fi; }
if [ -n "$dump" ]; then
  if [ -f "$bin/no-dump" ]; then echo "ERROR: Argument supplied to --doctool must be a valid directory path." >&2; exit 0; fi
  cp -R '${DOCS}.' "$dump/"; exit 0
fi
if [ "$editor" = 1 ]; then
  if [ ! -f "$bin/no-help" ]; then mkdir -p "$HOME/Library/Caches/Godot"; echo cache > "$HOME/Library/Caches/Godot/editor_doc_cache-4.7.res"; fi
  exit 0
fi
if [ -n "$project" ]; then cd "$project" || exit 9; fi
if [ "$import" = 1 ]; then
  mkdir -p .godot/imported
  find . -name '*.gd' -not -path './.godot/*' | while IFS= read -r file; do if [ ! -f "$file.uid" ]; then echo uid > "$file.uid"; fi; done
  find . -type f \\( -name '*.glb' -o -name '*.gltf' -o -name '*.png' -o -name '*.jpg' -o -name '*.wav' -o -name '*.ogg' \\) -not -path './.godot/*' | while IFS= read -r file; do
    if [ ! -f "$file.import" ] && ! grep -q UNIMPORTABLE "$file"; then printf '[remap]\\nimporter="scene"\\n' > "$file.import"; fi
  done
  echo "[  50% ] first_scan_filesystem"
  exit 0
fi
if [ -n "$target" ]; then
  if [ -f export-fails ] || [ -f "$bin/export-fails" ]; then say "ERROR: No export template found at the expected path: /x/web_nothreads_debug.zip"; exit 1; fi
  if [ -f export-log.txt ]; then cat export-log.txt >&2; fi
  if [ -f page-fixture.html ]; then cp page-fixture.html "$target"; elif [ -f "$bin/page.html" ]; then cp "$bin/page.html" "$target"; else printf '<html>game</html>' > "$target"; fi
  printf 'pck' > "$(dirname "$target")/index.pck"; printf 'wasm' > "$(dirname "$target")/index.wasm"
  exit 0
fi
case "$script" in
  */check.gd)
    printf 'listed %s\\n' "$(tr '\\n' ' ' < "$1")" >> "$bin/calls.log"
    while IFS= read -r res || [ -n "$res" ]; do
      if grep -q BROKEN "\${res#res://}"; then say "SCRIPT ERROR: Parse Error: Unexpected identifier BROKEN."; say "          at: GDScript::reload ($res:2)"; say "NURELCODE_CHECK failed $res"
      elif grep -q GUESSED "\${res#res://}"; then say "SCRIPT ERROR: Parse Error: Identifier \\"WebSocketServer\\" not declared in the current scope."; say "          at: GDScript::reload ($res:3)"; say "NURELCODE_CHECK failed $res"
      else say "NURELCODE_CHECK ok $res"; fi
    done < "$1"
    if [ -n "$2" ]; then
      while IFS= read -r ref || [ -n "$ref" ]; do
        file="\${ref#res://}"
        case "$file" in *.glb|*.gltf|*.png|*.jpg|*.wav|*.ogg) if [ -f "$file.import" ]; then say "NURELCODE_REF ok $ref"; else say "NURELCODE_REF missing $ref"; fi ;;
          *) if [ -f "$file" ]; then say "NURELCODE_REF ok $ref"; else say "NURELCODE_REF missing $ref"; fi ;; esac
      done < "$2"
    fi ;;
  */audit.gd|*/runner.gd)
    out=""
    while [ $# -gt 0 ]; do if [ "$1" = "--out" ]; then out="$2"; fi; shift; done
    name=$(basename "$script" .gd)
    if [ -f "$name-fixture.json" ]; then cp "$name-fixture.json" "$out"; fi ;;
  */docs.gd) if [ -f "$1" ]; then cp "$bin/help.json" "$2"; else exit 1; fi ;;
  *)
    case "$1" in
      hang) sleep 60 & echo $! > "$2"; sleep 60 ;;
      stall) say "SCRIPT ERROR: Invalid call. Nonexistent function 'foo' in base 'Nil'."; say "   at: _initialize ($script:5)"; sleep 60 ;;
      late) yes 'frame 1 of a script that prints every frame' | head -c 3000000 >> "$log"; say "SCRIPT ERROR: Invalid call. Nonexistent function 'foo' in base 'Nil'."; say "   at: _initialize ($script:5)"; sleep 60 ;;
      flood) yes 'frame 1 of a script that prints every frame' | head -c 70000000 >> "$log"; sleep 60 ;;
      *) for name; do printf 'made' > "$name"; done; echo "ran $(basename "$script") $*" ;;
    esac ;;
esac
`, { mode: 0o755 })
  const lines = async (name) => (await readFile(path.join(bin, name), "utf8").catch(() => "")).split("\n").filter(Boolean)
  return { label: "fake Godot", executable, env: {}, own, bin, calls: () => lines("calls.log"), ran: () => lines("exe.log") }
}
