# ⚡ Omniscient Downloader

> High-performance, all-in-one media downloader for videos and audio across 1000+ platforms including YouTube, Instagram, TikTok, Twitter/X, Facebook, and more.

---

## 🌟 Key Features

- **Multi-Platform Support**: YouTube, Instagram, TikTok, Snapchat, Twitter/X, Facebook, Reddit, and 1000+ sites.
- **High Resolution Media**: Downloads up to 4K UHD with audio extraction (MP3 / MP4).
- **Fast Multi-Tier Engine Architecture**:
  - Direct Fast Engines (Cobalt & VKR API fallbacks)
  - Dedicated yt-dlp Core Engine with proxy support & self-updating capabilities
- **Cloud Storage Offloading**: Compatible with AWS S3, Cloudflare R2, Backblaze B2, Google Cloud Storage, and MinIO.
- **Zero-Footprint Mode**: Automatically cleans up temporary files after serving to users.
- **Real-Time Progress**: Live Server-Sent Events (SSE) download progress streaming.
- **Clean & Lightweight**: Pure Node.js application, simple to configure and deploy anywhere.

---

## 📁 Project Structure

```
├── public/                 # Frontend Web Interface
│   ├── index.html          # Responsive Web UI
│   ├── script.js           # Client-side UI & SSE handling
│   └── style.css           # Modern glassmorphism styling
├── .env.example            # Environment variable template
├── .gitignore              # Clean Git ignore definitions
├── logger.js               # Structured logger with cloud sync capability
├── package.json            # Node.js dependencies and scripts
├── server.js               # Express API and core engine server
├── storage.js              # S3 / Cloudflare R2 cloud storage manager
└── README.md               # Project documentation
```

---

## 🚀 Quick Start

### 1. Prerequisites
- **Node.js**: v18+ (Node 20 recommended)
- **FFmpeg**: System ffmpeg or bundled via `ffmpeg-static`
- **Python 3**: Required for yt-dlp execution

### 2. Installation & Setup

```bash
# Clone the repository
git clone https://github.com/adarshpandey1zma123-jpg/Ominiscient_Dowloader.git
cd Ominiscient_Dowloader

# Install dependencies
npm install

# Setup environment variables
cp .env.example .env

# Start development server
npm run dev

# Or start production server
npm start
```

Open `http://localhost:3000` in your browser.

---

## ⚙️ Environment Variables

| Variable | Description | Default |
| :--- | :--- | :--- |
| `PORT` | Server port | `3000` |
| `NODE_ENV` | Environment mode (`development` / `production`) | `development` |
| `S3_ACCESS_KEY_ID` | Cloud Storage Access Key ID | *(optional)* |
| `S3_SECRET_ACCESS_KEY` | Cloud Storage Secret Access Key | *(optional)* |
| `S3_BUCKET_NAME` | Cloud Storage Bucket Name | *(optional)* |
| `S3_REGION` | Cloud Storage Region | `us-east-1` |
| `S3_ENDPOINT` | Cloudflare R2 / Custom S3 Endpoint URL | *(optional)* |
| `DELETE_FROM_CLOUD_AFTER_DOWNLOAD` | Auto delete files after streaming to client | `true` |
| `RATE_LIMIT_MAX` | Max general API requests per 15 min | `150` |
| `DOWNLOAD_LIMIT_MAX` | Max downloads per hour per IP | `20` |

---

## 📄 License
MIT License
