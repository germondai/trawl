---
title: Quick Start
description: Get started with a native TRAWL app, a published Docker image, or the headless CLI.
---

# Quick Start

- **[Install the native app](/getting-started/apps)** to send requests and inspect responses on macOS, Windows, Linux, or Android.
- **[Run the Docker image](#run-the-published-docker-image)** to host the server in a container. See [Docker Compose](/deployment/docker-compose) for a Compose setup.
- **[Install the CLI](/getting-started/cli)** to run and manage a headless server from the terminal.
- **[Use the JavaScript SDK](/integrations/javascript-client)** to call a TRAWL instance from JavaScript or TypeScript.

## Run the published Docker image

With Docker running, start TRAWL from its published GHCR image:

```bash
docker run -d --name trawl \
  -p 127.0.0.1:8191:8191 \
  --shm-size=1gb \
  -e SESSION_CACHE_DRIVER=memory \
  ghcr.io/germondai/trawl:latest
```

This exposes the API on your machine at `http://127.0.0.1:8191`. For Redis, deployment options and
the image for older CPUs, see [Docker Compose](/deployment/docker-compose) and
[Standalone Containers](/deployment/standalone#scraper-api).

### Verify the server

The server warms its browser pool before it is ready. Follow the logs and check the health endpoint:

```bash
docker logs -f trawl
```

In another terminal, run:

```bash
curl -fsS http://127.0.0.1:8191/health
```

A JSON response with `"status": "ok"` confirms the engine is ready. To stop and remove this container,
run `docker stop trawl` and `docker rm trawl`.

## Send a first request

Once a desktop, Docker, or headless server is running, send a GET request using the native API:

```bash
curl -fsS http://127.0.0.1:8191/scrape \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/"}'
```

Use the server address you configured if it differs from this default. For other operations, see the
[Native API](/api-reference/native-api). To connect an existing FlareSolverr client such as Prowlarr
or Jackett, use the same API address and follow the [FlareSolverr compatibility guide](/api-reference/flaresolvr-compat).

## Run from a checkout

Use the repository Compose setup if you want to build from source or edit the included configuration:

```bash
git clone https://github.com/germondai/trawl.git
cd trawl
cp .env.example .env
docker compose up -d
```

The default setup starts the API and a Redis session cache. Use `docker compose logs -f trawl` to
watch startup, and `docker compose down` to stop it. See [Configuration](/getting-started/configuration)
or the [low-resource setup](/getting-started/low-resource) to adapt it.
