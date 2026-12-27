# Packaging workflow for self-hosted IntuneGet

Copy [package-intunewin.yml](package-intunewin.yml) to `.github/workflows/package-intunewin.yml` on the default branch of a private repository. Runs can contain tenant and app details. The template includes the dependency policy and checks out the public packaging scripts at a reviewed commit. No other files need to be copied.

## Configuration

- Set the Actions secret `CALLBACK_SECRET` to the same value as on the server.
- Set the Actions variable `CALLBACK_ALLOWED_ORIGIN` to the exact HTTPS origin of the callback API.
- Set `AZURE_CLIENT_ID` as an Actions variable or secret. A secret takes precedence. Configure a GitHub Actions federated credential on the Entra application for this repository and branch.
- Leave `RUNNER_WINDOWS` unset for `windows-2025`. For your own Windows runner, use a JSON array of labels such as `["self-hosted","Windows","X64"]`.

The server sends a `package-app` repository dispatch with `job`, `app`, `installer` and `config` data. Jobs run one at a time per tenant. Keep the run name `Package <job ID>` so the server can locate the run.

## Upgrading

Before enabling new deployments, replace the private workflow with the template from the matching server release. Review local changes and the pinned scripts, then follow the [setup and verification guide](/docs/GITHUB_ACTIONS_SETUP.md). An older copy may create a new app when asked to update an existing one.
