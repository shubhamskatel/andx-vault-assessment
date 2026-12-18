# Test/tooling image: Node + Foundry (forge, anvil, cast) in one place, so `make test`,
# `make seed` and `make dsa` need nothing installed on the host except Docker.
ARG FOUNDRY_IMAGE=ghcr.io/foundry-rs/foundry:v1.5.0
ARG NODE_IMAGE=node:24.22.0-bookworm-slim

FROM ${FOUNDRY_IMAGE} AS foundry

FROM ${NODE_IMAGE}
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git postgresql-client \
 && rm -rf /var/lib/apt/lists/*
COPY --from=foundry /usr/local/bin/forge /usr/local/bin/cast /usr/local/bin/anvil /usr/local/bin/

WORKDIR /repo

# Dependency layers first so source edits do not reinstall packages.
COPY backend/package.json backend/package-lock.json backend/
RUN cd backend && npm ci --no-audit --no-fund
COPY web/package.json web/package-lock.json web/
RUN cd web && npm ci --no-audit --no-fund

# Compile contracts once at build time; this also caches the pinned solc in the image.
COPY contracts contracts
RUN cd contracts && forge build

COPY backend backend
COPY docs/fixtures docs/fixtures
COPY scripts scripts
COPY web web
RUN cd backend && npm run build

ENTRYPOINT []
CMD ["bash"]
