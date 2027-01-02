#!/bin/bash
set -u

WARP_PORT="${WARP_PORT:-4001}"
ENABLE_WARP="${ENABLE_WARP:-true}"

# Optional Base64-encoded Netscape cookies.txt for datacenter environments (never logged)
if [ -n "${COOKIES_BASE64:-}" ]; then
    echo "[Cookies] Decoding COOKIES_BASE64 into ephemeral runtime file..."
    umask 077
    if printf '%s' "$COOKIES_BASE64" | base64 -d > /tmp/yt-cookies.txt 2>/dev/null && [ -s /tmp/yt-cookies.txt ]; then
        chown node:node /tmp/yt-cookies.txt 2>/dev/null || true
        chmod 600 /tmp/yt-cookies.txt 2>/dev/null || true
        export COOKIES_FILE="/tmp/yt-cookies.txt"
        echo "[Cookies] Ready."
    else
        rm -f /tmp/yt-cookies.txt
        echo "[Cookies] WARNING: Failed to decode COOKIES_BASE64 — continuing without cookies."
    fi
fi

# Start Cloudflare WARP SOCKS5 Proxy if enabled
if [ "$ENABLE_WARP" = "true" ] && command -v warp-svc >/dev/null 2>&1 && command -v warp-cli >/dev/null 2>&1; then
    echo "[WARP] Starting Cloudflare WARP proxy on 127.0.0.1:${WARP_PORT}..."
    mkdir -p /run/cloudflare-warp /var/lib/cloudflare-warp
    warp-svc >/tmp/warp-svc.log 2>&1 &

    # Wait up to 10s for warp-svc socket to become ready
    WARP_READY=false
    for i in $(seq 1 10); do
        if warp-cli --accept-tos status >/dev/null 2>&1; then
            WARP_READY=true
            break
        fi
        sleep 1
    done

    if [ "$WARP_READY" = "true" ]; then
        # Register only if no existing registration (supports persistent volume)
        if ! warp-cli --accept-tos status 2>/dev/null | grep -qiE "Connected|Disconnected|Connecting"; then
            warp-cli --accept-tos registration new >/dev/null 2>&1 || warp-cli --accept-tos register >/dev/null 2>&1 || true
        fi

        if [ -n "${WARP_LICENSE_KEY:-}" ]; then
            warp-cli --accept-tos registration license "$WARP_LICENSE_KEY" >/dev/null 2>&1 \
                || warp-cli --accept-tos set-license "$WARP_LICENSE_KEY" >/dev/null 2>&1 || true
        fi

        warp-cli --accept-tos mode proxy >/dev/null 2>&1 || warp-cli --accept-tos set-mode proxy >/dev/null 2>&1 || true
        warp-cli --accept-tos proxy port "$WARP_PORT" >/dev/null 2>&1 || warp-cli --accept-tos set-proxy-port "$WARP_PORT" >/dev/null 2>&1 || true
        warp-cli --accept-tos connect >/dev/null 2>&1 || true

        # Verify actual outbound routing through Cloudflare (not just an open port)
        WARP_VERIFIED=false
        for i in $(seq 1 10); do
            TRACE=$(curl -fsS --max-time 4 -x "socks5h://127.0.0.1:${WARP_PORT}" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null || true)
            if printf '%s' "$TRACE" | grep -qE "warp=(on|plus)"; then
                WARP_VERIFIED=true
                echo "[WARP] Verified active (warp=$(printf '%s' "$TRACE" | sed -n 's/^warp=//p'))"
                break
            fi
            sleep 1
        done

        if [ "$WARP_VERIFIED" != "true" ]; then
            echo "[WARP] Proxy not routing yet (container may restrict TUN/capabilities) — server will fall back to direct/PROXY_URL."
        fi
    else
        echo "[WARP] warp-svc did not become ready — continuing without WARP."
    fi
else
    echo "[WARP] Disabled (ENABLE_WARP=${ENABLE_WARP})."
fi

# Optional synchronous boot update (disabled by default so cold boots finish immediately;
# server.js runs a non-blocking background yt-dlp update after listening).
if [ "${FORCE_BOOT_YTDLP_UPDATE:-false}" = "true" ]; then
    YT_DLP_PATH=$(find /app/node_modules -name "yt-dlp" -type f 2>/dev/null | head -1)
    if [ -n "$YT_DLP_PATH" ]; then
        chmod +x "$YT_DLP_PATH"
        echo "[yt-dlp] Updating binary (timeout 45s)..."
        timeout 45 "$YT_DLP_PATH" --update-to nightly >/dev/null 2>&1 \
            || timeout 30 "$YT_DLP_PATH" -U >/dev/null 2>&1 \
            || echo "[yt-dlp] Update skipped — using bundled version."
        echo "[yt-dlp] Version: $("$YT_DLP_PATH" --version 2>/dev/null || echo 'unknown')"
    fi
fi

# Let server.js update yt-dlp in background after boot unless explicitly skipped
export SKIP_YTDLP_UPDATE="${SKIP_YTDLP_UPDATE:-false}"

# Ensure writable directories and updatable yt-dlp binary before dropping root privileges
mkdir -p /app/downloads /app/logs
chown -R node:node /app/downloads /app/logs /app/node_modules/youtube-dl-exec/bin 2>/dev/null || true
chmod -R u+rwX,go+rX /app/node_modules/youtube-dl-exec/bin/ 2>/dev/null || true

echo "[Server] Launching Omniscient Downloader server on port ${PORT:-3000}..."
if [ "$(id -u)" = "0" ] && id node >/dev/null 2>&1; then
    exec su -s /bin/sh node -c "exec node /app/server.js"
fi
exec node /app/server.js
