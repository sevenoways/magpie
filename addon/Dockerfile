# Magpie as a Home Assistant add-on — and as a plain Docker container, which is
# the same image built with a different base.
#
# Three stages, split along one line: what has to match the target's
# architecture, and what does not.
#
# Compiling TypeScript and bundling the web UI produces plain JavaScript,
# identical whatever machine does it. Emulating a Raspberry Pi to produce it is
# pure waste, and it was most of the arm64 build — four minutes against two for
# amd64, on an identical repository. So that stage is pinned to the builder's
# own architecture and runs at native speed.
#
# What does have to match is node_modules: onnxruntime-node ships a prebuilt
# binary per platform, and an x86 one in an arm image is a detector that cannot
# load. That stage stays on the target, where it only downloads and unpacks.
#
# The context is the repository root (or a packed copy of it that also holds
# config.yaml — see scripts/pack-addon.mjs), so every path below is
# repo-relative and the same Dockerfile works for both.
ARG BUILD_FROM=ghcr.io/home-assistant/amd64-base-debian:bookworm
# Node 24 rather than 22: node:sqlite is stable there and needs no flag, which
# is what lets Magpie run with no native modules of its own.
ARG NODE_IMAGE=node:24-bookworm-slim

# ---------------------------------------------------------------------------
# Native: compile everything. BUILDPLATFORM is the machine running the build,
# never the one the image is for.
# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /build

# Manifests first so a source-only change does not re-run the install.
COPY package.json package-lock.json tsconfig.base.json tsconfig.build.json ./
COPY packages/sdk/package.json ./packages/sdk/
COPY packages/core/package.json ./packages/core/
COPY packages/pipeline/package.json ./packages/pipeline/
COPY packages/web/package.json ./packages/web/
COPY plugins/camera-rtsp/package.json ./plugins/camera-rtsp/
COPY plugins/detect-onnx/package.json ./plugins/detect-onnx/
COPY plugins/detect-reolink/package.json ./plugins/detect-reolink/
COPY plugins/discover-onvif/package.json ./plugins/discover-onvif/
COPY plugins/mqtt-ha/package.json ./plugins/mqtt-ha/
COPY plugins/recognise-faces/package.json ./plugins/recognise-faces/

# Everything, including optional dependencies for *this* machine.
#
# Skipping optional ones looked right — onnxruntime-node's binary belongs to
# the target, not here — but they are also how Rollup ships its platform
# binary, so vite could not build at all: "Cannot find module
# @rollup/rollup-linux-x64-gnu". Nothing from this stage's node_modules reaches
# the image, so installing the builder's own binaries costs only time.
RUN npm ci --no-audit --no-fund

COPY packages ./packages
COPY plugins ./plugins
COPY scripts ./scripts

RUN npm run build && npm run web:build

# Bake the detector weights into the image, verified against their pinned
# SHA-256, so a first start needs no network and no manual step. The file is
# the same bytes on any architecture.
RUN node scripts/fetch-model.mjs --yolov8n

# The face models too, so turning recognition on is a setting rather than a
# download. They add about 39 MB to an image of roughly 350, and they sit
# unused unless the plugin is switched on — which it is not by default.
RUN node scripts/fetch-model.mjs --yunet \
  && node scripts/fetch-model.mjs --sface

# The plate models, on the same reasoning: about 13 MB, unused unless plate
# reading is switched on, and baking them in means turning it on is a setting
# rather than a download on a box that may have no network by design.
RUN node scripts/fetch-model.mjs --plate-detector \
  && node scripts/fetch-model.mjs --plate-ocr

# ---------------------------------------------------------------------------
# Target: runtime dependencies only, because these carry native binaries.
# Emulated, but it is download and unpack rather than compilation.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/sdk/package.json ./packages/sdk/
COPY packages/core/package.json ./packages/core/
COPY packages/pipeline/package.json ./packages/pipeline/
COPY packages/web/package.json ./packages/web/
COPY plugins/camera-rtsp/package.json ./plugins/camera-rtsp/
COPY plugins/detect-onnx/package.json ./plugins/detect-onnx/
COPY plugins/detect-reolink/package.json ./plugins/detect-reolink/
COPY plugins/discover-onvif/package.json ./plugins/discover-onvif/
COPY plugins/mqtt-ha/package.json ./plugins/mqtt-ha/
COPY plugins/recognise-faces/package.json ./plugins/recognise-faces/

# Production only, and with the optional detector binary for this platform.
# The workspace symlinks this creates point at packages/ and plugins/, which
# arrive in the final stage at the same path.
RUN npm ci --no-audit --no-fund --omit=dev

# ---------------------------------------------------------------------------
# The image itself.
# ---------------------------------------------------------------------------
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

# Node and node_modules from the target-architecture stage; everything
# compiled from the native one.
COPY --from=deps /usr/local/bin/node /usr/local/bin/node

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /build/package.json /build/package-lock.json ./
COPY --from=build /build/packages ./packages
COPY --from=build /build/plugins ./plugins
COPY --from=build /build/scripts ./scripts
COPY --from=build /build/models ./models

# Magpie resolves its install root from packages/core/dist, so /app must keep
# the repository's shape — plugins/ and models/ are found relative to it.
COPY addon/run.sh /run.sh
RUN chmod a+x /run.sh

ENV NODE_ENV=production
ENV MAGPIE_CONFIG=/addon_config/config.yaml

LABEL io.hass.type="addon"

CMD [ "/run.sh" ]
