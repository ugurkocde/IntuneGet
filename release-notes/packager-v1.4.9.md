# IntuneGet Packager 1.4.9

## Job selection

An archived or cancelled job could still start and publish an app twice, or block newer jobs. With a direct Supabase connection, the packager now skips these jobs when looking for work, claiming jobs or recovering stalled jobs. Only jobs still in the packaging stage can return to the queue. In API mode, upgrade the server to 0.8.8 for these checks.

## Direct Supabase reporting

When reporting a successful deployment with an Intune app ID, the packager checks for an existing history entry for the job. It can restore a missing entry even if the job already shows as deployed. It retries temporary history errors without running the deployment again. Status updates skip jobs returned to the queue.

A local packager connected directly to Supabase does not update the Update Only deployment record. It cannot reliably reuse a deployed Update Only app or retry a failed one separately. A retry can create a second Update Only app. Use API mode for automatic retries and check Intune before retrying.

The Supabase client is now 2.121.0.

## Machine MSIX and APPX installs

New packages request provisioning for all regions on Windows clients when the provisioning command supports it. On Windows Server or when the check fails, the command runs without the regions option. This applies in both API and direct Supabase modes.

## Compatibility and upgrade

Packager 1.4.9 uses the same server API as 1.4.8. You can install it with server 0.8.7. Server 0.8.8 also accepts 1.4.8. For recovery of interrupted reports in API mode, upgrade the server to 0.8.8.

For a direct Supabase connection, apply all database migrations, including `033_reliable_upload_history.sql`. Without the `archived_at` column added by that migration, the packager cannot claim any jobs.

For a global installation, stop the packager, keep its configuration, run `npm install -g @ugurkocde/intuneget-packager@1.4.9`, then restart it. Check the version with `intuneget-packager --version`.

**Full changelog**: https://github.com/ugurkocde/IntuneGet/compare/packager-v1.4.8...packager-v1.4.9
