import path from "node:path"
import { pluginHome } from "../homes.js"

// The browser plugin (src/plugins/catalog.js): a headless browser for looking at the app. It is
// ready when a browser workflow_app_view can use is there: NURELCODE_BROWSER, NurelCode's own pinned
// Chrome for Testing (./install.js, which add installs and remove removes), or a Chrome or Chromium
// found on this machine. The tools themselves live in the runtime's modules: workflow_app_view in
// src/view-plugin.js (main and chat agents), workflow_review_view in src/team-review-view.js.
export const browser = {
  id: "browser",
  title: "Browser",
  description: "A headless browser that looks at the running app: screenshots described by the vision model, console errors and failed requests",
  needs: { install: "the pinned Chrome for Testing headless shell, checked against its SHA-256 (about 100 MB)" },
  lock: async ({ env = process.env } = {}) => path.join((await import("./install.js")).browserHome(env), "install"),
  installs: ({ env = process.env } = {}) => [pluginHome("browsers", env)],
  async state({ env = process.env } = {}) {
    const { browserStatus, managedBrowser } = await import("./install.js")
    const { findBrowser } = await import("../../app-view.js")
    if (env.NURELCODE_BROWSER) {
      const found = await findBrowser(env)
      return found ? { state: "ready", detail: `Uses ${found} (NURELCODE_BROWSER).` }
        : { state: "broken", detail: `NURELCODE_BROWSER names ${env.NURELCODE_BROWSER}, which does not exist; correct or unset it.` }
    }
    const status = await browserStatus({ env }).then((text) => text.trim(), (error) => error.message)
    if (await managedBrowser({ env }).catch(() => undefined)) return { state: "ready", detail: status, installed: true }
    const found = await findBrowser(env)
    return found ? { state: "ready", detail: `Uses ${found}, found on this machine.\n${status}` }
      : { state: "not-installed", detail: `No Chrome or Chromium was found on this machine.\n${status}` }
  },
  async add({ env = process.env, method, progress, signal } = {}) {
    return (await import("./install.js")).installBrowser({ env, method, progress, signal })
  },
  async remove({ env = process.env } = {}) {
    return (await import("./install.js")).removeBrowser({ env })
  },
  async health({ env = process.env } = {}) {
    return (await import("./install.js")).browserHealth({ env })
  },
  tools: { main: ["workflow_app_view"], reviewer: ["workflow_review_view"] },
  guidance: {
    main: "For games and key web flows, write test/journey.json (nurelcode help testing). Run nurelcode testing play, fix failures and rerun. Before reporting UI work done, start the dev server and use workflow_app_view (a headless browser screenshot described by the vision model, plus console errors and failed requests). The browser is NurelCode's: when the browser here cannot start, the tool itself shows the user a permission prompt to install NurelCode's own, so call it without asking first; it never needs you to install a browser, system packages or shared libraries (apt, apt-get download, dpkg-deb, patchelf, LD_LIBRARY_PATH). If it cannot view, report why to the user instead of working around it.",
  },
  artifacts: [{ kind: "screenshot", label: "screenshots of the app (main) and of a task's candidate (its reviewer)" }],
}
