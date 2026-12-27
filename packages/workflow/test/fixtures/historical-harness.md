# Historical producer for upgrade checks

The opt-in `compaction-upgrade-runtime.test.js` uses the old runtime with a frozen old harness to
produce its original sessions and prefix records. It then switches to the pinned runtime and
current harness to verify the migration. The current product does not need to support the old host.

Set `NURELCODE_TEST_LEGACY_WORKFLOW` to the `packages/workflow` directory of a separate immutable
checkout that pins 1.4.3. The loader
checks its pin before the fixture starts. Keep the existing `NURELCODE_TEST_LEGACY_RUNTIME`,
`NURELCODE_TEST_OPENCODE` and `NURELCODE_TEST_PLUGIN_MODULES` settings for the two binaries and
the current plugin API. All runtime processes and databases stay in the fixture's private folders.

The Node checks validate factory selection, pin refusal and observer payloads. The actual database
and prefix migration still requires the opt-in check on both real binaries.
