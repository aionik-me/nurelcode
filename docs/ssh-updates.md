# Update NurelCode over SSH without GitHub access

Use the self-contained updater on your Mac for a host that already runs
NurelCode from an archive. The file includes the release. The remote host
needs a managed NurelCode launcher, Node.js and a compatible runtime. It can
update without Git, GitHub access or a checkout.

## Run the update

1. Find the trusted `Update-NurelCode-*.command` file in Downloads. Each file
   installs the version in its name. It does not fetch newer releases.
2. In Terminal on your Mac, replace `user@host` with your SSH login or alias.
   Use the exact filename you downloaded. For beta.198, run

   ```sh
   ~/Downloads/Update-NurelCode-beta.198.command user@host
   ```

   You can also double-click the file and enter the SSH login when prompted.
   Enter your password at the SSH prompt if asked.
3. Wait for `Verified NurelCode` and the expected version, or `Already up to date`.
   Save the printed location of the previous launcher.
4. Reconnect from the Mac with

   ```sh
   nurelcode remote user@host
   ```

   Existing sessions can finish on their current version. Use `/restart` in
   the session after its current work finishes to load the new release.

**Keep both installation folders.** The updater unpacks the release beside
the original and switches the launcher after checking the new version.
The launcher still uses the original runtime and settings.

## Troubleshooting

- If the shell reports permission denied for a trusted updater file, run
  `chmod u+x ~/Downloads/Update-NurelCode-beta.198.command` using its actual filename.
- If SSH authentication fails, check `ssh user@host` from the same Mac first.
- If the updater finds multiple installations, put the intended launcher on
  the remote SSH command's PATH. Check with `ssh user@host 'command -v nurelcode'`.
- If the runtime is incompatible, stop and obtain a compatible installer.
  The beta.198 updater accepts earlier 0.7.0 betas with runtime 1.19.4 and
  Node.js 22 or newer. It refuses downgrades.
- If Git reports that the directory is not a repository, use the updater
  above. Initializing Git in the installation folder is unnecessary.
