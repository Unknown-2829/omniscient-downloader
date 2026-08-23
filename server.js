try {
    require('dotenv').config();
} catch (e) {}

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');
const logger = require('./logger');
const storage = require('./storage');

let youtubedl = null;
let ytdlpPath = null;
try {
    youtubedl = require('youtube-dl-exec');
    ytdlpPath = youtubedl.constants ? youtubedl.constants.YOUTUBE_DL_PATH : null;
} catch (e) {
    console.warn('[Server] youtube-dl-exec notice:', e.message);
}

// Try to find ffmpeg - prefer system ffmpeg (from Docker apt install), fallback to ffmpeg-static
let ffmpegPath = 'ffmpeg'; // Default: system ffmpeg
try {
    execSync('ffmpeg -version', { stdio: 'ignore' });
    logger.info('Using system ffmpeg');
} catch (e) {
    try {
        const ffmpegStatic = require('ffmpeg-static');
        if (ffmpegStatic && fs.existsSync(ffmpegStatic)) {
            ffmpegPath = ffmpegStatic;
            logger.info(`Using ffmpeg-static: ${ffmpegPath}`);
        }
    } catch (e2) {
        logger.warn('No ffmpeg found - merging may fail');
    }
}

// Ensure binary execution permissions (Linux/Docker)
try {
    if (ffmpegPath !== 'ffmpeg' && fs.existsSync(ffmpegPath)) {
        fs.chmodSync(ffmpegPath, 0o755);
    }
    if (ytdlpPath && fs.existsSync(ytdlpPath)) {
        fs.chmodSync(ytdlpPath, 0o755);
    }
} catch (chmodErr) {}

// Self-update yt-dlp on startup for latest YouTube fixes
async function updateYtdlp() {
    if (!ytdlpPath) return;
    try {
        logger.info('Updating yt-dlp to latest version...');
        execSync(`"${ytdlpPath}" --update-to nightly`, { timeout: 30000, stdio: 'ignore' });
        logger.info('yt-dlp updated successfully');
    } catch (e) {
        try {
            execSync(`"${ytdlpPath}" -U`, { timeout: 30000, stdio: 'ignore' });
            logger.info('yt-dlp updated (stable)');
        } catch (e2) {
            logger.warn(`yt-dlp update skipped: ${e2.message}`);
        }
    }
}
updateYtdlp();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Progress clients map: jobId -> res
const progressClients = new Map();
// Active downloads map: tempId -> file metadata
const activeJobs = new Map();

// Helper to normalize video URLs across all supported platforms
function normalizeUrl(inputUrl) {
    try {
        const parsed = new URL(inputUrl);
        if (parsed.hostname.includes('youtu.be')) {
            const videoId = parsed.pathname.replace('/', '').split('?')[0];
            return `https://www.youtube.com/watch?v=${videoId}`;
        }
        if (parsed.hostname.includes('youtube.com')) {
            if (parsed.pathname.startsWith('/shorts/')) {
                const videoId = parsed.pathname.replace('/shorts/', '').split('?')[0];
                return `https://www.youtube.com/watch?v=${videoId}`;
            }
            const videoId = parsed.searchParams.get('v');
            if (videoId) return `https://www.youtube.com/watch?v=${videoId}`;
        }
    } catch (e) {}
    return inputUrl;
}

function extractVideoId(url) {
    try {
        const parsed = new URL(url);
        if (parsed.hostname.includes('youtu.be')) return parsed.pathname.replace('/', '').split('?')[0];
        if (parsed.hostname.includes('youtube.com')) {
            if (parsed.pathname.startsWith('/shorts/')) return parsed.pathname.replace('/shorts/', '').split('?')[0];
            return parsed.searchParams.get('v');
        }
    } catch (e) {}
    return null;
}

// Check if WARP SOCKS5 proxy is actually alive and responsive
async function isProxyAlive(proxyHost = '127.0.0.1', proxyPort = 4001, timeoutMs = 3000) {
    return new Promise((resolve) => {
        const net = require('net');
        const socket = new net.Socket();
        const timer = setTimeout(() => {
            socket.destroy();
            resolve(false);
        }, timeoutMs);

        socket.connect(proxyPort, proxyHost, () => {
            clearTimeout(timer);
            socket.destroy();
            resolve(true);
        });
        socket.on('error', () => {
            clearTimeout(timer);
            resolve(false);
        });
    });
}

// Stream Downloader (using Node https module)
function downloadStreamToFile(url, destPath, maxRedirects = 5) {
    return new Promise((resolve, reject) => {
        if (maxRedirects <= 0) return reject(new Error('Too many redirects'));
        const protocol = url.startsWith('https') ? require('https') : require('http');

        const req = protocol.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                'Accept': '*/*',
                'Referer': 'https://www.google.com/'
            },
            timeout: 120000
        }, (response) => {
            if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
                downloadStreamToFile(response.headers.location, destPath, maxRedirects - 1).then(resolve).catch(reject);
                return;
            }
            if (response.statusCode !== 200) {
                return reject(new Error(`HTTP ${response.statusCode} downloading stream`));
            }

            const file = fs.createWriteStream(destPath);
            response.pipe(file);
            file.on('finish', () => {
                file.close(() => {
                    const stat = fs.statSync(destPath);
                    if (stat.size < 1000) {
                        reject(new Error('Downloaded file too small'));
                    } else {
                        resolve();
                    }
                });
            });
            file.on('error', (err) => {
                try { fs.unlinkSync(destPath); } catch (e) {}
                reject(err);
            });
        });

        req.on('error', (err) => {
            try { fs.unlinkSync(destPath); } catch (e) {}
            reject(err);
        });
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Stream download timeout (120s)'));
        });
    });
}

// Fast Cobalt API Engine
async function fetchFromCobaltApi(url, quality, format) {
    const videoId = extractVideoId(url);
    const fullUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : url;

    const cobaltEndpoints = [
        'https://api.cobalt.tools/',
        'https://cobalt-api.hyper.lol/',
        'https://cobalt.q137.net/api/json',
        'https://cobalt.api.sc7.io/',
        'https://cobalt.imput.net/'
    ];

    const qualityMap = { '360': '360', '480': '480', '720': '720', '1080': '1080', '1440': '1440', '2160': '2160', '4320': '4320' };
    const vQuality = qualityMap[String(quality)] || '720';

    const payload = { url: fullUrl };
    if (format === 'mp3') {
        payload.downloadMode = 'audio';
        payload.audioFormat = 'mp3';
    } else {
        payload.videoQuality = String(vQuality);
    }

    const headers = {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    };

    const requests = cobaltEndpoints.map(async (baseUrl) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);

        try {
            const res = await fetch(baseUrl, {
                method: 'POST',
                headers: headers,
                body: JSON.stringify(payload),
                signal: controller.signal
            });
            clearTimeout(timeout);

            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();

            if (data.status === 'tunnel' && data.url) {
                return { type: 'tunnel', url: data.url, filename: data.filename || `video.${format}` };
            }
            if ((data.status === 'redirect' || data.status === 'stream') && data.url) {
                return { type: 'redirect', url: data.url, filename: data.filename || `video.${format}` };
            }
            if (data.status === 'picker' && data.picker && data.picker.length > 0) {
                return { type: 'redirect', url: data.picker[0].url, filename: data.filename || `video.${format}` };
            }
            if (data.url) {
                return { type: 'redirect', url: data.url, filename: data.filename || `video.${format}` };
            }
            throw new Error('No URL returned');
        } catch (e) {
            clearTimeout(timeout);
            throw e;
        }
    });

    try {
        return await Promise.any(requests);
    } catch (e) {
        return null;
    }
}

// VKR Downloader API Engine
async function fetchFromVKRApi(url, quality, format) {
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' };

        const res = await fetch(`https://api.vkrdown.com/v1/yt?url=${encodeURIComponent(url)}`, {
            headers,
            signal: controller.signal
        });
        clearTimeout(timeout);

        if (res.ok) {
            const data = await res.json();
            if (data && data.data && data.data.downloads && Array.isArray(data.data.downloads)) {
                const downloads = data.data.downloads;
                if (format === 'mp3') {
                    const audio = downloads.find(d => d.format === 'mp3' || (d.quality && d.quality.includes('audio'))) || downloads[0];
                    if (audio && audio.url) return { type: 'redirect', url: audio.url, filename: `${data.data.title || 'audio'}.mp3` };
                } else {
                    const targetHeight = Number(quality) || 720;
                    const video = downloads.find(d => d.quality && d.quality.includes(String(targetHeight))) || downloads[0];
                    if (video && video.url) return { type: 'redirect', url: video.url, filename: `${data.data.title || 'video'}_${quality || 'HD'}p.mp4` };
                }
            }
        }
    } catch (e) {}
    return null;
}

// yt-dlp download using spawn (with full stderr capture for debugging)
function runYtdlp(url, args, jobId) {
    return new Promise((resolve, reject) => {
        if (!ytdlpPath) return reject(new Error('yt-dlp binary not found'));

        const child = spawn(ytdlpPath, args, { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
        let stderrBuffer = '';

        child.stdout.on('data', (data) => {
            const text = data.toString();
            const lines = text.split('\n');
            for (const line of lines) {
                // Parse download progress
                const match = line.match(/\[download\]\s+([\d.]+)%/);
                if (match) {
                    const percent = parseFloat(match[1]);
                    const sizeMatch = line.match(/of\s+(~?\s*[\d.]+\s*\w+)/);
                    const speedMatch = line.match(/at\s+([\d.]+\s*\w+\/s)/);
                    const etaMatch = line.match(/ETA\s+([\d:]+)/);

                    sendProgress(jobId, {
                        type: 'progress',
                        percent: percent,
                        totalSize: sizeMatch ? sizeMatch[1] : 'Calculating...',
                        speed: speedMatch ? speedMatch[1] : 'Processing...',
                        eta: etaMatch ? etaMatch[1] : null
                    });
                }
                if (line.includes('[Merger]') || line.includes('[ExtractAudio]')) {
                    sendProgress(jobId, { type: 'merging' });
                }
            }
        });

        child.stderr.on('data', (data) => {
            stderrBuffer += data.toString();
        });

        child.on('close', (code) => {
            if (code === 0) {
                resolve();
            } else {
                // Extract the most useful error line from stderr
                const lines = stderrBuffer.split('\n').filter(l => l.trim());
                const errorLine = lines.find(l =>
                    l.includes('ERROR') || l.includes('error') || l.includes('Unable') || l.includes('Sign in')
                ) || lines[lines.length - 1] || `yt-dlp exited with code ${code}`;
                logger.error(`[Job ${jobId}] yt-dlp stderr: ${stderrBuffer.slice(0, 500)}`);
                reject(new Error(errorLine));
            }
        });

        child.on('error', (err) => {
            reject(new Error(`Failed to spawn yt-dlp: ${err.message}`));
        });
    });
}

// SSE Endpoint
app.get('/api/progress', (req, res) => {
    const { id } = req.query;
    if (!id) return res.status(400).json({ error: 'Job ID required' });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    progressClients.set(id, res);
    logger.info(`SSE client connected. Job ID: ${id}`);

    res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);

    const heartbeat = setInterval(() => {
        res.write(': ping\n\n');
    }, 15000);

    req.on('close', () => {
        clearInterval(heartbeat);
        progressClients.delete(id);
    });
});

function sendProgress(jobId, data) {
    const client = progressClients.get(jobId);
    if (client) {
        client.write(`data: ${JSON.stringify(data)}\n\n`);
    }
}

// GET /api/health — simple health check endpoint
app.get('/api/health', async (req, res) => {
    const proxyAlive = await isProxyAlive();
    res.json({
        status: 'ok',
        ytdlp: !!ytdlpPath,
        ffmpeg: ffmpegPath,
        warpProxy: proxyAlive,
        uptime: process.uptime()
    });
});

// GET /api/info
app.get('/api/info', async (req, res) => {
    let { url } = req.query;
    if (!url) return res.status(400).json({ error: 'URL is required' });
    const videoId = extractVideoId(url);
    url = normalizeUrl(url);

    if (youtubedl) {
        try {
            const proxyAlive = await isProxyAlive();

            const baseOptions = {
                dumpSingleJson: true,
                noWarnings: true,
                noCheckCertificates: true,
                preferFreeFormats: true,
                geoBypass: true,
                addHeader: [
                    'referer:https://www.youtube.com/',
                    'user-agent:Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
                ]
            };

            // Only use WARP proxy if it's actually running
            if (proxyAlive) {
                baseOptions.proxy = 'socks5://127.0.0.1:4001';
            }

            // Use modern player clients that YouTube hasn't blocked
            if (url.includes('youtube.com') || url.includes('youtu.be')) {
                baseOptions.extractorArgs = 'youtube:player_client=web,default';
            }

            const info = await youtubedl(url, baseOptions);
            const specificResolutions = [4320, 2160, 1440, 1080, 720, 480, 360];
            let formats = [];

            if (info && info.formats && Array.isArray(info.formats)) {
                info.formats.forEach(format => {
                    if (format.vcodec !== 'none' && format.height) {
                        if (!formats.includes(format.height)) formats.push(format.height);
                    }
                });
            }

            formats = formats.filter(h => specificResolutions.includes(h) || h > 360).sort((a, b) => b - a);
            formats = [...new Set(formats)];
            if (formats.length === 0) formats = [1080, 720, 480, 360];

            let defaultTitle = info.title || 'Media Content';
            let defaultThumb = info.thumbnail || (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : 'https://images.unsplash.com/photo-1611162617474-5b21e879e113?q=80&w=600');

            return res.json({
                title: defaultTitle,
                thumbnail: defaultThumb,
                duration: info.duration || 0,
                formats: formats.map(h => ({ height: h, filesize: null }))
            });

        } catch (error) {
            logger.error(`yt-dlp info error: ${error.message}`);
        }
    }

    // Fallback oEmbed info
    try {
        if (videoId) {
            const oRes = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`);
            if (oRes.ok) {
                const oData = await oRes.json();
                return res.json({
                    title: oData.title || 'Media Video',
                    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
                    duration: 0,
                    formats: [{ height: 1080 }, { height: 720 }, { height: 480 }, { height: 360 }]
                });
            }
        } else {
            return res.json({
                title: 'Media Video',
                thumbnail: 'https://images.unsplash.com/photo-1611162617474-5b21e879e113?q=80&w=600',
                duration: 0,
                formats: [{ height: 1080 }, { height: 720 }, { height: 480 }, { height: 360 }]
            });
        }
    } catch (e) {}

    res.status(500).json({ error: 'Failed to fetch video info. Please check the URL and try again.' });
});

// GET /api/download
app.get('/api/download', async (req, res) => {
    let { url, quality, jobId, format } = req.query;
    if (!url || !jobId) return res.status(400).json({ error: 'URL and jobId are required' });

    format = format === 'mp3' ? 'mp3' : 'mp4';
    url = normalizeUrl(url);
    const videoId = extractVideoId(url);

    logger.info(`[Job ${jobId}] Download request. Format: ${format}, Quality: ${quality || 'audio'}, URL: ${url}`);

    const tempId = crypto.randomBytes(8).toString('hex');
    const downloadsDir = path.join(__dirname, 'downloads');

    if (!fs.existsSync(downloadsDir)) {
        fs.mkdirSync(downloadsDir, { recursive: true });
    }

    res.json({ success: true, message: 'Download initiated successfully' });

    try {
        // TIER 0: Direct Download Engines (Cobalt & VKR API)
        sendProgress(jobId, { type: 'progress', percent: 5, totalSize: 'Connecting to download engines...', speed: 'Initializing', eta: null });

        let directResult = await fetchFromCobaltApi(url, quality, format);
        if (!directResult) {
            directResult = await fetchFromVKRApi(url, quality, format);
        }

        if (directResult && directResult.url) {
            if (directResult.type === 'tunnel') {
                sendProgress(jobId, { type: 'progress', percent: 20, totalSize: 'Streaming media...', speed: 'High Speed', eta: null });
                const sanitizedTitle = (directResult.filename || `video_${quality}`).replace(/[/\\?%*:|"<>]/g, '_');
                const finalFilename = `${tempId}---${sanitizedTitle}`;
                const finalPath = path.join(downloadsDir, finalFilename);

                await downloadStreamToFile(directResult.url, finalPath);

                const downloadName = finalFilename.replace(`${tempId}---`, '');
                activeJobs.set(tempId, { s3Key: null, filename: downloadName, localPath: finalPath });
                sendProgress(jobId, { type: 'ready', filename: downloadName, tempId: tempId });
                logger.info(`[Job ${jobId}] ✅ Direct tunnel download SUCCESS`);
                return;
            } else {
                sendProgress(jobId, {
                    type: 'ready',
                    directUrl: directResult.url,
                    filename: directResult.filename || `video_${quality || 'HD'}.${format}`
                });
                logger.info(`[Job ${jobId}] ✅ Direct redirect download SUCCESS`);
                return;
            }
        }

        // TIER 1: yt-dlp Core Engine (with WARP proxy if available)
        if (ytdlpPath) {
            const proxyAlive = await isProxyAlive();
            sendProgress(jobId, {
                type: 'progress',
                percent: 15,
                totalSize: proxyAlive ? 'Connecting via Cloudflare WARP...' : 'Connecting to yt-dlp engine...',
                speed: 'Dedicated Engine',
                eta: null
            });

            const args = [url];

            // Core flags
            args.push('--no-check-certificates');
            args.push('--no-warnings');
            args.push('--geo-bypass');
            args.push('--retries', '10');
            args.push('--fragment-retries', '10');
            args.push('--concurrent-fragments', '8');
            args.push('--buffer-size', '2M');
            args.push('--http-chunk-size', '10M');
            args.push('--newline');
            args.push('--no-playlist');

            // Updated player client — 'web,default' works as of mid-2026
            // mweb and android_vr are blocked by YouTube
            args.push('--extractor-args', 'youtube:player_client=web,default');

            // Headers
            args.push('--add-header', 'referer:https://www.youtube.com/');
            args.push('--add-header', 'user-agent:Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');

            // Only use WARP proxy if it's actually alive
            if (proxyAlive) {
                args.push('--proxy', 'socks5://127.0.0.1:4001');
            }

            // ffmpeg location
            if (ffmpegPath !== 'ffmpeg') {
                args.push('--ffmpeg-location', ffmpegPath);
            }

            // Format-specific flags
            if (format === 'mp3') {
                const outputPath = path.join(downloadsDir, `${tempId}---%(title)s.%(ext)s`);
                args.push('--extract-audio');
                args.push('--audio-format', 'mp3');
                args.push('--audio-quality', '0');
                args.push('--output', outputPath);
            } else {
                const outputPath = path.join(downloadsDir, `${tempId}---%(title)s_(${quality}p).%(ext)s`);
                let formatOption = 'bestvideo+bestaudio/best';
                if (quality) {
                    formatOption = `bestvideo[height<=${quality}]+bestaudio/best[height<=${quality}]/best`;
                }
                args.push('--format', formatOption);
                args.push('--merge-output-format', 'mp4');
                args.push('--output', outputPath);
            }

            // Run yt-dlp with proper stderr capture
            await runYtdlp(url, args, jobId);

            const files = fs.readdirSync(downloadsDir);
            const downloadedFile = files.find(f => f.startsWith(`${tempId}---`));

            if (downloadedFile) {
                const localPath = path.join(downloadsDir, downloadedFile);
                const downloadName = downloadedFile.replace(`${tempId}---`, '');

                activeJobs.set(tempId, { s3Key: null, filename: downloadName, localPath: localPath });
                sendProgress(jobId, { type: 'ready', filename: downloadName, tempId: tempId });
                logger.info(`[Job ${jobId}] ✅ yt-dlp Download SUCCESS: ${downloadName}`);
                return;
            }

            // If yt-dlp succeeded (exit 0) but no file found — retry without proxy
            if (proxyAlive) {
                logger.warn(`[Job ${jobId}] yt-dlp exit 0 but no file found, retrying without proxy...`);
                const argsNoProxy = args.filter(a => a !== '--proxy' && a !== 'socks5://127.0.0.1:4001');
                const tempId2 = crypto.randomBytes(8).toString('hex');
                const argsRetry = argsNoProxy.map(a => a.replace(tempId, tempId2));

                await runYtdlp(url, argsRetry, jobId);

                const files2 = fs.readdirSync(downloadsDir);
                const downloadedFile2 = files2.find(f => f.startsWith(`${tempId2}---`));
                if (downloadedFile2) {
                    const localPath2 = path.join(downloadsDir, downloadedFile2);
                    const downloadName2 = downloadedFile2.replace(`${tempId2}---`, '');
                    activeJobs.set(tempId2, { s3Key: null, filename: downloadName2, localPath: localPath2 });
                    sendProgress(jobId, { type: 'ready', filename: downloadName2, tempId: tempId2 });
                    logger.info(`[Job ${jobId}] ✅ yt-dlp (no-proxy retry) SUCCESS: ${downloadName2}`);
                    return;
                }
            }
        }

        throw new Error('All download engines failed. The video may be restricted or unavailable in this region.');

    } catch (err) {
        logger.error(`[Job ${jobId}] ❌ Download failed: ${err.message}`);
        sendProgress(jobId, { type: 'error', message: err.message || 'Failed to download video.' });
    }
});

// GET /api/serve
app.get('/api/serve', async (req, res) => {
    const { tempId, filename } = req.query;
    if (!tempId) return res.status(400).json({ error: 'tempId is required' });

    const jobMeta = activeJobs.get(tempId);
    if (!jobMeta || !jobMeta.localPath || !fs.existsSync(jobMeta.localPath)) {
        return res.status(404).json({ error: 'File expired or not found.' });
    }

    const displayName = filename || jobMeta.filename || 'download.mp4';
    const stat = fs.statSync(jobMeta.localPath);

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);

    res.download(jobMeta.localPath, displayName, (err) => {
        if (err && err.code !== 'ECONNRESET' && err.message !== 'Request aborted' && !res.headersSent) {
            logger.error(`Error serving file ${tempId}: ${err.message}`);
        }
        setTimeout(() => {
            try {
                if (fs.existsSync(jobMeta.localPath)) fs.unlinkSync(jobMeta.localPath);
                activeJobs.delete(tempId);
            } catch (e) {}
        }, 30000);
    });
});

// Cleanup stale download files (older than 30 minutes)
function cleanupStaleFiles() {
    const downloadsDir = path.join(__dirname, 'downloads');
    if (!fs.existsSync(downloadsDir)) return;
    const now = Date.now();
    try {
        const files = fs.readdirSync(downloadsDir);
        for (const f of files) {
            if (f === '.gitkeep') continue;
            const fp = path.join(downloadsDir, f);
            try {
                const stat = fs.statSync(fp);
                if (now - stat.mtimeMs > 30 * 60 * 1000) {
                    fs.unlinkSync(fp);
                    logger.info(`Cleaned up stale file: ${f}`);
                }
            } catch (e) {}
        }
    } catch (e) {}
}
setInterval(cleanupStaleFiles, 10 * 60 * 1000); // Every 10 minutes

app.listen(PORT, () => {
    logger.info(`Server running on port ${PORT}`);
});