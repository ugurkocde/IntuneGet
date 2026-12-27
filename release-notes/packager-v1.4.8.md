# IntuneGet Packager 1.4.8

## Progress and final results

In direct Supabase mode, the packager now saves progress messages in the field shown on the Uploads page. This also fixes a problem where sending a message with a successful result could leave the job looking unfinished ([#2596](https://github.com/ugurkocde/IntuneGet/pull/2596)).

In both API and direct Supabase modes, the packager retries a final report up to six times after a temporary connection or service failure. It resends the result without repeating the deployment. If reporting still fails, the packager logs the error. Check Intune before deploying again. Retries stop if the process exits ([#2604](https://github.com/ugurkocde/IntuneGet/pull/2604)).

## Generated packages

Jobs can specify an installation title pattern and, for supported installers, skip installation when the current version is already present. The packager also handles self-extracting ZIP downloads with a specified inner installer and preserves shared runtimes such as WebView2 when removing supported packages.

## Compatibility and upgrade

Packager 1.4.8 works with server 0.8.6 in SQLite API mode. Server 0.8.7 still accepts jobs and reports from packager 1.4.7. Upgrade both to use the new packaging options and reporting fixes together.

If you use Supabase, update the component that writes to the database. For a direct connection, install packager 1.4.8. If you connect through the server API, upgrade the server to 0.8.7 for the message fix.

After publication, stop the local service, keep its configuration, run `npm install -g @ugurkocde/intuneget-packager@1.4.8` for a global installation, then restart the service. Check the installed version with `intuneget-packager --version`.

**Full changelog**: https://github.com/ugurkocde/IntuneGet/compare/packager-v1.4.7...packager-v1.4.8
