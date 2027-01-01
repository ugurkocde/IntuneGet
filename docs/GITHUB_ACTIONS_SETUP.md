# GitHub Actions setup

IntuneGet sends packaging jobs to a private GitHub repository. A Windows runner downloads the installer, builds an IntuneWin package, uploads it to Intune and reports progress to your server.

## Upgrade an existing installation

Apply the database migrations (including `20261231230000_esp_profile_leases.sql` for Supabase) and deploy the web server first. Let active packaging runs finish, then replace the private repository's `.github/workflows/package-intunewin.yml` with the [updated template](../.github/workflows-reference/package-intunewin.yml). Existing copies do not update automatically.

The workflow uses the existing callback secret and HTTPS origin for `POST /api/package/esp-lease`. Allow this path through your reverse proxy. If coordination or verification fails, check the deployment warning and confirm profile membership in Intune before adding the app manually. The update also verifies assignment transfers before removing old assignments and records signed deployment results for callback recovery.

If you call `POST /api/package` directly for a same-app update, give each cart item a stable `id`. Reuse it when resubmitting after a lost response. Use a new item ID for a deliberate new deployment of the same version. Clients that omit the ID share one job per user, tenant, package, target app and version. Retry confirmed failures through the existing deployment.

On self-hosted Supabase installations, schedule an authenticated `GET /api/cron/cleanup-stale-jobs` every five minutes. Send `Authorization: Bearer <CRON_SECRET>` from the scheduler and keep the secret on the server. Vercel deployments already include this schedule. Verify that the endpoint returns HTTP 200 and can recover a signed result when a final callback is lost. Without the schedule, a job with an unknown result can stay in progress indefinitely.

## Set up the private repository

1. Create a private repository, enable Actions and restrict write access to trusted maintainers. Runs may contain tenant and app details.
2. Copy [the workflow template](../.github/workflows-reference/package-intunewin.yml) to `.github/workflows/package-intunewin.yml` on its default branch. The workflow includes the dependency policy and checks out the public packaging scripts at a pinned commit.
3. In the Entra app registration with the required [Intune permissions](SELF_HOSTING.md), add a federated credential for GitHub Actions. Select your private repository and its default branch. Use the audience `api://AzureADTokenExchange`. The workflow requests an OIDC token and needs no Azure client secret.
4. Under **Settings > Secrets and variables > Actions**, configure these repository settings.

| Name | Where to set it | Value |
| --- | --- | --- |
| `CALLBACK_SECRET` | Secrets | Same secret as on the server. For a new installation, generate it with `openssl rand -hex 32`. |
| `CALLBACK_ALLOWED_ORIGIN` | Variables | Exact HTTPS origin of the server callback URL, such as `https://apps.example.org`, without a path. |
| `AZURE_CLIENT_ID` | Variables or Secrets | Application (client) ID from Entra. If both exist, the secret takes precedence. |
| `RUNNER_WINDOWS` | Variables, optional | Leave unset for GitHub's `windows-2025` runner. Overrides must be JSON, such as `"windows-latest"` or `["self-hosted","Windows","X64"]`. |

For your own runner, register a dedicated Windows machine under **Settings > Actions > Runners**. Install Git and PowerShell 7.4 or later (`pwsh`, required to encrypt approval details in recovery receipts), match the labels above and allow outbound access to GitHub, installer sites, Microsoft services and your callback API. Keep other files out of the runner workspace because the workflow cleans it.

## Connect the server

Create a [fine-grained personal access token](https://github.com/settings/tokens) limited to the private repository. Grant **Contents** read and write for repository dispatch, **Actions** read and write to track and cancel runs, and **Checks** read to recover signed results from annotations. Update existing tokens as well. Store the token only on the server.

Set these server environment variables and restart IntuneGet. If the private repository uses a default branch other than `main`, also set `GITHUB_REF` on the server to that branch name so IntuneGet can find the runs.

```env
PACKAGER_MODE=github
GITHUB_OWNER=your-account-or-organization
GITHUB_WORKFLOWS_REPO=your-private-repository
GITHUB_PAT=your-token
CALLBACK_SECRET=same-value-as-the-actions-secret
```

## Workflow inputs

Start deployments in IntuneGet. There is no manual **Run workflow** form. The server sends a `repository_dispatch` event of type `package-app` with four groups in `client_payload`.

| Group | Fields |
| --- | --- |
| `job` | `jobId`, `tenantId`, `callbackUrl` |
| `app` | `wingetId`, `displayName`, optional `intuneDisplayName`, `description`, `publisher`, `version`, `architecture` |
| `installer` | `url`, `sha256`, `hashValidationMode`, `type`, `nestedInstallerType`, `nestedInstallerPath`, `silentSwitches`, `successCodes`, `packageDependencies`, `dependencyBundleSignature`, `uninstallCommand` |
| `config` | `updateMode`, `targetIntuneAppId`, `psadtConfig`, `detectionRules`, `requirementRules`, `assignments`, `categories`, `espProfiles`, `relationships`, `installScope`, `x64Only`, `forceCreate`, `sourceIntuneAppId`, `carryOverAssignments`, `removeAssignmentsFromPreviousApp`, `autoSupersede`, `supersedenceType` |

The server defaults to `strict` hash validation, which requires a trusted SHA-256 hash. The `calculate` mode requires HTTPS. For content updates, `updateMode: sameApp` requires the existing Win32 app ID in `targetIntuneAppId`. The workflow does not apply the optional `config.allowAvailableUninstall` setting.

## Upgrade an existing copy

Pause new deployments and let active jobs finish. Compare your private workflow with the template from the server release you are installing. Replace the entire file at the same path on the default branch, review the script pin and reapply any necessary local changes. Keep the run name and dispatch mappings intact. Check the settings above before resuming deployments.

## Verify the pipeline

1. Deploy a test app from IntuneGet to a test tenant. In Actions, find `Package <job ID>` and confirm the server receives progress and completion callbacks.
2. Record the Intune app ID. Update the same app to a newer version and confirm the content version changes while the ID stays the same. Remove the test app afterwards.

If no run appears, check the default branch, repository name, Actions settings and token permissions. For authentication failures, compare the federated credential with the repository and branch. For callback failures, check HTTPS reachability, the allowed origin and the shared secret.
