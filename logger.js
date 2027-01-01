const fs = require('fs');
const path = require('path');
const storage = require('./storage');

const LOGS_DIR = path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOGS_DIR, 'app.log');
const LOG_BACKUP_FILE = path.join(LOGS_DIR, 'app.log.1');
const MAX_LOG_BYTES = Math.max(256 * 1024, Number(process.env.LOG_MAX_BYTES) || 5 * 1024 * 1024);

if (!fs.existsSync(LOGS_DIR)) {
    try { fs.mkdirSync(LOGS_DIR, { recursive: true }); } catch {}
}

function redactUrl(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || ''));
        return `${parsed.origin}${parsed.pathname}`;
    } catch {
        return '[invalid-url]';
    }
}

function formatMessage(level, message, meta) {
    const timestamp = new Date().toISOString();
    const metaString = meta ? ` | ${JSON.stringify(meta)}` : '';
    return `[${timestamp}] [${level}] ${message}${metaString}`;
}

const colors = {
    INFO: '\x1b[32m',
    WARN: '\x1b[33m',
    ERROR: '\x1b[31m',
    DEBUG: '\x1b[36m',
    RESET: '\x1b[0m'
};

let rotating = false;
function rotateIfNeeded() {
    if (rotating) return;
    try {
        if (!fs.existsSync(LOG_FILE)) return;
        const { size } = fs.statSync(LOG_FILE);
        if (size < MAX_LOG_BYTES) return;
        rotating = true;
        if (fs.existsSync(LOG_BACKUP_FILE)) fs.unlinkSync(LOG_BACKUP_FILE);
        fs.renameSync(LOG_FILE, LOG_BACKUP_FILE);
    } catch {
        // Ignore rotation failures on read-only filesystems
    } finally {
        rotating = false;
    }
}

function writeLog(level, message, meta) {
    const uppercaseLevel = level.toUpperCase();
    const rawMsg = formatMessage(uppercaseLevel, message, meta);

    const color = colors[uppercaseLevel] || colors.RESET;
    console.log(`${color}${rawMsg}${colors.RESET}`);

    if (!fs.existsSync(LOGS_DIR)) {
        try { fs.mkdirSync(LOGS_DIR, { recursive: true }); } catch {}
    }
    rotateIfNeeded();
    fs.appendFile(LOG_FILE, rawMsg + '\n', () => {});
}

// Cloud log sync is strictly opt-in so S3 storage credentials never ship logs unexpectedly
const cloudLogSyncEnabled = storage.isCloudEnabled() && process.env.SYNC_LOGS_TO_CLOUD === 'true';

async function syncLogs() {
    if (!cloudLogSyncEnabled) return;
    try {
        if (fs.existsSync(LOG_FILE)) {
            await storage.uploadFile(LOG_FILE, 'logs/app.log');
            writeLog('INFO', 'Synced local logs to Cloud Storage.');
        }
    } catch (error) {
        writeLog('ERROR', `Failed to sync logs to Cloud Storage: ${error.message}`);
    }
}

if (cloudLogSyncEnabled) {
    setInterval(syncLogs, 30 * 60 * 1000).unref();
}

module.exports = {
    info: (msg, meta) => writeLog('INFO', msg, meta),
    warn: (msg, meta) => writeLog('WARN', msg, meta),
    error: (msg, meta) => writeLog('ERROR', msg, meta),
    debug: (msg, meta) => writeLog('DEBUG', msg, meta),
    redactUrl,
    syncLogs
};
