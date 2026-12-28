# The two images of the sandbox. The context is the folder `packages`. See README.md in this folder.
# The digest is of the image for all platforms, `node:26.15.1-bookworm-slim`.
FROM node@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS base
RUN rm -rf /usr/local/lib/node_modules/npm/docs /opt/yarn* \
  && mkdir -p /workspace /verify /volume
COPY --chmod=a+rX contracts/src/formats/hosts.ts /opt/harness/contracts/src/formats/
COPY --chmod=a+rX runtime/src/sandbox/sidecar /opt/harness/runtime/src/sandbox/sidecar
WORKDIR /

# The agent and the verification operate here. The tests of the contract also need `cat`, `mv`, and `sleep`.
FROM base AS sandbox
COPY --chmod=a+rX runtime/src/sandbox/inside /opt/harness/runtime/src/sandbox/inside
COPY --chmod=755 runtime/images/sandbox /opt/harness/runtime/images/sandbox
RUN ln -s /opt/harness/runtime/images/sandbox/harness.mjs /usr/local/bin/harness
WORKDIR /workspace

# The proxy, the question channel, and the measurement of the volume.
FROM base AS sidecar
COPY --chmod=755 runtime/images/sidecar /opt/harness/runtime/images/sidecar
USER 1000:1000
CMD ["node", "/opt/harness/runtime/images/sidecar/main.mjs"]
