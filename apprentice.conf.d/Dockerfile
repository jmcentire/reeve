# Apprentice serve container for the apprentice-reeve Fly app.
# Lightweight Python image — no CUDA, no training. The local-model
# trainer side of apprentice runs separately (docker/trainer/Dockerfile
# in the apprentice repo) when needed; this image just serves.
#
# Build context is set to ~/Code/apprentice/ when this file is used
# via fly.toml's `dockerfile = '../../apprentice/.../Dockerfile'`.
# To deploy:
#   cd ~/Code/apprentice
#   flyctl deploy \
#     --config /Users/jmcentire/Code/reeve/apprentice.conf.d/fly.toml \
#     --dockerfile /Users/jmcentire/Code/reeve/apprentice.conf.d/Dockerfile \
#     --remote-only

FROM python:3.13-slim

WORKDIR /app

# Install apprentice from the published wheel. When iterating, swap
# this for `pip install -e .` against the mounted source tree, but
# production deploys lock to a published version for reproducibility.
COPY pyproject.toml README.md ./
COPY src/ ./src/

RUN pip install --no-cache-dir --upgrade pip \
 && pip install --no-cache-dir .[cli] \
 && pip install --no-cache-dir anthropic

# Reeve's config files are mounted at build time via fly.toml's
# [[files]] sections. The runtime reads APPRENTICE_CONFIG to find
# the YAML.
ENV APPRENTICE_CONFIG=/etc/apprentice/apprentice.yaml \
    APPRENTICE_DATA_DIR=/var/lib/apprentice \
    PYTHONUNBUFFERED=1

EXPOSE 8088

# Apprentice serves over plain HTTP inside Fly's private network;
# Fly's flycast handles TLS termination and request routing for any
# external surface (we don't expose one).
#
# Auth: HMAC over the entire request, shared secret in
# APPRENTICE_REEVE_API_KEY. Reeve's apprentice client signs requests
# with the same secret (see src/apprentice/client.ts).
#
# Auth, host, port, TLS, allowed-IPs are runtime CLI flags — they are
# not fields in apprentice.yaml (which configures the brain, not the
# HTTP daemon). When tightening to TLS or IP-allow-list, extend the
# CMD here; do not move them into apprentice.yaml.
CMD ["sh", "-c", "apprentice serve --config $APPRENTICE_CONFIG --port 8088 --host 0.0.0.0 --auth hmac --hmac-secret \"$APPRENTICE_REEVE_API_KEY\""]
