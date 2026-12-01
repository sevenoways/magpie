# Magpie as a Home Assistant add-on — and as a plain Docker container, which is
# the same image built with a different base.
#
# Two stages. The first is the official Node image, because the Home Assistant
# base images ship no Node at all and building TypeScript needs the whole
# toolchain. The second is the add-on base image, which brings s6 and bashio,
# and gets only the built output plus the one Node binary.
#
# The context is the repository root (or a packed copy of it that also holds
# config.yaml — see scripts/pack-addon.mjs), so every path below is
# repo-relative and the same Dockerfile works for both.
ARG BUILD_FROM=ghcr.io/home-assistant/amd64-base-debian:bookworm
# Node 24 rather than 22: node:sqlite is stable there and needs no flag, which
# is what lets Magpie run with no native modules of its own.
ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /build

# Manifests first so a source-only change does not re-run the install.
COPY package.json package-lock.json tsconfig.base.json tsconfig.build.json ./
COPY packages/sdk/package.json ./packages/sdk/
COPY packages/core/package.json ./packages/core/
COPY packages/pipeline/package.json ./packages/pipeline/
COPY packages/web/package.json ./packages/web/
COPY plugins/camera-rtsp/package.json ./plugins/camera-rtsp/
COPY plugins/detect-demo/package.json ./plugins/detect-demo/
COPY plugins/detect-onnx/package.json ./plugins/detect-onnx/
COPY plugins/discover-onvif/package.json ./plugins/discover-onvif/
COPY plugins/homekit/package.json ./plugins/homekit/
COPY plugins/mqtt-ha/package.json ./plugins/mqtt-ha/
RUN npm ci --no-audit --no-fund

COPY packages ./packages
COPY plugins ./plugins
COPY scripts ./scripts

RUN npm run build && npm run web:build

# Bake the detector weights into the image, verified against their pinned
# SHA-256, so a first start needs no network and no manual step.
RUN node scripts/fetch-model.mjs --yolov8n

# Vite, TypeScript and the type packages are build-time only. onnxruntime-node
# is an optionalDependency and survives this, which is the point: it is the one
# genuinely large runtime dependency and the detector is useless without it.
RUN npm prune --omit=dev

FROM ${BUILD_FROM}

# ffmpeg is the whole recording and decoding pipeline; Magpie shells out to it
# and does nothing itself. libstdc++6 is what onnxruntime-node links against.
RUN \
  apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    ffmpeg \
    libstdc++6 \
  && rm -rf /var/lib/apt/lists/*

# One binary, from the stage that already has the right one for this arch.
COPY --from=build /usr/local/bin/node /usr/local/bin/node

WORKDIR /app
COPY --from=build /build /app

# Magpie resolves its install root from packages/core/dist, so /app must keep
# the repository's shape — plugins/ and models/ are found relative to it.
COPY addon/run.sh /run.sh
RUN chmod a+x /run.sh

ENV NODE_ENV=production
ENV MAGPIE_CONFIG=/addon_config/config.yaml

LABEL io.hass.type="addon"

CMD [ "/run.sh" ]
