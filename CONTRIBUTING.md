# Contributing to Omniscient Downloader

Thank you for your interest in contributing! Every bug report, documentation fix, and pull request helps make Omniscient Downloader faster and cleaner.

## Ways to Contribute

- **Report bugs** using the [Bug Report template](.github/ISSUE_TEMPLATE/bug_report.yml)
- **Suggest features** using the [Feature Request template](.github/ISSUE_TEMPLATE/feature_request.yml)
- **Improve docs** (deployment guides, troubleshooting, translations)
- **Submit code** (engine fixes, UI polish, platform compatibility)

## Local Development Setup

**Prerequisites:** Node.js `>= 22.0.0`, FFmpeg (optional locally via `ffmpeg-static`), Python 3 (for `yt-dlp`).

```bash
git clone https://github.com/Unknown-2829/omniscient-downloader.git
cd omniscient-downloader
npm install
cp .env.example .env
npm run dev
```

Open `http://localhost:3000`.

## Pull Request Workflow

1. Fork the repository and create a feature branch:
   ```bash
   git checkout -b feat/your-feature-name
   ```
2. Keep changes focused and minimal — preserve the **zero third-party downloader API** and **human-friendly UI copy** principles.
3. Run checks before opening a PR:
   ```bash
   npm run check
   bash -n start.sh
   ```
4. If you add/rename any file under `public/`, update `SHELL_ASSETS` and bump `CACHE_NAME` in `public/sw.js`.
5. Keep shell scripts (`*.sh`), `Dockerfile`, and YAML files with **LF** line endings (enforced by `.gitattributes`).
6. Open a Pull Request describing **what changed**, **why**, and **how you tested it**.

## Code Style & Standards

- **Frontend (`public/`)**: Pure native ES modules with zero build step and zero external CDN icon/font dependencies. Always escape dynamic strings with `escapeHtml()` or `textContent`.
- **Backend (`server.js`)**: Always use `spawn(bin, argsArray)` — never concatenate user input into shell commands. Validate external URLs and enforce rate limits.
- **UI Copy**: Keep user-facing text simple and jargon-free.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
