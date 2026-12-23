# GLORIFIER Docker image

Repository: [glorifier/glorifier on Docker Hub](https://hub.docker.com/r/glorifier/glorifier)  
Source: [GLORIFIER7/GLORIFIER](https://github.com/GLORIFIER7/GLORIFIER)

## Build locally

From the repository root:

```sh
docker build --pull -t glorifier/glorifier:local .
docker run --rm -p 3000:3000 --env-file .env glorifier/glorifier:local
```

Only provide environment variables the deployment actually needs. Do not bake secrets into the image or build arguments. The application listens on port 3000 by default; set `PORT` if your deployment requires a different port.

Check the application health endpoint:

```sh
curl --fail http://127.0.0.1:3000/api/health
```

When `DATABASE_URL` is configured, this endpoint returns an unhealthy HTTP status if the database probe fails. The separate `/api/health/ready` endpoint requires a configured and reachable database.

## Release policy

The Docker workflow follows these gates:

1. Pull requests build the image and scan it for unfixed-excluded CRITICAL and HIGH OS/library vulnerabilities. A finding fails the job.
2. Publishing is considered only after the `GLORIFIER CI` workflow succeeds for a push to `main`.
3. The exact commit that passed CI is checked out, built, and scanned before Docker Hub authentication.
4. A passing scan and configured Docker Hub credentials are required before publishing the `latest`, package-version, and source-SHA tags.
5. No image is published from a pull request. The workflow does not deploy the image to a production service.

## Continuous build identity and release notes

The current workflow publishes snapshots of CI-validated `main` commits. The `latest` and package-version tags are moving aliases, not immutable release identities. Source-specific tags `sha-<full-commit>` and `0.0.0-<full-commit>` identify the intended source revision but can still be republished; use the registry content digest to pin the exact image. Do not treat a mutable `0.2.1` tag as a unique immutable release or signed release tag.

A read-only [Docker Hub tag inventory](https://hub.docker.com/v2/repositories/glorifier/glorifier/tags/?page_size=100) on 2026-12-23 reported these observed source-specific images:

| Source revision | Image digest | User-facing change summary |
|---|---|---|
| [`1e8d8cd48f5beef0be027e851fa6d78ac81f0a45`](https://github.com/GLORIFIER7/GLORIFIER/commit/1e8d8cd48f5beef0be027e851fa6d78ac81f0a45) | `sha256:19fe62cc9a6861f16ff65e694e9a4ddc79996f3e62a98c30918ddff5b06d0abd` | PR [#1517](https://github.com/GLORIFIER7/GLORIFIER/pull/1517) separates rapid and full infrastructure probes and serializes failure recovery; it changes CI governance, not the application API. No application migration introduced by that PR. |
| [`c58392564fc6350c68db4ce19bc44a2af6bf796b`](https://github.com/GLORIFIER7/GLORIFIER/commit/c58392564fc6350c68db4ce19bc44a2af6bf796b) | `sha256:091d292d2af282105454e1b9947bd805cc43f2360e2cc598bf39df3cbfcab361` | PR [#1512](https://github.com/GLORIFIER7/GLORIFIER/pull/1512) documents the published standalone npm SDK. Documentation-only change; no application migration introduced by that PR. |

For an exact image use `docker pull glorifier/glorifier@sha256:19fe62cc9a6861f16ff65e694e9a4ddc79996f3e62a98c30918ddff5b06d0abd` rather than relying on a moving alias. These registry observations establish a tag-to-digest mapping at the observation time, not the result of pulling or independently reproducing image bytes. They do not assert the image is free of vulnerabilities.

Formal user-facing container releases need reviewed release notes and a distinct immutable identity before publication; see [release and change-control policy](wiki/Releases-and-Change-Control.md). A complete historic image-release inventory and vulnerability disposition have not been established. Do not infer all container release-note criteria are satisfied by the two observations above.

## Required repository secrets

Configure these under **Settings → Secrets and variables → Actions**:

- `DOCKERHUB_USERNAME`: Docker Hub account username that can push to `glorifier/glorifier`.
- `DOCKERHUB_TOKEN`: a Docker Hub access token with only the permissions needed to push to that repository.

Do not use a Docker Hub account password. If either secret is absent or the account cannot push to the repository, publishing fails closed. A green GitHub workflow does not by itself prove that the Docker Hub repository is public, that a tag is pullable, or that a deployed container is healthy; verify those separately.

## Runtime notes

- Run as a non-root user (Distroless UID `65532` for the primary image; UID `10001` for the Ubuntu runtime image).
- Container health checks use `/api/health`.
- `.dockerignore` excludes local environment files, credentials, dependency folders, and generated artifacts.
- Production images use Node.js 24; the Ubuntu image pins Node.js 24.22.2, and `package.json` declares a minimum of Node.js `24.12.0`.
- The primary image runs the compiled `dist/server.cjs` entrypoint. Development-only `tsx` is excluded from production dependencies.
- Pull-request CI builds all three container variants, verifies the primary image runtime Node version, smoke-tests the Ubuntu runtime health endpoint, and blocks HIGH/CRITICAL Trivy findings for each image. The permanent orchestrator image uses only the Node.js built-in runtime APIs, with Node and Ubuntu image digests pinned, no npm dependency tree, and a fixed non-root UID.
- The workflow blocks publishing on CRITICAL/HIGH vulnerability findings that Trivy reports under its configured policy. It does not claim that a scan proves the absence of all vulnerabilities.
