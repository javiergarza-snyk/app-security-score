# Ephemeral scan sandbox: clones + builds + scans an untrusted public repo
# entirely inside this container. No host paths are ever bind-mounted in —
# only an anonymous, per-run Docker volume is shared between the two stages.
# Debian (glibc), not Alpine (musl): many Python packages (e.g. lancedb) only
# publish manylinux wheels, which can't be installed on musl.
FROM node:22-bookworm-slim

# Fetch packages over http so installs don't need a trusted cert yet (integrity is
# still enforced via apt's own package signing).
RUN sed -i 's#https://#http://#g' /etc/apt/sources.list.d/* /etc/apt/sources.list 2>/dev/null || true \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
      git \
      python3 \
      python3-dev \
      python3-pip \
      python3-venv \
      python-is-python3 \
      build-essential \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Trust any corporate root CA dropped in docker/certs/ (see docker/certs/README.md).
# Lets the build survive TLS-inspecting proxies (e.g. Zscaler) without baking a
# specific corporate cert into the portable Dockerfile itself. Debian's
# update-ca-certificates picks up .crt files in this directory.
COPY docker/certs/ /usr/local/share/ca-certificates/
RUN update-ca-certificates || true
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt

RUN corepack enable \
    && npm install -g snyk@latest \
    && pip install --break-system-packages --no-cache-dir uv \
    && UV_TOOL_DIR=/opt/uv-tools UV_TOOL_BIN_DIR=/usr/local/bin uv tool install poetry

WORKDIR /app
COPY docker/lib.mjs docker/install.mjs docker/scan.mjs ./

ENV WORK_DIR=/work
