# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :---: |
| `2.x` (`main`) | Yes |
| `< 2.0` | No |

## Reporting a Vulnerability

If you discover a security issue (e.g. SSRF bypass, command injection, XSS, or path traversal), please **do not** open a public issue with exploit details.

Instead, report it privately through **GitHub Security Advisories**:
- Go to **Security** → **Advisories** → **Report a vulnerability** on [`Unknown-2829/omniscient-downloader`](https://github.com/Unknown-2829/omniscient-downloader/security/advisories/new).

Include:
- A clear description of the issue and potential impact
- Steps to reproduce (or a minimal PoC)
- Suggested fix, if available

We aim to acknowledge reports within 48 hours and release a fix as quickly as possible.

## Security Model & Hardening Notes

- **Subprocess execution** — all `yt-dlp` and `ffmpeg` invocations use `spawn(bin, argsArray)` (no shell interpolation) with strict format, bitrate, quality, and language allowlists.
- **URL & SSRF guards** — enforces `http:` / `https:`, rejects embedded credentials, blocks loopback, private, CGNAT, link-local metadata, multicast, and IPv4-mapped IPv6 (`::ffff:*`) ranges, and performs pre-flight DNS resolution checks against private IPs.
- **TLS verification** — enabled by default in `yt-dlp`; disabling requires explicit `ALLOW_INSECURE_TLS=true`.
- **Log hygiene** — request URLs logged by `logger.js` strip query strings and credentials, `logs/app.log` rotates at `LOG_MAX_BYTES` (default 5 MB), and S3 log upload requires explicit `SYNC_LOGS_TO_CLOUD=true`.
- **Container privilege drop** — `start.sh` drops privileges to the non-root `node` user before launching `server.js`.
- **Rate limiting** — enabled by default on `/api/*` via `express-rate-limit`.
- **Known limitation** — upstream redirects followed internally by `yt-dlp` are not re-validated by Node's pre-flight DNS guard, and `ALLOWED_ORIGINS` allows all origins unless explicitly configured. Set `ALLOWED_ORIGINS` in production deployments.
