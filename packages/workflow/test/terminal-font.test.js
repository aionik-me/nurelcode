import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { detectTerminalFont, parseJsonc } from "../src/terminal-font.js"
import { detectGlyphTier } from "../src/font-tier.js"
import { archivedFont, fontFile } from "./fixtures/font-files.js"
import { removeLast } from "./fixtures/remove-last.js"

// Each case gets a fake root (system folders, /proc, /mnt/c) and a fake home inside it; commands
// answer from a table, so nothing reads this machine's settings.
async function machine(t, files = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-terminal-font-"))
  removeLast(t, root)
  await Promise.all(Object.entries(files).map(async ([file, content]) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await writeFile(path.join(root, file), content)
  }))
  return { root, home: path.join(root, "home/user") }
}

const commands = (table) => {
  const calls = []
  const run = async (command, args) => {
    calls.push([command, ...args].join(" "))
    return table[[command, ...args].join(" ")]
  }
  return Object.assign(run, { calls })
}

const plist = (body) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">${body}</plist>`
const data = (buffer) => `<data>${buffer.toString("base64").replace(/(.{52})/g, "$1\n\t")}</data>`
const andale = fontFile({ names: { family: "Andale Mono", full: "Andale Mono", postscript: "AndaleMono" }, ranges: [[0x20, 0x7e], [0xa0, 0xff]] })

test("Terminal.app: the default profile's archived NSFont, found by its PostScript name in the font folders, at most medium confidence", async (t) => {
  const { root, home } = await machine(t, { "System/Library/Fonts/Supplemental/Andale Mono.ttf": andale, "System/Library/Fonts/Other.ttf": fontFile({ names: { family: "Other" } }) })
  const run = commands({ "defaults export com.apple.Terminal -": plist(`<dict>
    <key>Default Window Settings</key><string>Homebrew</string>
    <key>Startup Window Settings</key><string>Homebrew</string>
    <key>Window Settings</key><dict>
      <key>Basic</key><dict><key>Font</key>${data(archivedFont("SFMono-Regular", 11))}</dict>
      <key>Homebrew</key><dict><key>Font</key>${data(archivedFont("AndaleMono", 12))}<key>name</key><string>Homebrew</string></dict>
    </dict></dict>`) })
  const font = await detectTerminalFont({ env: { TERM_PROGRAM: "Apple_Terminal" }, platform: "darwin", root, home, run })
  // The Default and Startup Window Settings name the profile new windows get, not this window's.
  assert.deepEqual(font, { terminal: "apple-terminal", profile: "Homebrew", font: "AndaleMono", size: 12, source: 'Terminal profile "Homebrew"', confidence: "medium",
    file: path.join(root, "System/Library/Fonts/Supplemental/Andale Mono.ttf"), family: "Andale Mono" })
  assert.deepEqual(run.calls, ["defaults export com.apple.Terminal -"], "read with defaults export; nothing is written")
})

test("Terminal.app: a profile without a font uses Terminal's SF Mono; unreadable settings say so with low confidence", async (t) => {
  const { root, home } = await machine(t)
  const plain = commands({ "defaults export com.apple.Terminal -": plist("<dict><key>Default Window Settings</key><string>Pro</string><key>Startup Window Settings</key><string>Basic</string><key>Window Settings</key><dict><key>Pro</key><dict/></dict></dict>") })
  const font = await detectTerminalFont({ env: { TERM_PROGRAM: "Apple_Terminal" }, platform: "darwin", root, home, run: plain })
  assert.equal(font.font, "SFMono-Regular")
  assert.equal(font.profile, "Pro")
  assert.equal(font.confidence, "medium")
  const { root: withFont } = await machine(t, { "System/Library/Fonts/SFNSMono.ttf": fontFile({ names: { family: "SF Mono", postscript: "SFMono-Regular" } }) })
  const broken = await detectTerminalFont({ env: { TERM_PROGRAM: "Apple_Terminal" }, platform: "darwin", root: withFont, home, run: commands({}) })
  assert.deepEqual([broken.font, broken.assumed, broken.confidence], ["SFMono-Regular", true, "low"], "only Terminal's own default, assumed")
  assert.equal(broken.file, undefined, "an assumed font is not looked up as if it were the one in use")
})

test("iTerm2: the session's profile (ITERM_PROFILE), and its non-ASCII font when it uses one", async (t) => {
  const { root, home } = await machine(t)
  const run = commands({ "defaults export com.googlecode.iterm2 -": plist(`<dict>
    <key>Default Bookmark Guid</key><string>A</string>
    <key>New Bookmarks</key><array>
      <dict><key>Guid</key><string>A</string><key>Name</key><string>Default</string><key>Normal Font</key><string>Monaco 12</string></dict>
      <dict><key>Guid</key><string>B</string><key>Name</key><string>Work</string><key>Normal Font</key><string>Menlo-Regular 13</string>
        <key>Use Non-ASCII Font</key><true/><key>Non Ascii Font</key><string>JetBrainsMono-Regular 14.5</string></dict>
    </array></dict>`) })
  const work = await detectTerminalFont({ env: { TERM_PROGRAM: "iTerm.app", ITERM_PROFILE: "Work" }, platform: "darwin", root, home, run })
  assert.deepEqual([work.profile, work.font, work.size, work.confidence], ["Work", "JetBrainsMono-Regular", 14.5, "high"])
  assert.match(work.source, /non-ASCII font/)
  const fallback = await detectTerminalFont({ env: { LC_TERMINAL: "iTerm2" }, platform: "darwin", root, home, run })
  assert.deepEqual([fallback.profile, fallback.font, fallback.size, fallback.confidence], ["Default", "Monaco", 12, "medium"])
})

test("kitty, Alacritty, Ghostty and WezTerm: their config files; kitty, Ghostty and WezTerm draw box lines, blocks and braille themselves", async (t) => {
  const { root, home } = await machine(t, {
    "home/user/.config/kitty/kitty.conf": "# font\nfont_family      JetBrains Mono\nfont_size 13.0\n",
    "home/user/.config/alacritty/alacritty.toml": "[window]\nopacity = 1\n\n[font.normal]\nfamily = \"Hack\"\nstyle = \"Regular\"\n",
    "home/user/.config/ghostty/config": "theme = dark\nfont-family = \"Fira Code\"\nfont-family = Symbols\n",
    "home/user/.wezterm.lua": "local wezterm = require 'wezterm'\nreturn { font = wezterm.font_with_fallback({ 'Iosevka Term', 'Noto Color Emoji' }) }\n",
  })
  const run = commands({})
  const kitty = await detectTerminalFont({ env: { KITTY_WINDOW_ID: "1", TERM: "xterm-kitty" }, platform: "darwin", root, home, run })
  assert.deepEqual([kitty.terminal, kitty.font, kitty.size, kitty.confidence], ["kitty", "JetBrains Mono", 13, "medium"])
  assert.deepEqual(kitty.draws, [[0x2500, 0x257f], [0x2580, 0x259f], [0x2800, 0x28ff]])
  const alacritty = await detectTerminalFont({ env: { ALACRITTY_WINDOW_ID: "1" }, platform: "darwin", root, home, run })
  assert.deepEqual([alacritty.terminal, alacritty.font], ["alacritty", "Hack"])
  assert.deepEqual(alacritty.draws, [[0x2500, 0x257f], [0x2580, 0x259f]], "Alacritty draws box lines and blocks, not braille")
  assert.equal((await detectTerminalFont({ env: { TERM_PROGRAM: "ghostty" }, platform: "darwin", root, home, run })).font, "Fira Code", "the first font-family draws")
  assert.equal((await detectTerminalFont({ env: { TERM_PROGRAM: "WezTerm" }, platform: "darwin", root, home, run })).font, "Iosevka Term")
  const bare = await machine(t)
  assert.equal((await detectTerminalFont({ env: { TERM_PROGRAM: "ghostty" }, platform: "darwin", root: bare.root, home: bare.home, run })).font, "JetBrains Mono", "Ghostty's built-in default")
  assert.equal((await detectTerminalFont({ env: { KITTY_WINDOW_ID: "1" }, platform: "darwin", root: bare.root, home: bare.home, run })).font, "Menlo", "kitty's macOS default")
})

test("GNOME Terminal: the default profile's font through gsettings, located by fontconfig as the terminal does", async (t) => {
  const { root, home } = await machine(t)
  const profile = "org.gnome.Terminal.Legacy.Profile:/org/gnome/terminal/legacy/profiles:/:b1dcc9dd-5262-4d8d-a863-c897e6d979b9/"
  const run = commands({
    "gsettings get org.gnome.Terminal.ProfilesList default": "'b1dcc9dd-5262-4d8d-a863-c897e6d979b9'\n",
    [`gsettings get ${profile} use-system-font`]: "false\n",
    [`gsettings get ${profile} font`]: "'DejaVu Sans Mono Bold 11'\n",
    "fc-match -f %{family[0]}\n%{file} DejaVu Sans Mono Bold": "DejaVu Sans Mono\n/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
  })
  const font = await detectTerminalFont({ env: { GNOME_TERMINAL_SERVICE: ":1.80", VTE_VERSION: "7600" }, platform: "linux", root, home, run })
  assert.deepEqual([font.terminal, font.font, font.size, font.family, font.file, font.confidence],
    ["gnome-terminal", "DejaVu Sans Mono Bold", 11, "DejaVu Sans Mono", "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf", "medium"])
  const system = commands({
    "gsettings get org.gnome.Terminal.ProfilesList default": "'b1dcc9dd-5262-4d8d-a863-c897e6d979b9'\n",
    [`gsettings get ${profile} use-system-font`]: "true\n",
    "gsettings get org.gnome.desktop.interface monospace-font-name": "'Source Code Pro 10'\n",
  })
  const desktop = await detectTerminalFont({ env: { GNOME_TERMINAL_SCREEN: "/org/gnome/Terminal/screen/1" }, platform: "linux", root, home, run: system })
  assert.equal(desktop.font, "Source Code Pro")
  assert.match(desktop.source, /desktop's monospace font/)
})

test("Konsole: the default profile's Font; an unknown Linux terminal: fontconfig's monospace, low confidence", async (t) => {
  const { root, home } = await machine(t, {
    "home/user/.config/konsolerc": "[Desktop Entry]\nDefaultProfile=Mine.profile\n",
    "home/user/.local/share/konsole/Mine.profile": "[Appearance]\nColorScheme=Breeze\nFont=Hack,10,-1,5,50,0,0,0,0,0\n",
  })
  const konsole = await detectTerminalFont({ env: { KONSOLE_VERSION: "230805" }, platform: "linux", root, home, run: commands({}) })
  assert.deepEqual([konsole.terminal, konsole.profile, konsole.font, konsole.size], ["konsole", "Mine", "Hack", 10])
  const unknown = await detectTerminalFont({ env: { TERM: "xterm-256color" }, platform: "linux", root, home,
    run: commands({ "fc-match -f %{family[0]}\n%{file} monospace": "DejaVu Sans Mono\n/usr/share/fonts/DejaVuSansMono.ttf" }) })
  assert.deepEqual([unknown.terminal, unknown.family, unknown.file, unknown.confidence], ["unknown", "DejaVu Sans Mono", "/usr/share/fonts/DejaVuSansMono.ttf", "low"])
})

const settings = `{
  // Windows Terminal writes comments and allows trailing commas.
  "defaultProfile": "{2c4de342-38b7-51cf-b940-2309a097f518}",
  "profiles": {
    "defaults": { "font": { "face": "Cascadia Code", "size": 11 } },
    "list": [
      { "guid": "{61c54bbd-c2c6-5271-96e7-009a87ff44bf}", "name": "Windows PowerShell" },
      { "guid": "{2c4de342-38b7-51cf-b940-2309a097f518}", "name": "Ubuntu", "source": "Windows.Terminal.Wsl", "font": { "face": "Consolas, Segoe UI Emoji" }, },
    ],
  },
}`

test("WSL in Windows Terminal: the profile's face from settings.json under the Windows user, found in Windows' fonts", async (t) => {
  const consolas = fontFile({ names: { family: "Consolas", full: "Consolas", postscript: "Consolas" }, ranges: [[0x20, 0x7e]] })
  const { root, home } = await machine(t, {
    "proc/version": "Linux version 5.15.153.1-microsoft-standard-WSL2",
    "mnt/c/Users/alice/AppData/Local/Packages/Microsoft.WindowsTerminal_8wekyb3d8bbwe/LocalState/settings.json": settings,
    "mnt/c/Windows/Fonts/consola.ttf": consolas,
    "mnt/c/Windows/Fonts/arial.ttf": fontFile({ names: { family: "Arial" } }),
  })
  const run = commands({})
  const font = await detectTerminalFont({ env: { WT_SESSION: "abc", WSL_DISTRO_NAME: "Ubuntu", LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" }, platform: "linux", root, home, run })
  assert.deepEqual([font.terminal, font.profile, font.font, font.size, font.family, font.confidence], ["windows-terminal", "Ubuntu", "Consolas", 11, "Consolas", "medium"])
  assert.equal(font.file, path.join(root, "mnt/c/Windows/Fonts/consola.ttf"), "found by its name table, not its file name")
  assert.match(font.source, /Microsoft\.WindowsTerminal_8wekyb3d8bbwe\/LocalState\/settings\.json/)
  assert.deepEqual(run.calls, [], "Windows' fonts are searched, not fontconfig's")
  // Without LOCALAPPDATA passed in, Windows says who the user is.
  const asked = commands({ "cmd.exe /d /c echo %LOCALAPPDATA%": "C:\\Users\\alice\\AppData\\Local\r\n" })
  const tab = await detectTerminalFont({ env: { WT_SESSION: "abc", WT_PROFILE_ID: "{61C54BBD-C2C6-5271-96E7-009A87FF44BF}" }, platform: "linux", root, home, run: asked })
  assert.deepEqual([tab.profile, tab.font, tab.confidence], ["Windows PowerShell", "Cascadia Code", "high"], "WT_PROFILE_ID names this tab's profile; it uses the defaults' face")
})

test("WSL: Windows Terminal without settings assumes Cascadia Mono; without WT_SESSION it is the legacy console", async (t) => {
  const { root, home } = await machine(t, { "proc/version": "Linux version 4.4.0-19041-Microsoft" })
  const plain = await detectTerminalFont({ env: { WT_SESSION: "abc", USERPROFILE: "C:\\Users\\alice" }, platform: "linux", root, home, run: commands({}) })
  assert.deepEqual([plain.terminal, plain.font, plain.assumed, plain.confidence], ["windows-terminal", "Cascadia Mono", true, "low"])
  const legacy = await detectTerminalFont({ env: { TERM: "xterm-256color" }, platform: "linux", root, home, run: commands({}) })
  assert.deepEqual([legacy.terminal, legacy.font, legacy.confidence], ["windows-console", undefined, "low"])
})

test("WSL: only the current Windows user's Terminal settings and fonts are read, never another account's by date", async (t) => {
  const alice = "{11111111-1111-1111-1111-111111111111}"
  const bob = "{22222222-2222-2222-2222-222222222222}"
  const wt = (guid, face) => JSON.stringify({ defaultProfile: guid, profiles: { list: [{ guid, name: "Ubuntu", font: { face } }] } })
  const { root, home } = await machine(t, {
    "proc/version": "Linux version 5.15.153.1-microsoft-standard-WSL2",
    "mnt/c/Users/Alice/AppData/Local/Microsoft/Windows Terminal/settings.json": wt(alice, "Andale Mono"),
    "mnt/c/Users/Bob/AppData/Local/Microsoft/Windows Terminal/settings.json": wt(bob, "Menlo"),
    // Andale Mono covers the basic tier: Latin-1, curly quotes, the bullet and the ellipsis.
    "mnt/c/Users/Alice/AppData/Local/Microsoft/Windows/Fonts/andale.ttf": fontFile({ names: { family: "Andale Mono", postscript: "AndaleMono" },
      ranges: [[0x20, 0x7e], [0xa0, 0xff], [0x2018, 0x2019], [0x201c, 0x201d], [0x2022, 0x2022], [0x2026, 0x2026]] }),
    "mnt/c/Users/Bob/AppData/Local/Microsoft/Windows/Fonts/menlo.ttf": fontFile({ names: { family: "Menlo", postscript: "Menlo-Regular" } }),
  })
  // Bob's settings are the newer.
  const { utimes } = await import("node:fs/promises")
  await utimes(path.join(root, "mnt/c/Users/Alice/AppData/Local/Microsoft/Windows Terminal/settings.json"), 1000, 1000)
  await utimes(path.join(root, "mnt/c/Users/Bob/AppData/Local/Microsoft/Windows Terminal/settings.json"), 2000, 2000)
  const read = []
  const readText = async (file) => { read.push(file); return (await import("node:fs/promises")).readFile(file, "utf8").catch(() => undefined) }
  const env = { WT_SESSION: "s", WT_PROFILE_ID: alice, WSL_DISTRO_NAME: "Ubuntu", USERPROFILE: "C:\\Users\\Alice", LANG: "en_US.UTF-8" }
  const font = await detectTerminalFont({ env, platform: "linux", root, home, run: commands({}), readText })
  assert.deepEqual([font.font, font.profile, font.confidence, font.family], ["Andale Mono", "Ubuntu", "high", "Andale Mono"], "Alice's own profile, by WT_PROFILE_ID")
  assert.match(font.source, /Users\/Alice\//)
  assert.equal(font.file, path.join(root, "mnt/c/Users/Alice/AppData/Local/Microsoft/Windows/Fonts/andale.ttf"), "found in her fonts")
  assert.ok(read.every((file) => !file.includes("/Users/Bob/")), "Bob's settings are never read")
  // A WSLENV /p path names her too.
  const passed = await detectTerminalFont({ env: { ...env, USERPROFILE: undefined, LOCALAPPDATA: "/mnt/c/Users/Alice/AppData/Local" }, platform: "linux", root, home, run: commands({}) })
  assert.equal(passed.font, "Andale Mono")
  // Nobody identified: no settings, and no tier richer than an unknown font's.
  const nobody = await detectTerminalFont({ env: { WT_SESSION: "s", WT_PROFILE_ID: alice }, platform: "linux", root, home, run: commands({ "cmd.exe /d /c echo %LOCALAPPDATA%": "%LOCALAPPDATA%\r\n" }) })
  assert.deepEqual([nobody.terminal, nobody.font, nobody.confidence], ["windows-terminal", undefined, "low"])
  assert.match(nobody.source, /could not be identified/)
  assert.equal((await detectGlyphTier("auto", { env: { WT_SESSION: "s", WT_PROFILE_ID: alice, LANG: "en_US.UTF-8" }, platform: "linux", root, home, run: commands({}) })).tier, "box")
  assert.equal((await detectGlyphTier("auto", { env, platform: "linux", root, home, run: commands({}), readText })).tier, "basic", "Alice's Andale Mono measures basic")
})

test("WSL: this tab's profile is found in whichever of the user's Terminals has it; without it, several Terminals leave a low-confidence guess", async (t) => {
  const alice = "{11111111-1111-1111-1111-111111111111}"
  const other = "{22222222-2222-2222-2222-222222222222}"
  const wt = (guid, face) => JSON.stringify({ defaultProfile: guid, profiles: { list: [{ guid, name: "Ubuntu", font: { face } }] } })
  const local = "mnt/c/Users/Alice/AppData/Local"
  const stable = `${local}/Packages/Microsoft.WindowsTerminal_8wekyb3d8bbwe/LocalState/settings.json`
  const preview = `${local}/Packages/Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe/LocalState/settings.json`
  const { root, home } = await machine(t, {
    "proc/version": "Linux version 5.15.153.1-microsoft-standard-WSL2",
    [stable]: wt(alice, "Andale Mono"),
    [preview]: wt(other, "Menlo"),
    // Menlo covers everything: measured, it would lift the tier to full.
    "mnt/c/Windows/Fonts/menlo.ttf": fontFile({ names: { family: "Menlo", postscript: "Menlo-Regular" }, ranges: [[0x20, 0xfffd]] }),
  })
  const { utimes } = await import("node:fs/promises")
  await utimes(path.join(root, stable), 1000, 1000)
  await utimes(path.join(root, preview), 3000, 3000)
  const env = { WT_SESSION: "s", WT_PROFILE_ID: alice, WSL_DISTRO_NAME: "Ubuntu", LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local", LANG: "en_US.UTF-8" }
  const tab = await detectGlyphTier("auto", { env, platform: "linux", root, home, run: commands({}) })
  assert.deepEqual([tab.font.font, tab.font.confidence, tab.tier], ["Andale Mono", "high", "basic"], "the older stable Terminal holds this tab's profile")
  assert.match(tab.font.source, /Microsoft\.WindowsTerminal_8wekyb3d8bbwe/)
  // No WT_PROFILE_ID, or one in neither: the newest settings' profile, said to be a guess.
  for (const id of [undefined, "{33333333-3333-3333-3333-333333333333}"]) {
    const guess = await detectGlyphTier("auto", { env: { ...env, WT_PROFILE_ID: id }, platform: "linux", root, home, run: commands({}) })
    assert.deepEqual([guess.font.font, guess.font.confidence, guess.font.file, guess.tier], ["Menlo", "low", undefined, "box"], `${id ?? "no id"}: a guessed Menlo is neither measured nor lifts the tier`)
    assert.match(guess.font.source, /WindowsTerminalPreview.*the newest of 2 Terminals' settings; (none has this tab's profile|this tab's profile is not named)/)
  }
})

test("SSH hides the font; tmux and screen report the terminal they were started in, at most medium confidence", async (t) => {
  const { root, home } = await machine(t)
  const run = commands({ "defaults export com.apple.Terminal -": plist(`<dict><key>Default Window Settings</key><string>Homebrew</string><key>Window Settings</key><dict><key>Homebrew</key><dict><key>Font</key>${data(archivedFont("AndaleMono", 12))}</dict></dict></dict>`) })
  const ssh = await detectTerminalFont({ env: { SSH_TTY: "/dev/ttys004", SSH_CONNECTION: "10.0.0.2 51000 10.0.0.3 22", TERM_PROGRAM: "Apple_Terminal" }, platform: "darwin", root, home, run })
  assert.deepEqual([ssh.terminal, ssh.font, ssh.confidence], ["ssh", undefined, "low"])
  assert.deepEqual(run.calls, [], "nothing local is read for a remote terminal")
  const tmux = await detectTerminalFont({ env: { TMUX: "/tmp/tmux-501/default,1,0", TERM: "tmux-256color", TERM_PROGRAM: "tmux", __CFBundleIdentifier: "com.apple.Terminal" }, platform: "darwin", root, home, run })
  assert.deepEqual([tmux.terminal, tmux.font, tmux.confidence], ["apple-terminal", "AndaleMono", "medium"])
  assert.match(tmux.source, /the terminal tmux was started in/)
  const unknown = await detectTerminalFont({ env: { STY: "1234.pts-0", TERM: "screen" }, platform: "darwin", root, home, run })
  assert.deepEqual([unknown.terminal, unknown.confidence], ["screen", "low"])
  const console = await detectTerminalFont({ env: { TERM: "linux", SSH_TTY: "/dev/pts/0" }, platform: "linux", root, home, run })
  assert.equal(console.terminal, "linux-console", "the Linux console's TERM reaches the remote end")
})

test("VS Code and its forks: the terminal font from the editor's settings.json", async (t) => {
  const { root, home } = await machine(t, {
    "home/user/Library/Application Support/Cursor/User/settings.json": "{ // mine\n \"editor.fontFamily\": \"'Fira Code', Menlo, monospace\", }",
  })
  const font = await detectTerminalFont({ env: { TERM_PROGRAM: "vscode", __CFBundleIdentifier: "com.todesktop.230313mzl4w4u92" }, platform: "darwin", root, home, run: commands({}) })
  assert.deepEqual([font.terminal, font.font], ["vscode", "Fira Code"])
  assert.deepEqual(font.draws, [[0x2500, 0x257f], [0x2580, 0x259f]], "xterm.js draws box lines and blocks itself")
})

test("settings.json with comments and trailing commas parses; anything else gives undefined", () => {
  assert.equal(parseJsonc(settings).profiles.list[1].name, "Ubuntu")
  assert.deepEqual(parseJsonc('{ "url": "http://x//y", /* note */ "a": [1, 2,], }'), { url: "http://x//y", a: [1, 2] })
  assert.equal(parseJsonc("{ broken"), undefined)
  assert.equal(parseJsonc(undefined), undefined)
})
