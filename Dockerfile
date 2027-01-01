# Use Debian-based Node 24 LTS slim image (Node 20 reached EOL in April 2026)
FROM node:26-slim

# Install system dependencies (FFmpeg, Python 3, certs, curl, network tools, Cloudflare WARP)
# Uses OS VERSION_CODENAME dynamically so base image updates never break the apt repo line.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    ffmpeg \
    ca-certificates \
    curl \
    gnupg \
    procps \
    iproute2 \
    && . /etc/os-release \
    && mkdir -p /usr/share/keyrings /run/cloudflare-warp /var/lib/cloudflare-warp \
    && curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg | gpg --yes --dearmor --output /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ ${VERSION_CODENAME} main" > /etc/apt/sources.list.d/cloudflare-client.list \
    && apt-get update && apt-get install -y --no-install-recommends cloudflare-warp \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*

WORKDIR /app

# Install production Node dependencies.
# Skip youtube-dl-exec's GitHub REST API postinstall (avoids cloud IP rate limits)
# and fetch the arch-independent yt-dlp binary directly from GitHub release redirects.
# Remove duplicate ffmpeg-static binary (~75 MB) since system ffmpeg is already installed.
COPY package*.json ./
RUN YOUTUBE_DL_SKIP_DOWNLOAD=true npm install --omit=dev --no-audit --no-fund \
    && mkdir -p /app/node_modules/youtube-dl-exec/bin \
    && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /app/node_modules/youtube-dl-exec/bin/yt-dlp \
    && chmod -R 755 /app/node_modules/youtube-dl-exec/bin/ \
    && rm -rf /app/node_modules/ffmpeg-static/ffmpeg \
    && npm cache clean --force

# Copy application files
COPY . .

# Ensure executable entrypoint and clean runtime directories owned by non-root `node` user
RUN chmod +x /app/start.sh \
    && mkdir -p /app/downloads /app/logs \
    && chown -R node:node /app/downloads /app/logs \
    && chmod 775 /app/downloads /app/logs

# Linux / Render Free (512 MB RAM) runtime optimizations
ENV NODE_ENV=production \
    PORT=3000 \
    WARP_HOST=127.0.0.1 \
    WARP_PORT=4001 \
    ENABLE_WARP=true \
    SKIP_YTDLP_UPDATE=true \
    PYTHONDONTWRITEBYTECODE=1 \
    UV_THREADPOOL_SIZE=2 \
    MALLOC_ARENA_MAX=2 \
    NODE_OPTIONS="--max-old-space-size=256"

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null || exit 1

CMD ["/app/start.sh"]
