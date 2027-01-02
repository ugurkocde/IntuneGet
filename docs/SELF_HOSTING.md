# Self-Hosting Guide

This guide covers deploying IntuneGet on your own infrastructure.

## Server diagnostics

Set `INTUNEGET_LOG_LEVEL` to `debug`, `info` (default), `warn`, or `error`, then restart the server. The level applies to existing server `console.log`, `info`, `warn`, `error`, and `debug` calls. It does not add debug messages where none exist; `trace`, `dir`, and `table` remain unchanged. Terminal arguments and stack formatting are preserved.

Set `INTUNEGET_LOG_DIR` to enable persistent server logs. Docker Compose defaults to `/data/logs` in the existing data volume. Other deployments have no file output unless this variable is set. The server creates the folder on its first accepted log line. Bind mounts must allow the container user (UID/GID 1001) to write there. Do not share a log directory between server processes.

`intuneget.log` rotates at 5 MiB, retaining three backups (`.1` through `.3`), for up to 20 MiB per process directory. The asynchronous queue is bounded; excess lines are dropped with a count. A filesystem failure disables file logging until restart and emits one error code on stderr. Requests continue normally. Build workers never create log files. Vercel and explicit hosted mode keep their existing console behavior and never write these files.

File lines redact credential patterns, URLs, email addresses and UUIDs and flatten line breaks. This is not a guarantee that arbitrary third party messages contain no personal information; restrict log access and treat logs as sensitive. Terminal output retains the existing call site redaction. POSIX folders/files use permissions 0750/0640 when created; Windows uses the directory ACL.

Next server request errors record the route pattern and numeric error digest without request URLs, headers or error contents. Root, global and dashboard page error boundaries also send a fixed area, an optional numeric digest and an optional error kind to `/api/diagnostics/page-error`. The browser selects a fixed category such as `dom_mutation`, `storage` or `auth`. Page error reports never send or log error names, messages, stacks or URLs. For `kind=chunk_load`, the log may include `reload=first` (about to reload), `reload=pending` (this page already requested a reload), `reload=repeat` (a previous page requested a reload within 60 seconds) or `reload=unavailable` (session storage could not be read or written). The timestamp stays in the browser. This diagnostic makes no database or Graph calls. Reports are limited to three per page load and five per minute per server process, so some events can be suppressed. It covers errors caught by these page boundaries, rather than every browser exception or a failure before the reporting JavaScript can run.

## Deployment Modes

IntuneGet supports two self-hosting modes:

| Mode | Packaging Pipeline | Best For |
|------|-------------------|----------|
| **GitHub Actions** (default) | GitHub Actions Windows runners | Simpler setup, no Windows server needed |
| **Local Packager** | Self-hosted Windows machine | True self-hosting, air-gapped environments |

An experimental [Azure DevOps pipeline](AZURE_DEVOPS_SETUP.md) also exists for standalone packaging, but it is not integrated with the web app.

## Prerequisites

Before you begin, ensure you have:

1. **Supabase Account** - [supabase.com](https://supabase.com) (required only when `DATABASE_MODE=supabase`)
2. **Microsoft Entra ID** - Access to create app registrations
3. **GitHub Account** - For the packaging pipeline (GitHub Actions mode only)
4. **Docker** (optional) - For containerized deployment
5. **Windows Machine** - For local packager mode only

## Deployment Options

### Option 1: Docker Compose (Recommended)

The simplest way to self-host IntuneGet.

```bash
# Clone the repository
git clone https://github.com/ugurkocde/IntuneGet.git
cd IntuneGet

# Copy environment template
cp .env.example .env.local

# Edit .env.local with your configuration (see Configuration section below)

# Start the application
docker-compose up -d
```

The application will be available at `http://localhost:3000`.

#### SQLite storage in Docker

With `DATABASE_MODE=sqlite`, the supplied Compose configuration stores the
database at `/data/intuneget.db` in the `intuneget-data` named volume. The image
prepares `/data` for the application's nonroot user, UID and GID 1001. Docker
copies that ownership into a new or empty named volume when the container is
created, allowing the first health check to initialize SQLite.

Rebuilding and recreating the container preserves the named volume and its
database. The image does not change ownership of existing data at startup.
Nonempty volumes retain their existing permissions; bind mounts use the host
directory's permissions and must allow UID 1001 to write. A custom container
user or `volume-nocopy` requires matching storage permissions.

For a manual `docker run`, set `DATABASE_PATH=/data/intuneget.db` and mount your
persistent volume at `/data` to use the same prepared directory.

> **Note on environment variables and Docker**: The Docker image is built without
> any `NEXT_PUBLIC_*` environment variables baked in. Instead, these values are
> injected at runtime when the container starts. This means you only need to
> set your variables in the `environment` section of `docker-compose.yml` (or
> in a `.env` file that Docker Compose loads). No build arguments or custom
> image builds are required. See
> [How Runtime Environment Injection Works](#how-runtime-environment-injection-works)
> for technical details.

### Option 2: Vercel

Deploy directly to Vercel for a managed hosting experience.

1. Fork the repository
2. Create a new project in Vercel
3. Connect your forked repository
4. Add environment variables in Vercel dashboard
5. Deploy

### Option 3: Manual Deployment

For other hosting providers or bare metal.

Prerequisites:

- **Node API 10 is required:** For the source installation below, use
  Node.js 22.14.0 or later in the 22.x line, Node.js 24.0.0 or later in the
  24.x line, or Node.js 26.0.0 or later. These versions also support the
  locked build and test tools. An [LTS release](https://nodejs.org/en/about/previous-releases)
  is recommended. The optional `better-sqlite3` dependency ships prebuilt
  binaries for Windows, macOS and Linux with glibc or musl, on x64 and arm64.
- Linux glibc prebuilds require glibc 2.34 or later and a `libstdc++`
  providing `GLIBCXX_3.4.29` or later. Ubuntu 22.04 and Debian 12 meet these
  requirements. Ubuntu 20.04 and Debian 11 cannot load these prebuilds;
  upgrade the host to a supported distribution before using SQLite mode.
- For `DATABASE_MODE=sqlite`, use one of these supported platforms and
  install `better-sqlite3`. Supabase mode can run without this optional
  dependency.

Use the lockfile install below with lifecycle scripts suppressed. Older npm
versions can invoke an implicit native build even when a prebuilt binary is
available; this installation path avoids that step. For SQLite mode, verify
that the database opens before building or starting the app. Supabase users
should skip the SQLite check below. No native compilation is needed
for the supplied binaries on the supported platforms above.

```bash
# Clone and install
git clone https://github.com/ugurkocde/IntuneGet.git
cd IntuneGet
npm ci --ignore-scripts

# SQLite mode only: verify support before building. Skip this in Supabase mode.
node -e "if (Number(process.versions.napi || 0) < 10) throw new Error('SQLite mode requires Node API 10'); const Database = require('better-sqlite3'); const db = new Database(':memory:'); console.log('SQLite', db.prepare('SELECT sqlite_version() AS version').get().version); db.close();"

# Build for production
npm run build

# Start production server
npm start
```

> **Note:** `npm run build` does **not** require a General Translation
> (generaltranslation.com) account. IntuneGet ships with its translations
> committed in `public/_gt`, and the build automatically skips the translation
> step when `GT_API_KEY` is unset. `GT_API_KEY` / `GT_PROJECT_ID` are only
> needed by maintainers regenerating translations after changing user-facing
> text - leave them empty for self-hosting.

For process management, use PM2:

```bash
npm install -g pm2
pm2 start npm --name "intuneget" -- start
pm2 save
```

## Configuration

### Required Environment Variables

| Variable | Description |
|----------|-------------|
| `DATABASE_MODE` | `supabase` (default) or `sqlite` |
| `NEXT_PUBLIC_AZURE_AD_CLIENT_ID` | Azure AD application ID |
| `AZURE_AD_CLIENT_SECRET` | Azure AD client secret (`AZURE_CLIENT_SECRET` also supported) |
| `NEXT_PUBLIC_URL` | Your application's public URL |

If `DATABASE_MODE=supabase`, also set:

| Variable | Description |
|----------|-------------|
| `NEXT_PUBLIC_SUPABASE_URL` | Your Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase anonymous key |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service role key |

If `DATABASE_MODE=sqlite`, also set:

| Variable | Description |
|----------|-------------|
| `PACKAGER_API_KEY` | Shared key between web app and local packager API mode |

Optional catalog snapshot overrides (sensible defaults, normally unset):

| Variable | Description |
|----------|-------------|
| `CATALOG_SNAPSHOT_BASE_URL` | HTTPS base URL to fetch `manifest.json` + `catalog.sqlite.gz` from. Defaults to the public `catalog-latest` GitHub release. |
| `CATALOG_SNAPSHOT_DIR` | Directory to store the downloaded snapshot. Defaults to the directory of `DATABASE_PATH` (e.g. `./data`). |
| `CATALOG_SNAPSHOT_FILE` | Path to a trusted local `catalog.sqlite` to use directly, skipping all downloading (fully offline). |

> **App catalog in SQLite mode**: when `DATABASE_MODE=sqlite` and Supabase is
> not configured, the app catalog (browse, search, categories, update detection,
> SCCM matching, and compact application QA results) is served from a
> **downloaded SQLite snapshot** instead of
> Supabase. On first use the app downloads `catalog.sqlite.gz` from the public
> `catalog-latest` GitHub release, verifies its sha256 against the published
> manifest, opens it read-only, and re-checks daily. Requirements: the optional
> `better-sqlite3` package installed (it is in the Docker image), a writable data
> directory, and outbound HTTPS to `github.com`. For a fully offline install,
> point `CATALOG_SNAPSHOT_FILE` at a snapshot you fetched yourself.
> QA results are refreshed by the catalog publisher and can therefore lag the
> canonical private QA JSON by up to one snapshot cycle. Older snapshots that
> do not contain the optional `qa_results` table remain compatible: apps simply
> appear as not QA tested until a newer snapshot is downloaded.
>
> Note: app update policies and their auto-update history are stored locally in
> SQLite. Manual package links and app claims also stay in SQLite and are
> reflected when refreshing unmanaged apps for the signed in tenant.
> Other Supabase-backed surfaces (dashboard history, notifications,
> automatic update triggering, and MSP features) still require Supabase; the
> catalog and update policies run Supabase-less.

### Notification Configuration

Email preferences, webhook configurations, and notification history require
Supabase. A deployment using only SQLite cannot store these settings.
**Settings → Notifications** shows which configuration is missing and links to
this section.

To enable notifications, complete the [Supabase setup](DATABASE_SETUP.md),
including its migrations, and configure the server environment variables
`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, and
`SUPABASE_SERVICE_ROLE_KEY`. Keep the service role key on the server.

For email delivery, also set `RESEND_API_KEY` and `RESEND_FROM_EMAIL`. The sender
must use a [domain verified with your Resend account](https://resend.com/docs/dashboard/domains/introduction). Restart the deployment after
changing its environment, then use **Settings → Notifications** to save your
preferences and send a test email. Webhook delivery does not require Resend.

### Pipeline Configuration

| Variable | Description |
|----------|-------------|
| `PACKAGER_MODE` | `github` (default) or `local` |
| `GITHUB_PAT` | Fine-grained token for the private workflow repository (required for github mode) |
| `GITHUB_OWNER` | GitHub username/org (required for github mode) |
| `GITHUB_WORKFLOWS_REPO` | Private repository containing packaging workflow (required for github mode) |
| `GITHUB_REF` | Set to the private repository’s default branch if it differs from `main` |
| `GITHUB_REPO` | Public repository name (optional, for reference) |
| `CALLBACK_SECRET` | Secret for webhook verification (github mode) |

### Optional Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `NEXT_PUBLIC_PLAUSIBLE_DOMAIN` | Plausible analytics domain | (disabled) |
| `BEEHIIV_API_KEY` | Newsletter integration | (disabled) |
| `AZURE_AUTH_MODE` | Set to `managed-identity` to authenticate via an Azure [managed identity](#managed-identity-no-client-secret) instead of a client secret | (client secret) |
| `AZURE_MANAGED_IDENTITY_CLIENT_ID` | Client id of a user-assigned managed identity (omit for system-assigned) | (system-assigned) |
| `INTUNEGET_DEPLOYER_GROUP_ID` | Object id of an Entra security group whose members can [deploy](#who-can-deploy) without an administrator role | (none) |

### Who can deploy

Deploying apps, changing app settings, managing update policies and editing SCCM migrations needs one of these Entra roles: Global Administrator, Privileged Role Administrator or Intune Administrator. Other accounts of your tenant can sign in and view data.

To let more people deploy, for example people with a custom Intune role, put them in a security group:

- **Without Supabase:** set `INTUNEGET_DEPLOYER_GROUP_ID` to the object id of the group and restart IntuneGet.
- **With Supabase:** an administrator chooses the group under **Settings > Permissions > Who can deploy**. The environment variable replaces this choice when it is set.

Use a security group with assigned members. Members of nested groups count as well, and everyone who can manage the members decides who can deploy. IntuneGet reads the membership with the `GroupMember.Read.All` application permission. Without that permission only administrators can deploy.

A role that was just activated, for example with Privileged Identity Management, takes effect after signing out and signing in again.

As an optional extra layer, you can limit [who can sign in](AZURE_AD_SETUP.md#who-can-use-intuneget) at all.

### Managed identity (no client secret)

If you self-host IntuneGet on Azure (App Service, Container Apps, AKS, or a VM),
you can authenticate to Microsoft Graph using the compute's **managed identity** -
no client secret, no token files, nothing to rotate. In this mode IntuneGet calls
Graph **as the managed identity**, so the identity itself must hold the Graph
permissions.

1. **Enable a managed identity** on your Azure compute (system-assigned is
   simplest) and note its object (principal) id.
2. **Grant the Graph app roles to the managed identity.** These are the same
   permissions the app registration uses. Example (Microsoft Graph PowerShell):

   ```powershell
   Connect-MgGraph -Scopes 'AppRoleAssignment.ReadWrite.All','Application.Read.All'
   $miId   = '<managed-identity-object-id>'
   $graph  = Get-MgServicePrincipal -Filter "appId eq '00000003-0000-0000-c000-000000000000'"
   foreach ($role in 'DeviceManagementApps.ReadWrite.All','DeviceManagementManagedDevices.Read.All','DeviceManagementServiceConfig.ReadWrite.All','DeviceManagementConfiguration.Read.All','GroupMember.Read.All') {
     $appRole = $graph.AppRoles | Where-Object { $_.Value -eq $role -and $_.AllowedMemberTypes -contains 'Application' }
     New-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $miId -PrincipalId $miId -ResourceId $graph.Id -AppRoleId $appRole.Id
   }
   ```

3. **Configure IntuneGet:** set `AZURE_AUTH_MODE=managed-identity` and leave
   `AZURE_AD_CLIENT_SECRET` empty. For a user-assigned identity also set
   `AZURE_MANAGED_IDENTITY_CLIENT_ID`. The same variables apply to the local
   packager.

When `AZURE_AUTH_MODE` is unset, IntuneGet uses the client secret exactly as
before, so existing deployments are unaffected. Managed identity is intended for
**single-tenant self-hosting** (your compute, managed identity, and Intune tenant
are the same organization); it does not apply to the hosted multi-tenant service.
The app registration is still used for interactive user sign-in.

## Setup Steps

### 1. Database Setup

See [DATABASE_SETUP.md](DATABASE_SETUP.md) for the supported migration procedure and detailed Supabase configuration. The `000_user_profiles.sql` migration is required for authentication and Microsoft token persistence.

Quick start:
1. Create a Supabase project at [supabase.com](https://supabase.com)
2. Apply the migrations from `supabase/migrations` in filename order, starting with `000_user_profiles.sql`
3. Copy the project URL and keys to your `.env.local`

### 2. Azure AD Setup

See [AZURE_AD_SETUP.md](AZURE_AD_SETUP.md) for detailed instructions.

Quick start:
1. Create a multi-tenant app registration
2. Add required API permissions
3. Create a client secret
4. Copy the client ID and secret to your `.env.local`

### 3. GitHub Actions Setup

Follow the [GitHub Actions setup guide](GITHUB_ACTIONS_SETUP.md) to configure the private workflow repository, Entra federated credential and server settings.

### 4. Configure Callback URL (GitHub Actions Mode)

After deployment, update:
1. `NEXT_PUBLIC_URL` in your environment variables
2. Redirect URIs in your Azure AD app registration
3. The `CALLBACK_ALLOWED_ORIGIN` variable in the private repository (the HTTPS origin of the callback URL, without a path)

### 5. Local Packager Setup (Optional - True Self-Hosting)

For true self-hosting without GitHub Actions dependency, use the local packager.

#### 5.1 Configure Web App for Local Mode

Set in your web app's environment:

```env
PACKAGER_MODE=local
```

#### 5.2 Install the Packager on Windows

On a Windows machine with Node.js 22 or later:

```bash
# Install globally
npm install -g @ugurkocde/intuneget-packager

# Or use npx
npx @ugurkocde/intuneget-packager
```

#### 5.3 Configure the Packager

Create a `.env` file in your packager working directory:

```env
# Recommended API mode (for sqlite web mode)
INTUNEGET_API_URL=https://your-intuneget-instance.com
PACKAGER_API_KEY=your-packager-api-key

# Azure AD (same credentials as web app)
AZURE_CLIENT_ID=your-client-id
AZURE_CLIENT_SECRET=your-client-secret

# Optional Supabase mode (for supabase web mode)
# SUPABASE_URL=https://your-project.supabase.co
# SUPABASE_SERVICE_ROLE_KEY=your-service-role-key

# Optional
PACKAGER_ID=packager-01
POLL_INTERVAL=5000
```

#### 5.4 Start the Packager

```bash
# Start with verbose logging
intuneget-packager --verbose

# Or run as a Windows service (see packager README)
```

#### 5.5 Verify Setup

Check the packager health endpoint:

```bash
curl https://your-intuneget-instance.com/api/packager/health
```

Expected response:
```json
{
  "status": "healthy",
  "mode": "local",
  "stats": {
    "activePackagers": 1,
    "queuedJobs": 0
  }
}
```

For more details, see the [Packager README](../packager/README.md).

## Automatic updates (SQLite mode)

In `DATABASE_MODE=sqlite`, update policies and their history are stored locally
(see the earlier note). To make them act, run the update check on a schedule and
let the local packager do the deployment.

1. Set `PACKAGER_MODE=local` so the self-hosted packager picks up queued jobs.
2. Set `CRON_SECRET` and call the check endpoint on a schedule:

```bash
curl -fsS -H "Authorization: Bearer $CRON_SECRET" \
  https://intune.example.com/api/cron/check-updates
```

The check compares every recorded deployment with the catalog, records available
updates, and queues a packaging job for each enabled `auto_update` policy whose
app is behind. The response reports `available`, `triggered`, `skipped`, and
`errors`.

Schedule it with any external scheduler, for example cron:

```cron
30 3 * * * curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://intune.example.com/api/cron/check-updates
```

or Windows Task Scheduler on the packager host. Recommended cadence is once or
twice a day, matching the catalog sync.

Differences from the hosted service: the self-hosted check uses the catalog
only (no live Intune query), and it does not run hosted QA, send
notifications, or require tenant consent. Rate limits and the failure circuit
breaker still apply, and jobs are created in `queued` state for the local
packager.

The on-demand refresh endpoint (`POST /api/updates/refresh`) runs the same
catalog check in SQLite mode.

## How Runtime Environment Injection Works

Next.js normally inlines `NEXT_PUBLIC_*` environment variables into the client
JavaScript bundle at **build time**. In a Docker deployment the image is built
once (without tenant-specific values), so those variables would be empty in the
browser.

IntuneGet solves this with a runtime injection mechanism:

1. The root `layout.tsx` (a server component) reads `process.env` at **request
   time** and renders a `<script>` tag that sets `window.__RUNTIME_CONFIG__`
   with the current value of `NEXT_PUBLIC_AZURE_AD_CLIENT_ID`.
2. Client-side code (`lib/runtime-config.ts`) calls `getPublicClientId()`,
   which checks `window.__RUNTIME_CONFIG__` first and falls back to
   `process.env` for Vercel and local development builds where the value is
   already inlined.

This means:

- **Docker / self-hosted**: Pass `NEXT_PUBLIC_AZURE_AD_CLIENT_ID` in the
  container's `environment` section. It will be read from the server process at
  runtime and forwarded to the browser automatically. No build arguments or
  custom Dockerfile changes are needed.
- **Vercel / local development**: The standard `NEXT_PUBLIC_*` build-time
  behavior works as usual. The runtime config layer is a transparent no-op.

---

## Reverse Proxy Configuration

### Nginx

```nginx
server {
    listen 80;
    server_name intuneget.yourdomain.com;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
```

### Caddy

```
intuneget.yourdomain.com {
    reverse_proxy localhost:3000
}
```

## SSL/TLS

For production deployments, always use HTTPS:

- **Vercel**: Automatic SSL
- **Docker + Caddy**: Automatic Let's Encrypt
- **Docker + Nginx**: Use certbot or similar

## Health Checks

The application exposes a health endpoint:

```bash
curl http://localhost:3000/api/health
```

Response:
```json
{
  "status": "degraded",
  "mode": "self-hosted",
  "services": {
    "database": true,
    "auth": true,
    "pipeline": false
  }
}
```

## Updating

To update your self-hosted instance:

```bash
# Pull latest changes
git pull origin main

# Rebuild and restart
docker-compose down
docker-compose build --no-cache
docker-compose up -d
```

## Troubleshooting

### Application won't start

1. Check environment variables are set correctly
2. Verify Supabase connection: `curl $NEXT_PUBLIC_SUPABASE_URL/rest/v1/`
3. Check logs: `docker-compose logs -f`

### Authentication issues

1. Verify Azure AD app registration is multi-tenant
2. Check redirect URIs match your deployment URL
3. Ensure admin consent was granted
4. If MSAL login redirects fail or the `client_id` parameter is missing from
   authentication URLs, confirm that `NEXT_PUBLIC_AZURE_AD_CLIENT_ID` is set
   in the Docker container's environment (see
   [How Runtime Environment Injection Works](#how-runtime-environment-injection-works))

### Packaging pipeline not working

1. Check the [token permissions](GITHUB_ACTIONS_SETUP.md#connect-the-server) for the private repository
2. Verify `GITHUB_WORKFLOWS_REPO` is configured and contains the packaging workflow
3. Verify `CALLBACK_SECRET` matches in both places

## Support

- GitHub Issues: [github.com/ugurkocde/IntuneGet/issues](https://github.com/ugurkocde/IntuneGet/issues)
- Documentation: [github.com/ugurkocde/IntuneGet/docs](https://github.com/ugurkocde/IntuneGet/tree/main/docs)

## Saved custom apps

SQLite installations can save reusable custom app definitions and use **Deploy new version** in the custom app form. Definitions stay in the configured SQLite database and are scoped to the signed in account and tenant. New versions still require a fresh installer URL, version and optional hash. See [Custom apps](CUSTOM_APPS.md).
