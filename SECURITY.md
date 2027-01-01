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

## Built-In Security Model

- **No third-party downloader APIs** — no external scraping services receive user links.
- **No trackers, cookies, analytics, or user database** — history and settings stay in browser `localStorage`.
- **Safe subprocess execution** — all `yt-dlp` and `ffmpeg` invocations use `spawn(bin, argsArray)` with strict parameter allowlists.
- **URL & SSRF guards** — restricts to `http:` / `https:` and blocks loopback, link-local metadata (`169.254.169.254`), and private IPv4/IPv6 ranges.
- **Rate limiting** — enabled by default via `express-rate-limit`.
- **Production tip** — when hosting the frontend and backend separately, set `ALLOWED_ORIGINS` in your server environment to restrict API access to your own domain.
