# IntuneGet Packager 1.4.10

## Restart behavior

**Review saved Restart behavior before upgrading.** Each automatic update creates a new Win32 app. If you saved **Force** earlier, the next version requires a restart. Change the setting before upgrading if you do not want that restart.

In API mode and with a direct Supabase connection, the packager used to suppress restarts for every new Win32 app. It now applies the saved setting when it creates the app.

- **Force** requires a restart.
- **Prompt** and the older **Defer** setting let the installer return code determine whether a restart is needed.
- Other values, including a missing setting, suppress restarts.

The packager generates the same installation and removal scripts as 1.4.9. Apps already in Intune keep their settings.

## Compatibility and upgrade

The server API and job format are unchanged. You can install 1.4.10 with server 0.8.8. Server 0.8.9 also accepts packager 1.4.9.

For a global installation, stop the packager and keep its configuration. Run `npm install -g @ugurkocde/intuneget-packager@1.4.10`, then restart it. Check the version with `intuneget-packager --version`.

[Full changelog](https://github.com/ugurkocde/IntuneGet/compare/packager-v1.4.9...packager-v1.4.10)
