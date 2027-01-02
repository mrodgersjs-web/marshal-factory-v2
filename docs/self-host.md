# Self-hosting Marshal Factory V2

Upstream runs every part of the factory on Render: sandboxes, workflows, Postgres and the dashboard. This fork adds a
second backend for each of the two Render-only pieces, so the same application runs on one Linux host with Docker and no
Render account. Nothing about the Render path changed; both backends are selected by environment variables and Render is
the default.

## What is deployed (2026-12-21)

| Piece | Where | Unit |
|---|---|---|
| Event store | Postgres 17 in Docker, `127.0.0.1:5433` | container `factory-db` |
| Dashboard | `/opt/factory/apps/web`, `next start` on `127.0.0.1:3456` | `factory-web.service` |
| Workflow host | Render CLI's local task server on `:8120`, running `apps/workflows/src/index.ts` | `factory-workflows.service` |
| Reconcile | `bun apps/reconcile/src/index.ts` every minute | `factory-reconcile.timer` |
| Sandbox hop | forwards the sandbox network gateway `:3457` to `127.0.0.1:3456` | `factory-sandbox-hop.service` |
| Sandboxes | Docker containers on the `factory-sandboxes` network | driven by the workflow host |

The dashboard is published on the tailnet only: `https://rig-hostinger-2.tail4d96b3.ts.net:8448/`.

## The two backends

**Sandboxes.** `packages/sandbox/src/docker-api.ts` implements the same `SandboxApi` the Render SDK's sandboxes client
does, over the Docker daemon. One sandbox is one container kept alive with `sleep infinity`; a snapshot is a committed
image; ids keep Render's `sbx-`, `sbg-`, `snp-` shapes so every branded parser upstream accepts them.
`packages/sandbox/src/backend.ts` picks the backend: `FACTORY_SANDBOX_BACKEND=docker` for Docker, anything else for
Render. Without the variable an unconfigured deploy fails with `RENDER_API_KEY is not set`, never with a silent
container.

**Task starts.** Render's own CLI ships a local task server that needs no account and no login: `render workflows dev`
registers the real task functions and runs them on the host. The SDK reaches it with `useLocalDev`, which is upstream's
own local path. It stores runs in memory, so a restart of `factory-workflows.service` loses run history; the event log
in Postgres is unaffected.

## Snapshot timing

Render's snapshot API is asynchronous: it answers `creating` and the client polls for up to 20 minutes. The Docker
backend does the same, because committing a base snapshot writes about 4.8 GB and the client bounds a single call to
60 seconds. Answering synchronously made every real base build fail with a call timeout.

## Reaching the model from a sandbox

A job's agent calls the model through the dashboard's `/api/llm`, which authenticates each call with a per-turn token
and meters it. On a tailnet host `tailscaled` refuses a connection that does not arrive on the tailnet interface, and
the dashboard binds loopback, so neither is reachable from a container. `factory-sandbox-hop.service` gives the sandbox
network a plain HTTP listener, and `FACTORY_SANDBOX_LLM_URL` tells the turn to use it. The token and the metering are
unchanged. `FACTORY_PUBLIC_URL` still governs sign-in, webhooks and job links.

## What the Docker backend does not enforce

Render applies a per-sandbox egress allow-list at its network edge. Docker on a single host cannot do per-container DNS
allow-listing without a proxy, so `networkPolicy` is recorded and echoed back but a sandbox starts with ordinary
networking. Job code and agent output run on the same host as the factory. This is why the backend is opt-in.

## Environment

`/opt/factory/.env` on the host holds the deployment's values, mode 600. Required for a self-hosted run:

| Variable | Why |
|---|---|
| `DATABASE_URL` | the event store |
| `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` | session signing and the sign-in base URL |
| `FACTORY_PUBLIC_URL` | the dashboard's public URL; there is no Render web service to ask |
| `FACTORY_ENCRYPTION_KEY` | seals credentials, at least 32 characters |
| `FACTORY_OWNER_GITHUB_LOGIN` | the only account that may sign in as owner |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | the GitHub OAuth app sign-in uses |
| `FACTORY_SANDBOX_BACKEND=docker` | selects the Docker sandbox backend |
| `FACTORY_DOCKER_BASE_IMAGE` | the image a sandbox starts from before a base snapshot exists |
| `FACTORY_WORKFLOW_SLUG` | the slug the local task server was started with |
| `RENDER_API_KEY` | any non-empty placeholder; the local server does not check it |
| `FACTORY_SANDBOX_LLM_URL` | optional; the model URL a sandbox can reach |

## Before a job can run

1. **A GitHub OAuth app** with the homepage and callback URLs the sign-in page prints. Until then the dashboard answers
   `Sign-in is not configured` and every page redirects to sign-in.
2. **A model credential.** The dashboard's proxy forwards to `https://api.anthropic.com` with `ANTHROPIC_API_KEY`, or a
   Claude connection saved on the Connect page.
3. **A GitHub App** installed on the repositories jobs may clone, set up from `/setup/github-app`.
4. **The base snapshot**, built once by `buildBaseSnapshot`; a real build produced
   `snp-4de6480afb57af263801` at 4.79 GB on 2026-12-21. An earlier image disappeared from the host (cause not found), so
   the idle containers `factory-keep-snapshot` and `factory-keep-base` hold both images in use, which makes
   `docker image prune` skip them. After a new base build, recreate `factory-keep-snapshot` from the new image.

## Checks

```sh
bunx tsc --noEmit -p tsconfig.json && bunx tsc --noEmit -p apps/web/tsconfig.json
bunx eslint --max-warnings 0 .
bun test packages/sandbox
```

`bun test` in full needs Docker and a working `ps`; this sandbox's `ps` is a stub, so the Postgres-backed suites fail
here on untouched upstream code too.
