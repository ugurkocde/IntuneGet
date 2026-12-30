# IntuneGet Packager 1.4.11

**With "Let Intune act on the return code", Intune can restart the device immediately on code 1641.** This also applies to the older Defer setting. Review saved restart behavior before building new packages.

These changes apply to packages built with 1.4.11 even when **Restart required after installation** is off.

- A nested EXE installer with a reviewed completion check now passes its own restart code, 1641 or 3010, to Intune. Version 1.4.10 did not pass on these restart requests and normally reported success (0).
- If a check fails after the package has stored a restart code or another accepted nonzero exit code, the package now reports failure 60001 instead of that code. Some deployments that previously appeared successful can now show as failed.

With the option on, a successful installation reports 3010 even if removing an older version returned 1641 or 3010, or a post-install command returned 1641. Only a 1641 from the new installer itself keeps the immediate restart code. With the option off, a 1641 from removal can still reach Intune.

## Win32 app settings

**Restart required after installation** is off by default. Turn it on for a Win32 app or save it in package defaults for new packages. It tells Intune a restart is needed after a successful install, including automatic updates, even when the installer does not request one. It does not add a restart request to skipped installations or uninstalls.

## Upgrade from 1.4.10

**Upgrade the local packager together with server 0.8.10.** Self-hosted installations using the local packager need 1.4.11 for the new restart option. Older packagers ignore it without warning.

For a global installation, stop the packager and keep its configuration. Run `npm install -g @ugurkocde/intuneget-packager@1.4.11`, then restart it. Confirm that `intuneget-packager --version` prints `1.4.11`.

[Full changelog](https://github.com/ugurkocde/IntuneGet/compare/packager-v1.4.10...packager-v1.4.11)
