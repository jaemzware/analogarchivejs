//get cert with: google "self signed certificate"
//openssl req -nodes -new -x509 -keyout server.key -out server.cert
import 'dotenv/config';
import { parseFile, parseBuffer } from 'music-metadata';
import { createServer as createHttpServer } from 'http';
import { createServer as createHttpsServer, request as httpsRequest } from 'https';
import {promises, readFileSync} from 'fs';
import {join, extname, dirname, resolve, sep} from 'path';
import * as url from 'url';
import express from 'express';
import B2 from 'backblaze-b2';
import {tmpdir, homedir} from 'os';
import sharp from 'sharp';

const app = express();
const cliPort = parseInt(process.argv[2], 10);
const port = (Number.isInteger(cliPort) && cliPort > 0) ? cliPort : (process.env.PORT || 55557);
const __dirname = url.fileURLToPath(new URL('.', import.meta.url));
const useHttps = process.env.USE_HTTPS === 'true';
//use self-signed certificate for localhost development
const options = useHttps
    ? {key: readFileSync(process.env.SSL_KEY_PATH), cert: readFileSync(process.env.SSL_CERT_PATH)}
    : null;
const directoryPathMusic = process.env.MUSIC_DIRECTORY || "./music";
const showSettings = process.env.SHOW_SETTINGS !== 'false';

// Cache for media files - always scans fresh on startup
let musicFilesCache = null;
let imageFilesCache = null;
let videoFilesCache = null;

// In-memory cache for B2 metadata - ephemeral, privacy-focused
const metadataCache = new Map();
const folderListingCache = new Map();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (configurable)

// Persistent disk cache directory for B2 metadata (stored in app directory, not music directory)
const b2MetadataCacheDir = join(__dirname, '.b2-metadata-cache');
// Bump to invalidate existing disk cache entries (2: fixed durations of files larger than the metadata chunk)
const B2_METADATA_CACHE_VERSION = 2;

// Helper function to check if cache entry is still valid
function isCacheValid(cacheEntry) {
    return cacheEntry && (Date.now() - cacheEntry.timestamp) < CACHE_TTL_MS;
}

// Normalize music-metadata's picture.format into a proper MIME type.
// Older ID3v2.2 tags store bare codes like "PNG" or "JPG" instead of "image/png",
// which would otherwise produce a malformed data URI.
function normalizePictureMimeType(format) {
    if (/^image\/[a-z0-9.+-]+$/i.test(format)) {
        return format;
    }
    const bareCodeMap = {
        PNG: 'image/png',
        JPG: 'image/jpeg',
        JPEG: 'image/jpeg',
        GIF: 'image/gif',
        BMP: 'image/bmp',
        WEBP: 'image/webp'
    };
    return bareCodeMap[String(format).toUpperCase()] || 'image/jpeg';
}

// Get disk cache path for a B2 file
function getB2MetadataCachePath(b2FilePath) {
    // Replace slashes with double underscore to create flat file structure
    const safeName = b2FilePath.replace(/\//g, '__').replace(/[^a-zA-Z0-9_.-]/g, '_');
    return join(b2MetadataCacheDir, `${safeName}.json`);
}

// Load B2 metadata from disk cache
async function loadB2MetadataFromDisk(b2FilePath) {
    try {
        const cachePath = getB2MetadataCachePath(b2FilePath);
        const data = await promises.readFile(cachePath, 'utf8');
        const cached = JSON.parse(data);
        if (cached.version === B2_METADATA_CACHE_VERSION && isCacheValid(cached)) {
            return cached;
        }
    } catch (err) {
        // Cache miss or invalid - that's fine
    }
    return null;
}

// Save B2 metadata to disk cache
async function saveB2MetadataToDisk(b2FilePath, data) {
    try {
        await promises.mkdir(b2MetadataCacheDir, { recursive: true });
        const cachePath = getB2MetadataCachePath(b2FilePath);
        const cacheEntry = { data, timestamp: Date.now(), version: B2_METADATA_CACHE_VERSION };
        await promises.writeFile(cachePath, JSON.stringify(cacheEntry));
    } catch (err) {
        console.error('Error saving B2 metadata to disk cache:', err.message);
    }
}

// Total file size from a ranged download's Content-Range header ("bytes 0-N/TOTAL")
function getTotalSizeFromContentRange(headers) {
    const contentRange = headers?.['content-range'] || headers?.['Content-Range'];
    const match = /\/(\d+)\s*$/.exec(contentRange || '');
    return match ? parseInt(match[1], 10) : undefined;
}

// Duration of an MP3 when only its first chunk was downloaded. music-metadata can only
// count the frames it was given, so a truncated buffer always reports the chunk's duration
// (e.g. 10MB @ 192kbps = 7:16). Estimate from the full file size and bitrate instead.
function getMpegDuration(buffer, format, totalSize) {
    if (!totalSize || totalSize <= buffer.length || !format.bitrate) {
        return format.duration;
    }
    // Exclude the ID3v2 tag (which can hold large artwork) from the audio byte count
    let tagSize = 0;
    if (buffer.length >= 10 && buffer.toString('latin1', 0, 3) === 'ID3') {
        tagSize = 10 + ((buffer[6] & 0x7f) << 21 | (buffer[7] & 0x7f) << 14 | (buffer[8] & 0x7f) << 7 | (buffer[9] & 0x7f));
    }
    return (totalSize - tagSize) * 8 / format.bitrate;
}

// Backblaze B2 configuration
const b2 = new B2({
    applicationKeyId: process.env.B2_APPLICATION_KEY_ID, // Set these in your environment
    applicationKey: process.env.B2_APPLICATION_KEY
});
const bucketName = process.env.B2_BUCKET_NAME;

// Cache the connectivity check result to avoid hammering B2 API
let connectivityCache = {
    result: null,
    timestamp: 0
};

// Cache the bucketId lookup - it never changes for a given bucketName, and
// calling b2.getBucket() on every proxy/metadata request was hammering B2's
// listBucketInfo API and triggering 503 service_unavailable under load.
let cachedBucketId = null;
async function getCachedBucketId() {
    if (cachedBucketId) return cachedBucketId;
    const bucket = await b2.getBucket({ bucketName });
    cachedBucketId = bucket.data.buckets[0].bucketId;
    return cachedBucketId;
}
const CONNECTIVITY_CACHE_MS = 5 * 60 * 1000; // 5 minutes

// Helper to check if we have internet/B2 connectivity
async function checkB2Connectivity() {
    // Return cached result if still valid
    if (connectivityCache.result &&
        (Date.now() - connectivityCache.timestamp) < CONNECTIVITY_CACHE_MS) {
        console.log('B2 connectivity check - using cached result');
        return connectivityCache.result;
    }

    console.log('B2 connectivity check - performing fresh check');
    try {
        // Set a timeout for the connection check
        await Promise.race([
            b2.authorize(),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Connection timeout')), 30000)
            )
        ]);
        const result = { connected: true };

        // Cache the successful result
        connectivityCache = {
            result: result,
            timestamp: Date.now()
        };

        return result;
    } catch (err) {
        console.log('B2 connectivity check failed:', err.message);
        // Determine if it's a network error or auth error
        const isNetworkError =
            err.code === 'ENOTFOUND' ||
            err.code === 'ECONNREFUSED' ||
            err.code === 'ETIMEDOUT' ||
            err.code === 'EAI_AGAIN' ||
            err.message.includes('timeout') ||
            err.message.includes('network') ||
            err.message.toLowerCase().includes('getaddrinfo');

        const result = {
            connected: false,
            isNetworkError,
            error: err.message
        };

        // Cache the failed result
        connectivityCache = {
            result: result,
            timestamp: Date.now()
        };

        return result;
    }
}

// Thumbnail generation with disk caching
const THUMB_SIZE = 200;

async function generateThumbnail(imagePath, thumbPath) {
    try {
        await sharp(imagePath)
            .resize(THUMB_SIZE, THUMB_SIZE, {
                fit: 'cover',
                position: 'center'
            })
            .jpeg({ quality: 80 })
            .toFile(thumbPath);
        return true;
    } catch (err) {
        if (err.message && err.message.includes('has not been built in')) {
            console.warn(`Skipping thumbnail for ${imagePath}: unsupported image format (${err.message})`);
        } else {
            console.error('Error generating thumbnail:', err);
        }
        return false;
    }
}

async function getThumbnail(relativePath) {
    // Create thumbnail subdirectory structure matching original
    const thumbRelativePath = join('.thumbs', 'local', relativePath + '.thumb.jpg');
    const thumbFullPath = join(musicStaticPath, thumbRelativePath);
    const imageFullPath = join(musicStaticPath, relativePath);

    // Check if thumbnail already exists
    try {
        await promises.access(thumbFullPath);
        return thumbFullPath; // Thumbnail exists, return path
    } catch {
        // Thumbnail doesn't exist, generate it
        const thumbDir = join(thumbFullPath, '..');
        await promises.mkdir(thumbDir, { recursive: true });

        const success = await generateThumbnail(imageFullPath, thumbFullPath);
        if (success) {
            return thumbFullPath;
        }
        return null; // Failed to generate thumbnail
    }
}

async function getB2Thumbnail(folderName, relativePath) {
    // Create thumbnail path for B2 images
    const thumbRelativePath = join('.thumbs', folderName, relativePath + '.thumb.jpg');
    const thumbFullPath = join(musicStaticPath, thumbRelativePath);

    // Check if thumbnail already exists
    try {
        await promises.access(thumbFullPath);
        console.log(`✓ Thumbnail cache hit for B2: ${folderName}/${relativePath}`);
        return thumbFullPath;
    } catch {
        // Thumbnail doesn't exist, need to download from B2 and generate
        console.log(`✗ Thumbnail cache miss for B2: ${folderName}/${relativePath}, generating...`);

        const thumbDir = join(thumbFullPath, '..');
        await promises.mkdir(thumbDir, { recursive: true });

        try {
            // Download image from B2 to temporary file
            await b2.authorize();
            const bucketId = await getCachedBucketId();

            const b2FilePath = `${folderName}/${relativePath}`;
            const downloadResponse = await b2.downloadFileByName({
                bucketName: bucketName,
                fileName: b2FilePath,
                responseType: 'arraybuffer'
            });

            // Create temporary file
            const tempImagePath = join(tmpdir(), `b2-image-${Date.now()}-${Math.random().toString(36).substring(7)}`);
            await promises.writeFile(tempImagePath, Buffer.from(downloadResponse.data));

            // Generate thumbnail from temp file
            const success = await generateThumbnail(tempImagePath, thumbFullPath);

            // Clean up temp file
            try {
                await promises.unlink(tempImagePath);
            } catch (err) {
                console.error('Error deleting temp file:', err);
            }

            if (success) {
                console.log(`✓ Generated B2 thumbnail: ${folderName}/${relativePath}`);
                return thumbFullPath;
            }
            return null;
        } catch (err) {
            console.error(`Error downloading/generating B2 thumbnail:`, err);
            return null;
        }
    }
}

// Generate offline error page
function generateOfflinePage(folderName) {
    return `<!DOCTYPE html>
<html>
<head>
    <title>analogarchivejs - ${folderName.charAt(0).toUpperCase() + folderName.slice(1)} (Offline)</title>
    <link rel="stylesheet" href="styles.css">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <style>
        .offline-container {
            max-width: 600px;
            margin: 100px auto;
            padding: 40px;
            text-align: center;
            background: linear-gradient(135deg, #1e3c72, #2a5298);
            border-radius: 15px;
            box-shadow: 0 10px 30px rgba(0,0,0,0.3);
        }
        .offline-icon {
            font-size: 80px;
            margin-bottom: 20px;
        }
        .offline-title {
            color: #fff;
            font-size: 32px;
            margin-bottom: 15px;
            font-weight: bold;
        }
        .offline-message {
            color: #cce5ff;
            font-size: 18px;
            line-height: 1.6;
            margin-bottom: 30px;
        }
        .offline-details {
            background: rgba(0,0,0,0.2);
            padding: 20px;
            border-radius: 8px;
            margin-bottom: 30px;
            text-align: left;
        }
        .offline-details h3 {
            color: #fff;
            margin-top: 0;
            font-size: 18px;
        }
        .offline-details ul {
            color: #cce5ff;
            list-style-type: none;
            padding-left: 0;
        }
        .offline-details li {
            margin: 10px 0;
            padding-left: 25px;
            position: relative;
        }
        .offline-details li:before {
            content: "\\2022";
            position: absolute;
            left: 0;
            color: #4CAF50;
        }
        .back-button {
            display: inline-block;
            padding: 12px 30px;
            background-color: #4CAF50;
            color: white;
            text-decoration: none;
            border-radius: 5px;
            font-size: 16px;
            transition: background-color 0.3s;
        }
        .back-button:hover {
            background-color: #45a049;
        }
        .nav-links {
            margin-top: 30px;
            padding-top: 20px;
            border-top: 1px solid rgba(255,255,255,0.2);
        }
        .nav-links a {
            color: #cce5ff;
            text-decoration: none;
            margin: 0 15px;
        }
        .nav-links a:hover {
            color: #fff;
            text-decoration: underline;
        }
    </style>
</head>
<body>
    <div class="offline-container">
        <div class="offline-icon">&#127794;&#128225;</div>
        <h1 class="offline-title">No Internet Gateway</h1>
        <p class="offline-message">
            You're connected to the local WiFi access point, but there's no internet connection available. 
            Cloud storage locations (/${folderName}) require internet access.
        </p>
        
        <div class="offline-details">
            <h3>What's Still Available:</h3>
            <ul>
                <li>Local music collection works perfectly</li>
                <li>All locally stored files are accessible</li>
                <li>Full playback and metadata features</li>
            </ul>
        </div>

        <p style="color: #cce5ff; font-size: 14px; margin-bottom: 20px;">
            <strong>Why this happens:</strong><br>
            The /${folderName} endpoint streams from Backblaze B2 cloud storage, which requires an active internet connection. 
            When serving from a wireless access point without internet (like "in the woods"), only local storage is available.
        </p>

        <a href="/" class="back-button">View Local Music</a>
        
        <div class="nav-links">
            <a href="/">Local Music</a> |
            <a href="/analog">Analog (Offline)</a> |
            <a href="/live">Live (Offline)</a> |
            <a href="/digital">Digital (Offline)</a>
        </div>
    </div>
</body>
</html>`;
}

//make files available in music subdirectory
const musicStaticPath = directoryPathMusic.startsWith('./')
    ? join(__dirname, directoryPathMusic.substring(2))
    : directoryPathMusic;
app.use('/music', express.static(musicStaticPath, {
    setHeaders: (res, path) => {
        const lowerPath = path.toLowerCase();
        // Set proper content-type headers to prevent download prompts
        // Audio files
        if (lowerPath.endsWith('.flac')) {
            res.set('Content-Type', 'audio/flac');
        } else if (lowerPath.endsWith('.m4b')) {
            res.set('Content-Type', 'audio/mp4');
        } else if (lowerPath.endsWith('.mp3')) {
            res.set('Content-Type', 'audio/mpeg');
        }
        // Image files
        else if (lowerPath.endsWith('.jpg') || lowerPath.endsWith('.jpeg')) {
            res.set('Content-Type', 'image/jpeg');
        } else if (lowerPath.endsWith('.png')) {
            res.set('Content-Type', 'image/png');
        } else if (lowerPath.endsWith('.gif')) {
            res.set('Content-Type', 'image/gif');
        } else if (lowerPath.endsWith('.webp')) {
            res.set('Content-Type', 'image/webp');
        } else if (lowerPath.endsWith('.svg')) {
            res.set('Content-Type', 'image/svg+xml');
        } else if (lowerPath.endsWith('.avif')) {
            res.set('Content-Type', 'image/avif');
        } else if (lowerPath.endsWith('.bmp')) {
            res.set('Content-Type', 'image/bmp');
        } else if (lowerPath.endsWith('.heic')) {
            res.set('Content-Type', 'image/heic');
        }
        // Video files - also add CORS header for canvas thumbnail capture
        else if (lowerPath.endsWith('.mp4')) {
            res.set('Content-Type', 'video/mp4');
            res.set('Access-Control-Allow-Origin', '*');
        } else if (lowerPath.endsWith('.webm')) {
            res.set('Content-Type', 'video/webm');
            res.set('Access-Control-Allow-Origin', '*');
        } else if (lowerPath.endsWith('.ogv')) {
            res.set('Content-Type', 'video/ogg');
            res.set('Access-Control-Allow-Origin', '*');
        } else if (lowerPath.endsWith('.mov')) {
            res.set('Content-Type', 'video/quicktime');
            res.set('Access-Control-Allow-Origin', '*');
        } else if (lowerPath.endsWith('.avi')) {
            res.set('Content-Type', 'video/x-msvideo');
            res.set('Access-Control-Allow-Origin', '*');
        } else if (lowerPath.endsWith('.mkv')) {
            res.set('Content-Type', 'video/x-matroska');
            res.set('Access-Control-Allow-Origin', '*');
        }
        // Allow range requests for seeking (important for audio and video)
        res.set('Accept-Ranges', 'bytes');
    }
}));
app.get('/favicon.ico', function(req,res){
    res.sendFile(__dirname + '/favicon.ico');
});
app.get('/styles.css', function(req, res) {
    res.set('Content-Type', 'text/css');
    res.sendFile(__dirname + '/styles.css');
});
app.get('/audio-handler.js', function(req, res) {
    res.set('Content-Type', 'application/javascript');
    res.sendFile(__dirname + '/audio-handler.js');
});
app.get('/discogs-service.js', function(req, res) {
    res.set('Content-Type', 'application/javascript');
    res.sendFile(__dirname + '/discogs-service.js');
});

// Thumbnail endpoint - generates and serves thumbnails for both local and B2 images
app.get('/thumb/:source/:path(*)', async (req, res) => {
    try {
        const source = req.params.source; // 'local', 'analog', 'live', or 'digital'
        const relativePath = req.params.path;

        let thumbPath;

        if (source === 'local') {
            // Handle local images
            thumbPath = await getThumbnail(relativePath);
        } else if (['analog', 'live', 'digital'].includes(source)) {
            // Handle B2 images
            thumbPath = await getB2Thumbnail(source, relativePath);
        } else {
            return res.status(400).send('Invalid source');
        }

        if (thumbPath) {
            res.set('Content-Type', 'image/jpeg');
            res.set('Cache-Control', 'public, max-age=31536000'); // Cache for 1 year
            res.sendFile(thumbPath);
        } else {
            res.status(500).send('Failed to generate thumbnail');
        }
    } catch (err) {
        console.error('Thumbnail error:', err);
        res.status(500).send('Error generating thumbnail');
    }
});

// Cloud connectivity status endpoint
app.get('/api/cloud-status', async (req, res) => {
    const connectivity = await checkB2Connectivity();
    res.json({
        online: connectivity.connected,
        isNetworkError: connectivity.isNetworkError || false
    });
});

// Active listeners - in-memory and ephemeral. Each browser tab sends a heartbeat while
// it's playing audio; entries that stop reporting expire after LISTENER_TTL_MS.
const activeListeners = new Map();
const LISTENER_TTL_MS = 45 * 1000;
const MAX_LISTENERS = 500;
const LISTENER_SOURCES = new Set(['root', 'analog', 'live', 'digital']);

function pruneListeners() {
    const cutoff = Date.now() - LISTENER_TTL_MS;
    for (const [id, listener] of activeListeners) {
        if (listener.lastSeen < cutoff) {
            activeListeners.delete(id);
        }
    }
}

app.post('/api/listeners/heartbeat', express.json({ limit: '4kb' }), (req, res) => {
    const { id, playing, title, artist, album, path, source } = req.body || {};
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) {
        return res.status(400).json({ error: 'Invalid listener id' });
    }

    if (!playing) {
        activeListeners.delete(id);
        return res.json({ ok: true });
    }

    pruneListeners();
    if (!activeListeners.has(id) && activeListeners.size >= MAX_LISTENERS) {
        return res.status(429).json({ error: 'Too many listeners' });
    }

    const clean = (value, max = 200) => (typeof value === 'string' ? value.slice(0, max) : '');
    activeListeners.set(id, {
        title: clean(title),
        artist: clean(artist),
        album: clean(album),
        path: clean(path, 1000),
        source: LISTENER_SOURCES.has(source) ? source : 'root',
        lastSeen: Date.now()
    });
    res.json({ ok: true });
});

app.get('/api/listeners', (req, res) => {
    pruneListeners();
    const listeners = [...activeListeners].map(([id, listener]) => ({
        title: listener.title,
        artist: listener.artist,
        album: listener.album,
        path: listener.path,
        source: listener.source,
        isYou: id === req.query.me
    }));
    res.json({ count: listeners.length, listeners });
});

// Discogs configuration endpoint
app.get('/api/discogs-config', function(req, res) {
    res.json({
        hasToken: !!process.env.DISCOGS_API_TOKEN,
        collectionUrl: process.env.DISCOGS_COLLECTION_URL
    });
});

// Internet connectivity check (cached briefly so we don't probe on every track)
const INTERNET_CHECK_TTL_MS = 30000;
let internetStatusCache = { online: null, checkedAt: 0 };
let internetCheckInFlight = null;

async function checkInternet() {
    if (Date.now() - internetStatusCache.checkedAt < INTERNET_CHECK_TTL_MS) {
        return internetStatusCache.online;
    }
    if (!internetCheckInFlight) {
        internetCheckInFlight = fetch('https://api.discogs.com/', {
            method: 'HEAD',
            signal: AbortSignal.timeout(3000)
        })
            .then(() => true)
            .catch(() => false)
            .then(online => {
                internetStatusCache = { online, checkedAt: Date.now() };
                internetCheckInFlight = null;
                return online;
            });
    }
    return internetCheckInFlight;
}

app.get('/api/internet-status', async (req, res) => {
    res.json({ online: await checkInternet() });
});

// Discogs API proxy endpoint
app.get('/api/discogs-proxy', async (req, res) => {
    try {
        const { url } = req.query;

        if (!url) {
            return res.status(400).json({ error: 'Missing url parameter' });
        }

        // Verify it's a Discogs API URL
        if (!url.startsWith('https://api.discogs.com/')) {
            return res.status(400).json({ error: 'Invalid Discogs API URL' });
        }

        const headers = {
            'User-Agent': 'AnalogArchive/1.0'
        };

        if (process.env.DISCOGS_API_TOKEN) {
            headers['Authorization'] = `Discogs token=${process.env.DISCOGS_API_TOKEN}`;
        }

        const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
        const data = await response.json();

        if (!response.ok) {
            return res.status(response.status).json(data);
        }

        res.json(data);
    } catch (error) {
        // Network-level failure (no route / DNS / timeout): report as offline
        if (error.name === 'TypeError' || error.name === 'TimeoutError') {
            internetStatusCache = { online: false, checkedAt: Date.now() };
            return res.status(503).json({ error: 'No internet gateway', offline: true });
        }
        console.error('Discogs proxy error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Local metadata endpoint for root endpoint files
app.get('/localmetadata/:filename(.*)', async (req, res) => {
    try {
        const filename = decodeURIComponent(req.params.filename);
        const filePath = join(directoryPathMusic, filename);

        console.log(`Getting local metadata for: ${filePath}`);

        // Parse metadata from local file
        const fileExt = extname(filePath).toLowerCase();
        let mimeType;
        if (fileExt === '.flac') {
            mimeType = 'audio/flac';
        } else if (fileExt === '.m4b') {
            mimeType = 'audio/mp4';
        } else {
            mimeType = 'audio/mpeg';
        }
        const metadata = await parseFile(filePath, { mimeType });
        const artwork = await extractArtwork(filePath);

        console.log('Local metadata parsed successfully');
        console.log('Artist:', metadata.common.artist);
        console.log('Title:', metadata.common.title);
        console.log('Album:', metadata.common.album);

        // Get file stats for size and dates
        const stats = await promises.stat(filePath);

        // Return metadata as JSON
        res.json({
            artist: metadata.common.artist || 'Unknown Artist',
            album: metadata.common.album || 'Unknown Album',
            title: metadata.common.title || filename,
            artwork: artwork,
            duration: metadata.format.duration || 0,
            // Additional metadata
            year: metadata.common.year,
            genre: metadata.common.genre?.[0],
            trackNumber: metadata.common.track?.no,
            composer: metadata.common.composer?.[0],
            comment: metadata.common.comment?.[0],
            // Format info
            bitrate: metadata.format.bitrate,
            sampleRate: metadata.format.sampleRate,
            codec: metadata.format.codec,
            numberOfChannels: metadata.format.numberOfChannels,
            // File info
            fileSize: stats.size,
            createdDate: stats.birthtime,
            modifiedDate: stats.mtime
        });
    } catch (err) {
        console.error('Error getting local metadata:', err);
        res.status(500).json({ error: 'Local metadata extraction failed', message: err.message });
    }
});

// Metadata endpoint to get song info from B2 files
app.get('/b2metadata/:folder/:filename(*)', async (req, res) => {
    try {
        await b2.authorize();
        const folder = req.params.folder;
        const filename = decodeURIComponent(req.params.filename);
        const fullPath = `${folder}/${filename}`;

        console.log(`Getting metadata for: ${fullPath}`);

        // Check in-memory cache first
        const cacheKey = fullPath;
        const cachedData = metadataCache.get(cacheKey);
        if (isCacheValid(cachedData)) {
            console.log(`✓ Cache hit for metadata: ${fullPath}`);
            return res.json(cachedData.data);
        }

        // Check persistent disk cache
        const diskCached = await loadB2MetadataFromDisk(fullPath);
        if (diskCached) {
            console.log(`✓ Disk cache hit for metadata: ${fullPath}`);
            // Also populate in-memory cache
            metadataCache.set(cacheKey, diskCached);
            return res.json(diskCached.data);
        }
        console.log(`✗ Cache miss for metadata: ${fullPath}`);

        // Download only first 10MB for metadata extraction (includes artwork)
        // Metadata and album art are typically in the first few MB of audio files
        console.log(`Downloading first 10MB for metadata extraction`);

        const METADATA_CHUNK_SIZE = 10 * 1024 * 1024; // 10MB

        // Download file from B2 with range header
        const fileData = await b2.downloadFileByName({
            bucketName: bucketName,
            fileName: fullPath,
            responseType: 'arraybuffer',
            axios: {
                headers: {
                    'Range': `bytes=0-${METADATA_CHUNK_SIZE - 1}`
                }
            }
        });

        // The actual file data is in fileData.data, but we need to handle the response correctly
        const rawData = fileData.data;

        if (rawData) {
            // Convert to buffer for metadata parsing
            let buffer;
            if (Buffer.isBuffer(rawData)) {
                buffer = rawData;
            } else if (rawData instanceof ArrayBuffer) {
                buffer = Buffer.from(rawData);
            } else if (rawData instanceof Uint8Array) {
                buffer = Buffer.from(rawData);
            } else if (typeof rawData === 'object' && rawData.data) {
                // Handle nested data structure
                if (Buffer.isBuffer(rawData.data)) {
                    buffer = rawData.data;
                } else if (rawData.data instanceof ArrayBuffer) {
                    buffer = Buffer.from(rawData.data);
                } else if (rawData.data instanceof Uint8Array) {
                    buffer = Buffer.from(rawData.data);
                } else {
                    buffer = Buffer.from(rawData.data);
                }
            } else {
                buffer = Buffer.from(rawData);
            }

            console.log(`Buffer size: ${buffer.length} bytes`);

            const lowerPath = fullPath.toLowerCase();
            const isFlac = lowerPath.endsWith('.flac');
            const isM4b = lowerPath.endsWith('.m4b');

            try {
                let mimeType;
                if (isFlac) {
                    mimeType = 'audio/flac';
                } else if (isM4b) {
                    mimeType = 'audio/mp4';
                } else {
                    mimeType = 'audio/mpeg';
                }
                const metadata = await parseBuffer(buffer, { mimeType }, {
                    duration: true,
                    skipCovers: false
                });
                const totalSize = getTotalSizeFromContentRange(fileData.headers);
                const duration = mimeType === 'audio/mpeg'
                    ? getMpegDuration(buffer, metadata.format, totalSize)
                    : metadata.format.duration;

                console.log('Metadata parsed successfully');
                console.log('Artist:', metadata.common.artist);
                console.log('Title:', metadata.common.title);
                console.log('Album:', metadata.common.album);
                // console.log('Picture array:', metadata.common.picture);

                // Extract artwork with better error handling
                let artwork = "";
                if (metadata.common.picture && metadata.common.picture.length > 0) {
                    const picture = metadata.common.picture[0];
                    const mimeFormat = picture.format || 'image/jpeg';

                    if (picture.data) {
                        // Handle both Buffer and Uint8Array, return as data URI
                        let base64Data;
                        if (Buffer.isBuffer(picture.data)) {
                            base64Data = picture.data.toString('base64');
                        } else if (picture.data instanceof Uint8Array) {
                            base64Data = Buffer.from(picture.data).toString('base64');
                        } else {
                            base64Data = Buffer.from(picture.data).toString('base64');
                        }
                        artwork = `data:${mimeFormat};base64,${base64Data}`;
                        console.log('Artwork extracted, size:', base64Data.length);
                    } else {
                        console.log('Picture data is empty');
                    }
                } else {
                    console.log('No artwork found in metadata');
                }

                // Get file size from response headers
                const contentLength = fileData.headers?.['content-length'] ||
                                     fileData.headers?.['Content-Length'];

                // Prepare metadata response (for B2, we already parse ID3 tags for artwork)
                const metadataResponse = {
                    artist: metadata.common.artist || 'Unknown Artist',
                    album: metadata.common.album || 'Unknown Album',
                    title: metadata.common.title || filename,
                    artwork: artwork,
                    duration: duration || 0,
                    // Additional metadata from ID3 tags
                    year: metadata.common.year,
                    genre: metadata.common.genre?.[0],
                    trackNumber: metadata.common.track?.no,
                    composer: metadata.common.composer?.[0],
                    comment: metadata.common.comment?.[0],
                    // Format info
                    bitrate: metadata.format.bitrate,
                    sampleRate: metadata.format.sampleRate,
                    codec: metadata.format.codec,
                    numberOfChannels: metadata.format.numberOfChannels,
                    // File info from B2
                    fileSize: totalSize || (contentLength ? parseInt(contentLength) : undefined)
                };

                // Cache the successful response in memory
                metadataCache.set(cacheKey, {
                    data: metadataResponse,
                    timestamp: Date.now()
                });
                console.log(`✓ Cached metadata for: ${fullPath}`);

                // Also save to persistent disk cache
                saveB2MetadataToDisk(fullPath, metadataResponse);

                // Return metadata as JSON
                res.json(metadataResponse);
            } catch (parseError) {
                console.error('Error parsing B2 metadata:', parseError);
                throw parseError;
            }
        } else {
            res.status(404).json({ error: 'File not found' });
        }
    } catch (err) {
        console.error('Error getting metadata:', err);
        res.status(500).json({ error: 'Metadata extraction failed', message: err.message });
    }
});

// Proxy endpoint to serve B2 files and avoid CORS issues
app.get('/b2proxy/:folder/:filename(*)', async (req, res) => {
    try {
        console.log('=== B2 Proxy Request Start ===');
        console.log(`Folder: ${req.params.folder}`);
        console.log(`Filename param: ${req.params.filename}`);

        await b2.authorize();
        const folder = req.params.folder;
        const filename = decodeURIComponent(req.params.filename);
        const fullPath = `${folder}/${filename}`;

        console.log(`Decoded filename: ${filename}`);
        console.log(`Full path: ${fullPath}`);

        // First, get file info to know the content length
        const bucketId = await getCachedBucketId();

        const fileInfo = await b2.listFileNames({
            bucketId: bucketId,
            startFileName: fullPath,
            maxFileCount: 1,
            prefix: fullPath
        });

        if (!fileInfo.data.files || fileInfo.data.files.length === 0) {
            return res.status(404).send('File not found');
        }

        const fileSize = fileInfo.data.files[0].contentLength;
        console.log(`File size: ${fileSize} bytes`);

        // Set appropriate headers based on file extension
        const lowerFullPath = fullPath.toLowerCase();
        let contentType;
        // Audio
        if (lowerFullPath.endsWith('.flac')) {
            contentType = 'audio/flac';
        } else if (lowerFullPath.endsWith('.m4b')) {
            contentType = 'audio/mp4';
        } else if (lowerFullPath.endsWith('.mp3')) {
            contentType = 'audio/mpeg';
        }
        // Images
        else if (lowerFullPath.endsWith('.jpg') || lowerFullPath.endsWith('.jpeg')) {
            contentType = 'image/jpeg';
        } else if (lowerFullPath.endsWith('.png')) {
            contentType = 'image/png';
        } else if (lowerFullPath.endsWith('.gif')) {
            contentType = 'image/gif';
        } else if (lowerFullPath.endsWith('.webp')) {
            contentType = 'image/webp';
        } else if (lowerFullPath.endsWith('.svg')) {
            contentType = 'image/svg+xml';
        } else if (lowerFullPath.endsWith('.avif')) {
            contentType = 'image/avif';
        } else if (lowerFullPath.endsWith('.bmp')) {
            contentType = 'image/bmp';
        } else if (lowerFullPath.endsWith('.heic')) {
            contentType = 'image/heic';
        }
        // Videos
        else if (lowerFullPath.endsWith('.mp4')) {
            contentType = 'video/mp4';
        } else if (lowerFullPath.endsWith('.webm')) {
            contentType = 'video/webm';
        } else if (lowerFullPath.endsWith('.ogv')) {
            contentType = 'video/ogg';
        } else if (lowerFullPath.endsWith('.mov')) {
            contentType = 'video/quicktime';
        } else if (lowerFullPath.endsWith('.avi')) {
            contentType = 'video/x-msvideo';
        } else if (lowerFullPath.endsWith('.mkv')) {
            contentType = 'video/x-matroska';
        } else {
            contentType = 'application/octet-stream';
        }
        res.set('Content-Type', contentType);
        res.set('Accept-Ranges', 'bytes');
        res.set('Cache-Control', 'public, max-age=3600');
        res.set('Access-Control-Allow-Origin', '*');

        // Stream the file from B2, forwarding the client's Range header so Safari's
        // metadata/seek probes only pull the bytes they ask for instead of the whole
        // file. The backblaze-b2 wrapper's downloadFileByName() rejects any response
        // that isn't a literal 200 (see its getProcessFileSuccess), which would reject
        // B2's valid 206 Partial Content - so this hits B2's download URL directly.
        const encodedFullPath = fullPath.split('/').map(encodeURIComponent).join('/');
        const downloadUrl = new URL(`${b2.downloadUrl}/file/${bucketName}/${encodedFullPath}`);
        const upstreamHeaders = { Authorization: b2.authorizationToken };
        if (req.headers.range) {
            upstreamHeaders.Range = req.headers.range;
        }

        console.log('Starting B2 download stream...', req.headers.range ? `(Range: ${req.headers.range})` : '(full file)');

        const upstreamReq = httpsRequest(downloadUrl, { headers: upstreamHeaders }, (upstreamRes) => {
            if (upstreamRes.statusCode >= 400) {
                console.error(`B2 download responded with status ${upstreamRes.statusCode}`);
                if (!res.headersSent) {
                    res.status(upstreamRes.statusCode === 404 ? 404 : 502).end();
                }
                upstreamRes.resume();
                return;
            }

            res.status(upstreamRes.statusCode); // 200 or 206
            if (upstreamRes.headers['content-length']) {
                res.set('Content-Length', upstreamRes.headers['content-length']);
            }
            if (upstreamRes.headers['content-range']) {
                res.set('Content-Range', upstreamRes.headers['content-range']);
            }

            let streamClosed = false;
            const cleanup = () => {
                if (streamClosed) return;
                streamClosed = true;
                if (!upstreamRes.destroyed) {
                    upstreamRes.destroy();
                    console.log('Cleaned up B2 stream - client disconnected');
                }
            };
            req.on('close', cleanup);
            req.on('aborted', cleanup);
            res.on('close', cleanup);

            upstreamRes.pipe(res);

            upstreamRes.on('end', () => {
                streamClosed = true;
                console.log('=== B2 Proxy Request Success ===');
            });

            upstreamRes.on('error', (streamErr) => {
                console.error('Stream error:', streamErr);
                cleanup();
                if (!res.headersSent) {
                    res.status(500).end();
                }
            });
        });

        upstreamReq.on('error', (reqErr) => {
            console.error('Upstream request error:', reqErr);
            if (!res.headersSent) {
                res.status(502).end();
            }
        });

        req.on('close', () => upstreamReq.destroy());
        upstreamReq.end();
    } catch (err) {
        console.error('=== B2 Proxy Request Error ===');
        console.error('Error type:', err.constructor.name);
        console.error('Error message:', err.message);
        console.error('Error status:', err.status);
        console.error('Error response:', err.response?.data);
        console.error('Full error stack:', err.stack);

        // Don't crash the server, send error response
        try {
            if (!res.headersSent) {
                res.status(500).json({
                    error: 'Proxy error',
                    message: err.message,
                    file: req.params.filename
                });
            }
        } catch (sendError) {
            console.error('Error sending error response:', sendError);
        }
        console.error('=== B2 Proxy Request Error End ===');
    }
});

// Helper function to recursively find all media files in a directory
async function findMediaFiles(dir, baseDir = dir, filesByType = { audio: [], images: [], videos: [] }) {
    const items = await promises.readdir(dir);

    const audioExtensions = ['.mp3', '.flac', '.m4b'];
    const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.avif', '.bmp', '.heic'];
    const videoExtensions = ['.mp4', '.webm', '.ogv', '.mov', '.avi', '.mkv'];

    for (const item of items) {
        // Skip macOS and Windows metadata files BEFORE trying to stat them
        if (item.startsWith('._') || item.startsWith('.__') ||
            item === '.DS_Store' || item.toLowerCase() === 'desktop.ini' ||
            item.toLowerCase() === 'thumbs.db') {
            continue;
        }

        const fullPath = join(dir, item);
        const stats = await promises.stat(fullPath);

        if (stats.isDirectory()) {
            await findMediaFiles(fullPath, baseDir, filesByType);
        } else if (stats.isFile()) {
            const ext = extname(fullPath).toLowerCase();
            let mediaType = null;

            if (audioExtensions.includes(ext)) {
                mediaType = 'audio';
            } else if (imageExtensions.includes(ext)) {
                mediaType = 'images';
            } else if (videoExtensions.includes(ext)) {
                mediaType = 'videos';
            }

            if (mediaType) {
                // Get the relative path from the base directory
                const normalizedBaseDir = join(baseDir);
                const relativePath = fullPath.substring(normalizedBaseDir.length + 1);
                // Extract folder name (empty string if in root)
                const folderPath = relativePath.includes('/')
                    ? relativePath.substring(0, relativePath.lastIndexOf('/'))
                    : '';

                filesByType[mediaType].push({
                    fullPath,
                    relativePath,
                    fileName: item,
                    folderPath,
                    size: stats.size,
                    modified: stats.mtime,
                    mediaType: mediaType
                });
            }
        }
    }

    return filesByType;
}

// Legacy function for backward compatibility
async function findMusicFiles(dir, baseDir = dir, files = []) {
    const result = await findMediaFiles(dir, baseDir);
    return result.audio;
}

// Rescan endpoint
app.get('/rescan', async (req, res) => {
    try {
        console.log('Manual rescan triggered');
        await scanMusicFiles();
        res.json({
            success: true,
            fileCount: musicFilesCache ? musicFilesCache.length : 0,
            message: 'Rescan completed successfully'
        });
    } catch (err) {
        console.error('Rescan failed:', err);
        res.status(500).json({
            success: false,
            error: 'Rescan failed',
            message: err.message
        });
    }
});

// Path to the music symlink/directory itself (not its resolved target)
const musicLinkPath = directoryPathMusic.startsWith('./')
    ? join(__dirname, directoryPathMusic.substring(2))
    : directoryPathMusic;

// Returns the real folder the music symlink currently points at, or null if
// "music" is a plain directory (not a symlink) or doesn't exist yet.
async function getCurrentMusicTarget() {
    try {
        const stat = await promises.lstat(musicLinkPath);
        if (stat.isSymbolicLink()) {
            return await promises.realpath(musicLinkPath);
        }
        return resolve(musicLinkPath);
    } catch (err) {
        return null;
    }
}

// API endpoint: list subdirectories of a given path, for the settings folder browser
app.get('/api/browse-directories', async (req, res) => {
    try {
        const requestedPath = req.query.path;
        const targetPath = requestedPath ? resolve(requestedPath) : homedir();

        const entries = await promises.readdir(targetPath, { withFileTypes: true });
        const directories = entries
            .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
            .map(entry => entry.name)
            .sort((a, b) => a.localeCompare(b));

        const parentPath = dirname(targetPath);

        res.json({
            currentPath: targetPath,
            parentPath: parentPath === targetPath ? null : parentPath,
            directories
        });
    } catch (err) {
        res.status(400).json({ error: 'Unable to read directory', message: err.message });
    }
});

// API endpoint: point the music symlink at a new folder and rescan
app.post('/api/set-music-directory', express.json(), async (req, res) => {
    try {
        const chosenPath = req.body && req.body.path;
        if (!chosenPath) {
            return res.status(400).json({ error: 'Missing path in request body' });
        }

        const resolvedTarget = resolve(chosenPath);
        const stat = await promises.stat(resolvedTarget).catch(() => null);
        if (!stat || !stat.isDirectory()) {
            return res.status(400).json({ error: 'Path does not exist or is not a directory' });
        }

        // Remove the existing music symlink/directory entry, if any, then relink
        const existing = await promises.lstat(musicLinkPath).catch(() => null);
        if (existing) {
            if (existing.isSymbolicLink() || existing.isFile()) {
                await promises.unlink(musicLinkPath);
            } else {
                return res.status(409).json({
                    error: 'A real "music" directory already exists on disk. Remove or rename it before picking a new folder.'
                });
            }
        }

        await promises.symlink(resolvedTarget, musicLinkPath, 'dir');
        await scanMusicFiles();

        res.json({
            success: true,
            musicDirectory: resolvedTarget,
            fileCount: musicFilesCache ? musicFilesCache.length : 0,
            imageCount: imageFilesCache ? imageFilesCache.length : 0,
            videoCount: videoFilesCache ? videoFilesCache.length : 0
        });
    } catch (err) {
        console.error('Failed to set music directory:', err);
        res.status(500).json({ error: 'Failed to set music directory', message: err.message });
    }
});

// API endpoint: report the folder the music symlink currently resolves to
app.get('/api/current-music-directory', async (req, res) => {
    const target = await getCurrentMusicTarget();
    res.json({
        musicDirectory: target,
        fileCount: musicFilesCache ? musicFilesCache.length : 0,
        imageCount: imageFilesCache ? imageFilesCache.length : 0,
        videoCount: videoFilesCache ? videoFilesCache.length : 0
    });
});

// API endpoint for single local song metadata (for incremental loading)
app.get('/api/song-metadata', async (req, res) => {
    try {
        const relativePath = req.query.path;
        if (!relativePath) {
            return res.status(400).json({ error: 'Missing path parameter' });
        }

        // Check cache first
        const cacheKey = `local-song-meta:${relativePath}`;
        const cachedData = metadataCache.get(cacheKey);
        if (isCacheValid(cachedData)) {
            return res.json(cachedData.data);
        }

        const filePath = join(musicStaticPath, relativePath);
        const fileExt = extname(filePath).toLowerCase();
        let mimeType = 'audio/mpeg';
        if (fileExt === '.flac') mimeType = 'audio/flac';
        if (fileExt === '.m4b') mimeType = 'audio/mp4';

        const metadata = await parseFile(filePath, { mimeType, duration: true, skipCovers: false });

        // Get artwork as base64
        let artwork = null;
        if (metadata.common.picture && metadata.common.picture.length > 0) {
            const picture = metadata.common.picture[0];
            const picData = Buffer.isBuffer(picture.data) ? picture.data : Buffer.from(picture.data);
            artwork = `data:${normalizePictureMimeType(picture.format)};base64,${picData.toString('base64')}`;
        }

        const result = {
            title: metadata.common.title || '',
            artist: metadata.common.artist || 'Unknown Artist',
            album: metadata.common.album || 'Unknown Album',
            duration: formatDuration(metadata.format.duration),
            artwork
        };

        // Cache the result
        metadataCache.set(cacheKey, {
            data: result,
            timestamp: Date.now()
        });

        res.json(result);
    } catch (err) {
        console.error('Error fetching song metadata:', err.message);
        res.json({ title: '', artist: 'Unknown Artist', album: 'Unknown Album', duration: '', artwork: null });
    }
});

// API endpoint for single B2 song metadata (for incremental loading)
app.get('/api/b2-song-metadata/:folder', async (req, res) => {
    try {
        const folderName = req.params.folder;
        const relativePath = req.query.path;

        if (!relativePath) {
            return res.status(400).json({ error: 'Missing path parameter' });
        }

        const b2FilePath = `${folderName}/${relativePath}`;

        // Check in-memory cache first (use same key format as /b2metadata endpoint for sharing)
        const cacheKey = b2FilePath;
        const cachedData = metadataCache.get(cacheKey);
        if (isCacheValid(cachedData)) {
            return res.json(cachedData.data);
        }

        // Check persistent disk cache
        const diskCached = await loadB2MetadataFromDisk(b2FilePath);
        if (diskCached) {
            // Also populate in-memory cache
            metadataCache.set(cacheKey, diskCached);
            return res.json(diskCached.data);
        }

        await b2.authorize();

        // Only download first 10MB for metadata extraction (metadata is at start of file)
        const METADATA_CHUNK_SIZE = 10 * 1024 * 1024;
        const downloadResponse = await b2.downloadFileByName({
            bucketName: bucketName,
            fileName: b2FilePath,
            responseType: 'arraybuffer',
            axios: {
                headers: {
                    'Range': `bytes=0-${METADATA_CHUNK_SIZE - 1}`
                }
            }
        });

        let buffer;
        const rawData = downloadResponse.data;
        if (rawData instanceof ArrayBuffer) {
            buffer = Buffer.from(rawData);
        } else if (rawData && rawData.type === 'Buffer' && Array.isArray(rawData.data)) {
            buffer = Buffer.from(rawData.data);
        } else {
            buffer = Buffer.from(rawData);
        }

        const fileExt = extname(relativePath).toLowerCase();

        let mimeType = 'audio/mpeg';
        if (fileExt === '.flac') mimeType = 'audio/flac';
        if (fileExt === '.m4b') mimeType = 'audio/mp4';

        const metadata = await parseBuffer(buffer, { mimeType }, { duration: true, skipCovers: false });
        const totalSize = getTotalSizeFromContentRange(downloadResponse.headers);
        const duration = mimeType === 'audio/mpeg'
            ? getMpegDuration(buffer, metadata.format, totalSize)
            : metadata.format.duration;

        let artwork = null;
        if (metadata.common.picture && metadata.common.picture.length > 0) {
            const picture = metadata.common.picture[0];
            const picData = Buffer.isBuffer(picture.data) ? picture.data : Buffer.from(picture.data);
            artwork = `data:${normalizePictureMimeType(picture.format)};base64,${picData.toString('base64')}`;
        }

        const result = {
            title: metadata.common.title || '',
            artist: metadata.common.artist || 'Unknown Artist',
            album: metadata.common.album || 'Unknown Album',
            duration: formatDuration(duration),
            artwork
        };

        // Cache the result in memory
        metadataCache.set(cacheKey, {
            data: result,
            timestamp: Date.now()
        });

        // Also save to persistent disk cache
        saveB2MetadataToDisk(b2FilePath, result);

        res.json(result);
    } catch (err) {
        console.error('Error fetching B2 song metadata:', err.message);
        res.json({ title: '', artist: 'Unknown Artist', album: 'Unknown Album', duration: '', artwork: null });
    }
});

// Rescan B2 bucket folder (clear cache to force fresh fetch)
app.get('/rescan-b2/:folder', async (req, res) => {
    try {
        const folderName = req.params.folder;

        // Validate folder name
        if (folderName !== 'analog' && folderName !== 'live' && folderName !== 'digital') {
            return res.status(400).json({
                success: false,
                error: 'Invalid folder',
                message: 'Folder must be "analog", "live", or "digital"'
            });
        }

        console.log(`Manual B2 rescan triggered for folder: ${folderName}`);

        // Clear the cache for this folder
        const folderCacheKey = folderName;
        folderListingCache.delete(folderCacheKey);
        console.log(`✓ Cleared cache for folder: ${folderName}`);

        res.json({
            success: true,
            folder: folderName,
            message: `B2 cache cleared for ${folderName}. Fresh data will be fetched on next page load.`
        });
    } catch (err) {
        console.error('B2 rescan failed:', err);
        res.status(500).json({
            success: false,
            error: 'B2 rescan failed',
            message: err.message
        });
    }
});

// API endpoint to get all files for search
app.get('/api/all-files', async (req, res) => {
    try {
        if (!musicFilesCache) {
            res.status(503).json({
                success: false,
                error: 'Music library not yet scanned'
            });
            return;
        }

        // Return all files with necessary metadata for search
        const files = musicFilesCache.map(fileInfo => ({
            fileName: fileInfo.fileName,
            relativePath: fileInfo.relativePath,
            folderPath: fileInfo.folderPath
        }));

        res.json({
            success: true,
            files: files,
            total: files.length
        });
    } catch (err) {
        console.error('Failed to get all files:', err);
        res.status(500).json({
            success: false,
            error: 'Failed to retrieve files'
        });
    }
});

// API endpoint to get all files from a B2 folder for search functionality
app.get('/api/all-b2-files/:folder', async (req, res) => {
    try {
        const folderName = req.params.folder;

        // Validate folder name (only allow 'analog', 'live', or 'digital')
        if (folderName !== 'analog' && folderName !== 'live' && folderName !== 'digital') {
            res.status(400).json({
                success: false,
                error: 'Invalid folder name. Must be "analog", "live", or "digital".'
            });
            return;
        }

        // Check if B2 credentials are configured
        if (!process.env.B2_APPLICATION_KEY_ID || !process.env.B2_APPLICATION_KEY || !process.env.B2_BUCKET_NAME ||
            process.env.B2_APPLICATION_KEY_ID === '' || process.env.B2_APPLICATION_KEY === '' || process.env.B2_BUCKET_NAME === '') {
            res.status(503).json({
                success: false,
                error: 'B2 credentials not configured'
            });
            return;
        }

        await b2.authorize();

        // Check cache first for folder listings (reuse same cache as handleB2FolderEndpoint)
        const folderCacheKey = folderName;
        const cachedFolderData = folderListingCache.get(folderCacheKey);
        let b2Files;

        if (isCacheValid(cachedFolderData)) {
            console.log(`✓ Cache hit for API folder listing: ${folderName}`);
            // Remove fullB2Path for API response (not needed)
            b2Files = cachedFolderData.data.map(file => ({
                fileName: file.fileName,
                relativePath: file.relativePath,
                folderPath: file.folderPath
            }));
        } else {
            console.log(`✗ Cache miss for API folder listing: ${folderName}`);

            const bucketId = await getCachedBucketId();

            const response = await b2.listFileNames({
                bucketId: bucketId,
                startFileName: `${folderName}/`,
                prefix: `${folderName}/`,
                maxFileCount: 10000
            });

            // Parse B2 files and extract directory structure (audio, images, videos)
            const b2FilesWithFullPath = [];
            for (const file of response.data.files) {
                const mediaType = getMediaType(file.fileName);
                if (mediaType && file.fileName !== `${folderName}/`) {
                    // Remove the folderName prefix to get the relative path
                    const relativePath = file.fileName.substring(folderName.length + 1);
                    const fileName = relativePath.split('/').pop();
                    const folderPath = relativePath.includes('/')
                        ? relativePath.substring(0, relativePath.lastIndexOf('/'))
                        : '';

                    b2FilesWithFullPath.push({
                        fileName: fileName,
                        relativePath: relativePath,
                        folderPath: folderPath,
                        fullB2Path: file.fileName,
                        mediaType: mediaType
                    });
                }
            }

            // Cache the folder listing (with fullB2Path for handleB2FolderEndpoint compatibility)
            folderListingCache.set(folderCacheKey, {
                data: b2FilesWithFullPath,
                timestamp: Date.now()
            });
            console.log(`✓ Cached API folder listing for: ${folderName} (${b2FilesWithFullPath.length} files)`);

            // Remove fullB2Path for API response
            b2Files = b2FilesWithFullPath.map(file => ({
                fileName: file.fileName,
                relativePath: file.relativePath,
                folderPath: file.folderPath
            }));
        }

        res.json({
            success: true,
            files: b2Files,
            total: b2Files.length,
            folder: folderName
        });
    } catch (err) {
        console.error('Failed to get B2 files:', err);
        res.status(500).json({
            success: false,
            error: 'Failed to retrieve B2 files'
        });
    }
});

// Helper function to determine media type from file extension
function getMediaType(fileName) {
    const lowerFileName = fileName.toLowerCase();
    const audioExtensions = ['.mp3', '.flac', '.m4b'];
    const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.avif', '.bmp', '.heic'];
    const videoExtensions = ['.mp4', '.webm', '.ogv', '.mov', '.avi', '.mkv'];

    for (const ext of audioExtensions) {
        if (lowerFileName.endsWith(ext)) return 'audio';
    }
    for (const ext of imageExtensions) {
        if (lowerFileName.endsWith(ext)) return 'image';
    }
    for (const ext of videoExtensions) {
        if (lowerFileName.endsWith(ext)) return 'video';
    }
    return null;
}

// Helper function to build directory structure
function buildDirectoryStructure(musicFiles) {
    const structure = new Map();

    // Initialize root directory
    if (!structure.has('__root__')) {
        structure.set('__root__', { files: [], subdirs: new Set() });
    }

    musicFiles.forEach(fileInfo => {
        const parts = fileInfo.folderPath ? fileInfo.folderPath.split('/') : [];

        if (parts.length === 0) {
            // Files in root directory
            structure.get('__root__').files.push(fileInfo);
        } else {
            // Files in subdirectories
            const topLevel = parts[0];

            // Add top-level directory to root's subdirs
            structure.get('__root__').subdirs.add(topLevel);

            // Track top-level directory
            if (!structure.has(topLevel)) {
                structure.set(topLevel, { files: [], subdirs: new Set(), hasChildren: parts.length > 1 });
            }

            // Track that this top-level has subdirectories if needed
            if (parts.length > 1) {
                structure.get(topLevel).hasChildren = true;
            }

            // For all subdirectory paths (including top-level)
            for (let i = 1; i <= parts.length; i++) {
                const currentPath = parts.slice(0, i).join('/');
                if (!structure.has(currentPath)) {
                    structure.set(currentPath, { files: [], subdirs: new Set() });
                }

                // Add files that are directly in this path
                if (i === parts.length) {
                    structure.get(currentPath).files.push(fileInfo);
                }

                // Track subdirectories
                if (i < parts.length) {
                    const nextPath = parts.slice(0, i + 1).join('/');
                    structure.get(currentPath).subdirs.add(parts[i]);
                }
            }
        }
    });

    return structure;
}

// Helper function to get N most recent songs from a file list
function getMostRecentSongs(files, limit = 5) {
    const startTime = Date.now();
    // Filter only audio files, get the N most recent, then sort those by filename
    const audioFiles = files.filter(f => !f.mediaType || f.mediaType === 'audio');
    const result = audioFiles
        .sort((a, b) => b.modified.getTime() - a.modified.getTime())
        .slice(0, limit)
        .sort((a, b) => a.fileName.localeCompare(b.fileName));
    console.log(`getMostRecentSongs took ${Date.now() - startTime}ms for ${files.length} files`);
    return result;
}

// Helper function to build breadcrumb path for a file
function buildFileBreadcrumb(relativePath) {
    const parts = relativePath.split('/');
    const fileName = parts[parts.length - 1];
    const folders = parts.slice(0, -1);

    if (folders.length === 0) {
        return fileName;
    }

    return folders.join(' / ') + ' / ' + fileName;
}

// Helper function to format duration in mm:ss
function formatDuration(seconds) {
    if (!seconds || isNaN(seconds)) return '';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
}

// Helper function to get metadata for recent local songs
async function getRecentSongsWithMetadata(songs, musicPath) {
    const startTime = Date.now();
    const songsWithMetadata = await Promise.all(songs.map(async (song) => {
        try {
            const filePath = join(musicPath, song.relativePath);
            const fileExt = extname(filePath).toLowerCase();
            let mimeType = 'audio/mpeg';
            if (fileExt === '.flac') mimeType = 'audio/flac';
            if (fileExt === '.m4b') mimeType = 'audio/mp4';

            const metadata = await parseFile(filePath, { mimeType, duration: true, skipCovers: false });

            // Get artwork as base64
            let artwork = null;
            if (metadata.common.picture && metadata.common.picture.length > 0) {
                const picture = metadata.common.picture[0];
                const picData = Buffer.isBuffer(picture.data) ? picture.data : Buffer.from(picture.data);
                artwork = `data:${normalizePictureMimeType(picture.format)};base64,${picData.toString('base64')}`;
            }

            return {
                ...song,
                title: metadata.common.title || song.fileName,
                artist: metadata.common.artist || '',
                album: metadata.common.album || '',
                duration: formatDuration(metadata.format.duration),
                artwork
            };
        } catch (err) {
            console.error(`Error getting metadata for ${song.fileName}:`, err.message);
            return {
                ...song,
                title: song.fileName,
                artist: '',
                album: '',
                duration: '',
                artwork: null
            };
        }
    }));
    console.log(`getRecentSongsWithMetadata took ${Date.now() - startTime}ms for ${songs.length} songs`);
    return songsWithMetadata;
}

// Helper function to get metadata for recent B2 songs
async function getRecentB2SongsWithMetadata(songs, folderName) {
    const startTime = Date.now();
    const songsWithMetadata = await Promise.all(songs.map(async (song) => {
        try {
            await b2.authorize();
            const b2FilePath = `${folderName}/${song.relativePath}`;
            const downloadResponse = await b2.downloadFileByName({
                bucketName: bucketName,
                fileName: b2FilePath,
                responseType: 'arraybuffer'
            });

            // Convert response to buffer
            let buffer;
            const rawData = downloadResponse.data;
            if (rawData instanceof ArrayBuffer) {
                buffer = Buffer.from(rawData);
            } else if (rawData && rawData.type === 'Buffer' && Array.isArray(rawData.data)) {
                buffer = Buffer.from(rawData.data);
            } else {
                buffer = Buffer.from(rawData);
            }

            const fileExt = extname(song.relativePath).toLowerCase();

            let mimeType = 'audio/mpeg';
            if (fileExt === '.flac') mimeType = 'audio/flac';
            if (fileExt === '.m4b') mimeType = 'audio/mp4';

            const metadata = await parseBuffer(buffer, { mimeType, duration: true, skipCovers: false });

            let artwork = null;
            if (metadata.common.picture && metadata.common.picture.length > 0) {
                const picture = metadata.common.picture[0];
                const picData = Buffer.isBuffer(picture.data) ? picture.data : Buffer.from(picture.data);
                artwork = `data:${normalizePictureMimeType(picture.format)};base64,${picData.toString('base64')}`;
            }

            return {
                ...song,
                title: metadata.common.title || song.fileName,
                artist: metadata.common.artist || '',
                album: metadata.common.album || '',
                duration: formatDuration(metadata.format.duration),
                artwork
            };
        } catch (err) {
            console.error(`Error getting B2 metadata for ${song.fileName}:`, err.message);
            return {
                ...song,
                title: song.fileName,
                artist: '',
                album: '',
                duration: '',
                artwork: null
            };
        }
    }));
    console.log(`getRecentB2SongsWithMetadata took ${Date.now() - startTime}ms for ${songs.length} songs`);
    return songsWithMetadata;
}

// Original local music endpoint with directory navigation
app.get('/', async (req,res) =>{
    try {
        // If cache isn't ready yet, show loading page
        if (!musicFilesCache) {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(`<html>
<head>
    <title>analogarchivejs</title>
    <link rel="stylesheet" href="styles.css">
    <meta http-equiv="refresh" content="2">
</head>
<body>
<div style="position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%);
            background: rgba(0, 0, 0, 0.9); color: lime; padding: 30px 50px;
            border: 2px solid lime; border-radius: 10px; font-size: 24px; text-align: center;">
    Scanning music library...<br>
    <span style="font-size: 14px; opacity: 0.7;">Page will refresh automatically</span>
</div>
</body>
</html>`);
            return;
        }

        console.log(`Using cached file list (${musicFilesCache.length} audio files)`);
        const musicFiles = musicFilesCache;
        const imageFiles = imageFilesCache || [];
        const videoFiles = videoFilesCache || [];

        // If no media files of any kind found, show helpful message
        if (musicFiles.length === 0 && imageFiles.length === 0 && videoFiles.length === 0) {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(`<html>
<head>
    <title>analogarchivejs</title>
    <link rel="stylesheet" href="styles.css">
</head>
<body>
<div style="position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%);
            background: rgba(0, 0, 0, 0.9); color: lime; padding: 30px 50px;
            border: 2px solid lime; border-radius: 10px; font-size: 24px; text-align: center;">
    No music folder found<br>
    <span style="font-size: 14px; opacity: 0.7;">Create a "${directoryPathMusic}" directory or symlink</span>
</div>
</body>
</html>`);
            return;
        }

        // Get current directory from query parameter
        const currentPath = req.query.dir || '';

        // Combine all media files for directory structure
        const allMediaFiles = [...musicFiles, ...imageFiles, ...videoFiles];

        // Build directory structure
        const dirStructure = buildDirectoryStructure(allMediaFiles);

        // Get content for current directory
        let currentContent;
        if (currentPath === '') {
            // Root level - show top-level directories and root files
            currentContent = { files: [], subdirs: [] };

            // Add root files if any
            if (dirStructure.has('__root__')) {
                currentContent.files = dirStructure.get('__root__').files;
            }

            // Add top-level directories
            dirStructure.forEach((value, key) => {
                if (key !== '__root__' && !key.includes('/')) {
                    currentContent.subdirs.push(key);
                }
            });
        } else {
            // Show contents of specific directory
            if (dirStructure.has(currentPath)) {
                const dirInfo = dirStructure.get(currentPath);
                currentContent = {
                    files: dirInfo.files,
                    subdirs: Array.from(dirInfo.subdirs || [])
                };
            } else {
                currentContent = { files: [], subdirs: [] };
            }
        }

        // Sort files and folders
        currentContent.subdirs.sort();
        currentContent.files.sort((a, b) => a.fileName.localeCompare(b.fileName));

        // Send header immediately
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });

        // Build breadcrumb path
        const pathParts = currentPath ? currentPath.split('/') : [];
        let breadcrumbHtml = pathParts.length > 0
            ? '<a href="/" class="breadcrumb-link">Local Music</a>'
            : '<span class="breadcrumb-current">Local Music</span>';
        let buildPath = '';
        pathParts.forEach((part, index) => {
            buildPath += (buildPath ? '/' : '') + part;
            const isLast = index === pathParts.length - 1;
            if (isLast) {
                breadcrumbHtml += ` / <span class="breadcrumb-current">${part}</span>`;
            } else {
                breadcrumbHtml += ` / <a href="/?dir=${encodeURIComponent(buildPath)}" class="breadcrumb-link">${part}</a>`;
            }
        });

        // Send HTML head right away
        res.write(`<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>analogarchivejs - ${currentPath || 'Local Music'}</title>
    <link rel="stylesheet" href="styles.css">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body>
<nav class="top-nav">
    <div class="top-nav-left">
        <div class="source-selector" id="sourceSelector">
            <button class="source-selector-button" id="sourceSelectorButton">
                <span class="source-selector-icon">&#x1F4BF;</span>
                <span class="source-selector-text">Local Music</span>
                <span class="source-selector-arrow">&#x25BC;</span>
            </button>
            <div class="source-selector-dropdown">
                <a href="/" class="source-selector-option active">
                    <span class="source-option-icon">&#x1F4BF;</span>
                    <span class="source-option-text">
                        <span class="source-option-name">Local Music</span>
                        <span class="source-option-location">On Device</span>
                    </span>
                    <span class="source-option-status local">&#x25CF;</span>
                </a>
                <a href="/analog" class="source-selector-option">
                    <span class="source-option-icon">&#x2601;</span>
                    <span class="source-option-text">
                        <span class="source-option-name">Analog</span>
                        <span class="source-option-location">Cloud Storage</span>
                    </span>
                    <span class="source-option-status online">&#x25CF;</span>
                </a>
                <a href="/live" class="source-selector-option">
                    <span class="source-option-icon">&#x2601;</span>
                    <span class="source-option-text">
                        <span class="source-option-name">Live</span>
                        <span class="source-option-location">Cloud Storage</span>
                    </span>
                    <span class="source-option-status online">&#x25CF;</span>
                </a>
                <a href="/digital" class="source-selector-option">
                    <span class="source-option-icon">&#x2601;</span>
                    <span class="source-option-text">
                        <span class="source-option-name">Digital</span>
                        <span class="source-option-location">Cloud Storage</span>
                    </span>
                    <span class="source-option-status online">&#x25CF;</span>
                </a>
            </div>
        </div>
    </div>
    <div class="breadcrumb">${breadcrumbHtml}</div>
    <div class="top-nav-right">
        ${showSettings ? '<a href="/settings" class="nav-external-link" title="Settings">&#x2699;&#xFE0F; Settings</a>' : ''}
    </div>
</nav>
<div id="endpointLoadingOverlay" class="endpoint-loading-overlay">
    <div class="endpoint-loading-content">
        <div class="endpoint-loading-spinner">&#9679;</div>
        <div class="endpoint-loading-text">Downloading track information...</div>
    </div>
</div>
<div class="container">
`);

        // Add recent songs section if we're at the root (renders immediately, metadata loads async)
        let chunk = '';
        if (currentPath === '') {
            const recentSongs = getMostRecentSongs(musicFiles, 7);
            if (recentSongs.length > 0) {
                chunk += '<div class="recent-songs-section" data-source="local">';
                chunk += '<h2 class="recent-songs-header">Recently Added <button onclick="loadRecentSongsMetadata()" style="margin-left: 10px; padding: 2px 8px; font-size: 11px; cursor: pointer; background: #333; color: #0f0; border: 1px solid #0f0; border-radius: 4px;" title="Refresh ID3 metadata">&#x21bb; ID3</button></h2>';
                chunk += '<div class="active-listeners" id="activeListeners"></div>';
                chunk += '<div class="recent-songs-list">';

                for (const song of recentSongs) {
                    const encodedPath = song.relativePath.split('/').map(part => encodeURIComponent(part)).join('/');
                    const directUrl = `/music/${encodedPath}`;
                    const formatDate = (date) => date.toLocaleDateString();

                    chunk += `
                    <div class="recent-song-item" data-path="${song.relativePath}" data-loading="true">
                        <a class="recent-song-link link"
                           data-filename="${song.fileName}"
                           data-folder="${song.folderPath}"
                           data-relative-path="${song.relativePath}"
                           data-audio-type="local">
                            <div class="recent-song-artwork-placeholder">&#127925;</div>
                            <div class="recent-song-info">
                                <div class="recent-song-title">${song.fileName}</div>
                                <div class="recent-song-artist"></div>
                                <div class="recent-song-album"></div>
                                <div class="recent-song-meta">
                                    <span>${formatDate(song.modified)}</span>
                                </div>
                            </div>
                            <span class="recent-song-duration"></span>
                        </a>
                        <a class="direct-link" href="${directUrl}" title="Copy link to file">&#128203;</a>
                    </div>`;
                }

                chunk += '</div></div>';
            }
        }

        // Stream subdirectories first
        if (currentContent.subdirs.length > 0) {
            chunk += '<div class="media-section directory-section"><h2 class="section-header">Directories</h2>';
        }
        for (const subdir of currentContent.subdirs) {
            const subdirPath = currentPath ? `${currentPath}/${subdir}` : subdir;
            chunk += `
            <div class="song-row folder-row">
                <a href="/?dir=${encodeURIComponent(subdirPath)}" class="folder-link">
                ${subdir}
                </a>
            </div>`;
        }
        if (currentContent.subdirs.length > 0) {
            chunk += '</div>';
        }

        // Separate files by media type
        const audioFiles = currentContent.files.filter(f => !f.mediaType || f.mediaType === 'audio');
        const imageFilesInDir = currentContent.files.filter(f => f.mediaType === 'images');
        const videoFilesInDir = currentContent.files.filter(f => f.mediaType === 'videos');

        // Format file size helper
        const formatSize = (bytes) => {
            const mb = bytes / (1024 * 1024);
            return mb >= 1 ? `${mb.toFixed(2)} MB` : `${(bytes / 1024).toFixed(2)} KB`;
        };

        // Format date helper
        const formatDate = (date) => {
            return date.toLocaleDateString();
        };

        // Render audio files
        if (audioFiles.length > 0) {
            chunk += '<div class="media-section audio-section"><h2 class="section-header">Songs <button id="refreshSongMeta" onclick="loadLocalSongMetadata()" style="margin-left: 10px; padding: 2px 8px; font-size: 11px; cursor: pointer; background: #333; color: #0f0; border: 1px solid #0f0; border-radius: 4px;" title="Refresh ID3 metadata">&#x21bb; ID3</button></h2>';
            for (let i = 0; i < audioFiles.length; i++) {
                const fileInfo = audioFiles[i];
                const encodedPath = fileInfo.relativePath.split('/').map(part => encodeURIComponent(part)).join('/');
                const directUrl = `/music/${encodedPath}`;
                const metadataUrl = `/localmetadata/${encodedPath}`;

                chunk += `
                <div class="song-row local-song-row" data-path="${fileInfo.relativePath}">
                    <a class="link"
                       data-filename="${fileInfo.fileName}"
                       data-folder="${fileInfo.folderPath}"
                       data-relative-path="${fileInfo.relativePath}"
                       data-metadata-url="${metadataUrl}"
                       data-audio-type="local">
                    <span class="local-song-title">${fileInfo.fileName}</span>
                    <span class="local-song-artist" style="font-size: 12px; opacity: 0.7; margin-left: 8px;"></span>
                    <span class="local-song-duration" style="font-size: 11px; opacity: 0.6; margin-left: 8px;"></span>
                    </a>
                    <a class="direct-link" href="${directUrl}" title="Copy link to file">&#128203;</a>
                </div>`;

                if (i % 50 === 0 && chunk.length > 0) {
                    res.write(chunk);
                    chunk = '';
                }
            }
            chunk += '</div>';
        }

        // Render image gallery
        if (imageFilesInDir.length > 0) {
            chunk += '<div class="media-section image-section"><h2 class="section-header">Images</h2><div class="image-gallery">';
            for (let i = 0; i < imageFilesInDir.length; i++) {
                const fileInfo = imageFilesInDir[i];
                const encodedPath = fileInfo.relativePath.split('/').map(part => encodeURIComponent(part)).join('/');
                const imageUrl = `/music/${encodedPath}`;
                const thumbUrl = `/thumb/local/${encodedPath}`;

                chunk += `
                <div class="image-item" data-media-type="image" data-original-url="${imageUrl}">
                    <a href="${imageUrl}" target="_blank" class="image-link">
                        <img src="${thumbUrl}" alt="${fileInfo.fileName}" loading="lazy" onerror="handleMediaError(this)">
                        <div class="image-filename">${fileInfo.fileName}</div>
                    </a>
                </div>`;

                if (i % 20 === 0 && chunk.length > 0) {
                    res.write(chunk);
                    chunk = '';
                }
            }
            chunk += '</div></div>';
        }

        // Render video players
        if (videoFilesInDir.length > 0) {
            chunk += '<div class="media-section video-section"><h2 class="section-header">Videos</h2><div class="video-gallery">';
            for (let i = 0; i < videoFilesInDir.length; i++) {
                const fileInfo = videoFilesInDir[i];
                const encodedPath = fileInfo.relativePath.split('/').map(part => encodeURIComponent(part)).join('/');
                const videoUrl = `/music/${encodedPath}`;
                const videoPoster = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150"><rect fill="#333" width="200" height="150"/><g transform="translate(100, 75)"><rect x="-40" y="-20" width="60" height="40" fill="#666" rx="4"/><circle cx="-10" cy="0" r="12" fill="#888"/><circle cx="-10" cy="0" r="8" fill="#555"/><polygon points="20,-10 35,0 20,10" fill="#888"/></g><text x="100" y="130" text-anchor="middle" font-size="12" fill="#888">Click to play</text></svg>');

                // Determine proper video MIME type
                const videoExt = fileInfo.fileName.split('.').pop().toLowerCase();
                let videoMimeType = 'video/mp4'; // default
                if (videoExt === 'mov') videoMimeType = 'video/quicktime';
                else if (videoExt === 'webm') videoMimeType = 'video/webm';
                else if (videoExt === 'ogv') videoMimeType = 'video/ogg';
                else if (videoExt === 'avi') videoMimeType = 'video/x-msvideo';
                else if (videoExt === 'mkv') videoMimeType = 'video/x-matroska';

                chunk += `
                <div class="video-item" data-media-type="video" data-original-url="${videoUrl}">
                    <video controls preload="none" poster="${videoPoster}" crossorigin="anonymous" onerror="handleMediaError(this)" data-lazy-video>
                        <source data-src="${videoUrl}" type="${videoMimeType}">
                        Your browser does not support the video tag.
                    </video>
                    <div class="video-filename">${fileInfo.fileName}</div>
                </div>`;

                if (i % 10 === 0 && chunk.length > 0) {
                    res.write(chunk);
                    chunk = '';
                }
            }
            chunk += '</div></div>';
        }

        // Write any remaining chunk
        if (chunk.length > 0) {
            res.write(chunk);
        }

        // Send footer
        res.write(`</div>
<script src="/discogs-service.js"></script>
<script src="/audio-handler.js"></script>
<script>
    // Source selector dropdown
    (function() {
        const selector = document.getElementById('sourceSelector');
        const button = document.getElementById('sourceSelectorButton');

        if (selector && button) {
            button.addEventListener('click', function(e) {
                e.stopPropagation();
                selector.classList.toggle('open');
            });

            // Close dropdown when clicking outside
            document.addEventListener('click', function(e) {
                if (!selector.contains(e.target)) {
                    selector.classList.remove('open');
                }
            });
        }

        // Show loading overlay when switching endpoints
        const endpointOptions = document.querySelectorAll('.source-selector-option');
        endpointOptions.forEach(option => {
            option.addEventListener('click', function(e) {
                // Don't show overlay if clicking the current endpoint
                if (option.classList.contains('active')) {
                    return;
                }

                // Show loading overlay
                const overlay = document.getElementById('endpointLoadingOverlay');
                if (overlay) {
                    overlay.classList.add('active');
                }

                // Store state to persist across navigation
                sessionStorage.setItem('endpointSwitching', 'true');
            });
        });

        // Check cloud connectivity status
        async function updateCloudStatus() {
            try {
                const response = await fetch('/api/cloud-status');
                const data = await response.json();

                // Update all cloud endpoint status indicators
                const cloudStatuses = document.querySelectorAll('.source-option-status.online, .source-option-status.offline');
                cloudStatuses.forEach(status => {
                    if (!status.classList.contains('local')) {
                        if (data.online) {
                            status.className = 'source-option-status online';
                        } else {
                            status.className = 'source-option-status offline';
                        }
                    }
                });
            } catch (error) {
                // If fetch fails, mark as offline
                const cloudStatuses = document.querySelectorAll('.source-option-status.online, .source-option-status.offline');
                cloudStatuses.forEach(status => {
                    if (!status.classList.contains('local')) {
                        status.className = 'source-option-status offline';
                    }
                });
            }
        }

        // Check status on load
        updateCloudStatus();

        // Check status every 30 seconds
        setInterval(updateCloudStatus, 30000);
    })();

    // Check if we should show loading overlay on page load
    (function() {
        const overlay = document.getElementById('endpointLoadingOverlay');
        if (sessionStorage.getItem('endpointSwitching') === 'true' && overlay) {
            overlay.classList.add('active');
        }
    })();

    // Helper to clean unprintable characters from ID3 metadata
    function cleanMetadataText(text) {
        if (!text) return '';
        var result = '';
        for (var i = 0; i < text.length; i++) {
            var code = text.charCodeAt(i);
            // Keep printable characters (32-126) and extended chars (160+)
            if ((code >= 32 && code < 127) || code > 159) {
                result += text[i];
            }
        }
        return result.trim();
    }

    // Format seconds as m:ss (or h:mm:ss for long files)
    function formatSongDuration(seconds) {
        if (typeof seconds === 'string' && seconds.indexOf(':') !== -1) return seconds;
        seconds = Number(seconds);
        if (!seconds || !isFinite(seconds)) return '';
        var h = Math.floor(seconds / 3600);
        var m = Math.floor((seconds % 3600) / 60);
        var sec = Math.floor(seconds % 60);
        var ss = sec < 10 ? '0' + sec : '' + sec;
        if (h > 0) return h + ':' + (m < 10 ? '0' + m : m) + ':' + ss;
        return m + ':' + ss;
    }

    // Fetch with a timeout so a hung request can't stall the sequential metadata loop forever
    async function fetchWithTimeout(url, ms = 8000) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ms);
        try {
            return await fetch(url, { signal: controller.signal });
        } finally {
            clearTimeout(timer);
        }
    }

    // Safari probes <video preload="metadata"> eagerly for .mov/QuickTime sources,
    // firing large Range requests for every video on the page at once and stalling
    // the rest of the page. The B2 proxy also streams each video in full (no Range
    // passthrough), so even "metadata" preload pulls the whole multi-hundred-MB file -
    // a folder with several videos visible at once (all within IntersectionObserver
    // range on load) was queuing many full-file downloads concurrently and saturating
    // B2's API, which then started 503'ing. Cap it to a couple of videos loading at once.
    function initLazyVideos() {
        const videos = document.querySelectorAll('video[data-lazy-video]');
        if (videos.length === 0) return;

        const MAX_CONCURRENT_LOADS = 2;
        let activeLoads = 0;
        const pending = [];

        function runNext() {
            if (activeLoads >= MAX_CONCURRENT_LOADS || pending.length === 0) return;
            const video = pending.shift();
            activeLoads++;

            const finish = () => {
                video.removeEventListener('loadedmetadata', finish);
                video.removeEventListener('error', finish);
                activeLoads--;
                runNext();
            };
            video.addEventListener('loadedmetadata', finish, { once: true });
            video.addEventListener('error', finish, { once: true });

            const source = video.querySelector('source[data-src]');
            if (source) {
                source.src = source.dataset.src;
                video.preload = 'metadata';
                video.load();
            } else {
                finish();
            }
        }

        function enqueue(video) {
            if (video.dataset.lazyLoaded) return;
            video.dataset.lazyLoaded = 'true';
            pending.push(video);
            runNext();
        }

        if ('IntersectionObserver' in window) {
            const observer = new IntersectionObserver((entries) => {
                entries.forEach(entry => {
                    if (entry.isIntersecting) {
                        enqueue(entry.target);
                        observer.unobserve(entry.target);
                    }
                });
            }, { rootMargin: '0px' });

            videos.forEach(video => observer.observe(video));
        } else {
            // No IntersectionObserver support: hydrate on demand when played
            videos.forEach(video => {
                video.addEventListener('play', () => enqueue(video), { once: true });
            });
        }
    }

    function initLocalPage() {
        audioHandler.initializePage();

        // Hide loading overlay after page is fully loaded
        const overlay = document.getElementById('endpointLoadingOverlay');
        if (overlay) {
            // Wait a bit for files to load, then hide overlay
            setTimeout(() => {
                overlay.classList.remove('active');
                sessionStorage.removeItem('endpointSwitching');
            }, 500);
        }

        // Load metadata for local subdirectory songs one at a time
        loadLocalSongMetadata();

        // Incrementally load metadata for recent songs
        loadRecentSongsMetadata();

        // Show who's listening right now, refreshed periodically
        loadActiveListeners();
        setInterval(loadActiveListeners, 15000);

        // Defer video metadata probing until videos are near the viewport
        initLazyVideos();
    }

    // Initialize immediately - script is at end of HTML after all song rows
    initLocalPage();

    // Load metadata for local songs in subdirectories
    async function loadLocalSongMetadata() {
        const songRows = document.querySelectorAll('.local-song-row');
        for (const row of songRows) {
            const link = row.querySelector('a.link[data-audio-type="local"]');
            if (!link) continue;

            const metadataUrl = link.dataset.metadataUrl;
            if (!metadataUrl) continue;

            try {
                const response = await fetchWithTimeout(metadataUrl);
                const metadata = await response.json();

                // Match the format used by audio-handler's updateLinkDisplay
                var artist = cleanMetadataText(metadata.artist) || 'Unknown Artist';
                var album = cleanMetadataText(metadata.album) || 'Unknown Album';
                var title = cleanMetadataText(metadata.title) || link.dataset.filename;

                // Store original content for restoration later
                if (!link.dataset.originalContent) {
                    link.dataset.originalContent = link.innerHTML;
                }

                // Update link content to match played song format: Artist Album Title
                link.innerHTML = artist + ' ' + album + ' ' + title;

                // Show duration on the link
                var duration = formatSongDuration(metadata.duration);
                if (duration) {
                    var durationEl = document.createElement('span');
                    durationEl.className = 'song-duration';
                    durationEl.textContent = duration;
                    link.appendChild(durationEl);
                }

                // Add artwork thumbnail if available
                if (metadata.artwork) {
                    var artwork = metadata.artwork.startsWith('data:') ? metadata.artwork : 'data:image/jpeg;base64,' + metadata.artwork;
                    var img = document.createElement('img');
                    img.className = 'song-artwork-thumb';
                    img.src = artwork;
                    img.alt = '';
                    img.style.cssText = 'width: 50px; height: 50px; object-fit: cover; margin-left: auto; border-radius: 4px;';
                    link.appendChild(img);
                    link.style.display = 'flex';
                    link.style.alignItems = 'center';
                }
            } catch (err) {
                // Silently fail if metadata can't be loaded
            }
        }
    }

    // Render the active listener count and what each listener is playing
    async function loadActiveListeners() {
        const container = document.getElementById('activeListeners');
        if (!container) return;

        try {
            const me = typeof audioHandler !== 'undefined' ? audioHandler.listenerId : '';
            const response = await fetch('/api/listeners?me=' + encodeURIComponent(me));
            const data = await response.json();
            const sourceLabels = { root: 'Local', analog: 'Analog', live: 'Live', digital: 'Digital' };

            container.innerHTML = '';
            const summary = document.createElement('div');
            summary.className = 'active-listeners-count';
            summary.textContent = data.count === 0
                ? 'No one listening right now'
                : data.count + (data.count === 1 ? ' listener' : ' listeners') + ' right now';
            container.appendChild(summary);

            for (const listener of data.listeners) {
                const row = document.createElement('div');
                row.className = 'active-listener';

                const source = document.createElement('span');
                source.className = 'active-listener-source';
                source.textContent = sourceLabels[listener.source] || listener.source;
                row.appendChild(source);

                const track = document.createElement('span');
                track.className = 'active-listener-track';
                track.textContent = [listener.artist, listener.title].filter(Boolean).join(' - ') || 'Unknown track';
                if (listener.album && listener.album !== 'Unknown Album') {
                    const album = document.createElement('span');
                    album.className = 'active-listener-album';
                    album.textContent = ' · ' + listener.album;
                    track.appendChild(album);
                }
                row.appendChild(track);

                if (listener.isYou) {
                    const you = document.createElement('span');
                    you.className = 'active-listener-you';
                    you.textContent = '(you)';
                    row.appendChild(you);
                }
                container.appendChild(row);

                // Path to the track, with the folder linked so others can go listen too
                if (listener.path) {
                    const pathRow = document.createElement('div');
                    pathRow.className = 'active-listener-path';
                    const slash = listener.path.lastIndexOf('/');
                    const folder = slash >= 0 ? listener.path.slice(0, slash) : '';
                    const fileName = listener.path.slice(slash + 1);
                    const sourceBase = listener.source === 'root' ? '/' : '/' + listener.source;

                    const folderLink = document.createElement('a');
                    folderLink.href = folder ? sourceBase + '?dir=' + encodeURIComponent(folder) : sourceBase;
                    folderLink.textContent = folder ? folder + '/' : (sourceLabels[listener.source] || listener.source) + '/';
                    folderLink.title = 'Open this folder';
                    pathRow.appendChild(folderLink);
                    pathRow.appendChild(document.createTextNode(fileName));
                    container.appendChild(pathRow);
                }
            }
        } catch (error) {
            console.error('Failed to load active listeners:', error);
        }
    }

    // Load metadata for recent songs sequentially
    async function loadRecentSongsMetadata() {
        const section = document.querySelector('.recent-songs-section');
        if (!section) return;

        const source = section.dataset.source;
        const folder = section.dataset.folder;
        const items = section.querySelectorAll('.recent-song-item[data-loading="true"]');

        // Helper to load single item
        async function loadItemMetadata(item) {
            const path = item.dataset.path;
            if (!path) return;

            try {
                let url;
                if (source === 'b2' && folder) {
                    url = '/api/b2-song-metadata/' + folder + '?path=' + encodeURIComponent(path);
                } else {
                    url = '/api/song-metadata?path=' + encodeURIComponent(path);
                }

                const response = await fetchWithTimeout(url);
                const data = await response.json();

                // Update the item with metadata
                const artworkPlaceholder = item.querySelector('.recent-song-artwork-placeholder');
                const titleEl = item.querySelector('.recent-song-title');
                const artistEl = item.querySelector('.recent-song-artist');
                const albumEl = item.querySelector('.recent-song-album');
                const durationEl = item.querySelector('.recent-song-duration');

                // Update artwork
                if (data.artwork && artworkPlaceholder) {
                    const img = document.createElement('img');
                    img.className = 'recent-song-artwork';
                    img.src = data.artwork.startsWith('data:') ? data.artwork : 'data:image/jpeg;base64,' + data.artwork;
                    img.alt = '';
                    artworkPlaceholder.replaceWith(img);
                } else if (artworkPlaceholder) {
                    artworkPlaceholder.classList.remove('loading-pulse');
                }

                // Update title (use metadata title or keep filename)
                if (data.title && titleEl) {
                    titleEl.textContent = cleanMetadataText(data.title);
                }

                // Update artist
                if (artistEl) {
                    artistEl.classList.remove('loading-text');
                    artistEl.textContent = cleanMetadataText(data.artist) || '';
                }

                // Update album
                if (albumEl) {
                    albumEl.textContent = cleanMetadataText(data.album) || '';
                }

                // Update duration
                if (durationEl) {
                    durationEl.classList.remove('loading-text');
                    durationEl.textContent = data.duration || '';
                }

                // Mark as loaded
                item.dataset.loading = 'false';

            } catch (err) {
                console.error('Failed to load metadata for:', path, err);
                item.dataset.loading = 'false';
            }
        }

        // Load items sequentially to avoid overwhelming the server
        for (const item of Array.from(items)) {
            await loadItemMetadata(item);
        }
    }
</script>
</body></html>`);

        res.end();
    } catch (err) {
        console.error(err);
        res.writeHead(500);
        res.end('Internal Server Error');
    }
});

app.get('/analog', async (req, res) => {
    await handleB2FolderEndpoint('analog', req, res);
});

app.get('/live', async (req, res) => {
    await handleB2FolderEndpoint('live', req, res);
});

app.get('/digital', async (req, res) => {
    await handleB2FolderEndpoint('digital', req, res);
});

app.get('/settings', async (req, res) => {
    if (!showSettings) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
    }
    const currentTarget = await getCurrentMusicTarget();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>analogarchivejs - Settings</title>
    <link rel="stylesheet" href="styles.css">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body>
<nav class="top-nav">
    <div class="top-nav-left">
        <a href="/" class="source-selector-button" style="text-decoration:none;">
            <span class="source-selector-icon">&#x1F4BF;</span>
            <span class="source-selector-text">analogarchivejs</span>
        </a>
    </div>
    <div class="breadcrumb">Settings</div>
    <div class="top-nav-right">
        <a href="/" class="nav-external-link">&larr; Back to Library</a>
    </div>
</nav>
<div class="container">
    <div class="settings-page" style="max-width: 720px; margin: 2rem auto; padding: 0 1rem;">
        <h1>Music Directory</h1>
        <p id="currentDirLabel">Currently serving from: <code id="currentDirValue">${currentTarget || '(not set)'}</code></p>
        <p id="mediaCounts">
            <span id="audioCountValue">${musicFilesCache ? musicFilesCache.length : 0}</span> audio,
            <span id="imageCountValue">${imageFilesCache ? imageFilesCache.length : 0}</span> images,
            <span id="videoCountValue">${videoFilesCache ? videoFilesCache.length : 0}</span> videos
        </p>

        <div class="folder-browser">
            <div class="folder-browser-toolbar" style="display:flex; gap:0.5rem; align-items:center; margin-bottom: 0.75rem;">
                <button id="browseUpBtn" type="button">&uarr; Up</button>
                <code id="browserPath" style="flex:1; overflow-x:auto; white-space:nowrap;"></code>
            </div>
            <ul id="browserList" style="list-style:none; padding:0; margin:0; max-height: 400px; overflow-y:auto; border:1px solid rgba(128,128,128,0.3); border-radius:6px;"></ul>
        </div>

        <div style="margin-top:1rem; display:flex; gap:0.75rem; align-items:center;">
            <button id="useFolderBtn" type="button">Use This Folder</button>
            <span id="settingsStatus"></span>
        </div>
    </div>
</div>
<script>
(function() {
    const browserList = document.getElementById('browserList');
    const browserPath = document.getElementById('browserPath');
    const browseUpBtn = document.getElementById('browseUpBtn');
    const useFolderBtn = document.getElementById('useFolderBtn');
    const settingsStatus = document.getElementById('settingsStatus');
    const currentDirValue = document.getElementById('currentDirValue');
    const audioCountValue = document.getElementById('audioCountValue');
    const imageCountValue = document.getElementById('imageCountValue');
    const videoCountValue = document.getElementById('videoCountValue');

    let currentPath = ${currentTarget ? JSON.stringify(currentTarget) : 'null'};
    let parentPath = null;

    async function loadDirectory(path) {
        settingsStatus.textContent = '';
        const url = path ? '/api/browse-directories?path=' + encodeURIComponent(path) : '/api/browse-directories';
        const response = await fetch(url);
        const data = await response.json();
        if (!response.ok) {
            settingsStatus.textContent = data.message || data.error || 'Failed to browse directory';
            return;
        }
        currentPath = data.currentPath;
        parentPath = data.parentPath;
        browserPath.textContent = currentPath;
        browseUpBtn.disabled = !parentPath;

        browserList.innerHTML = '';
        data.directories.forEach(name => {
            const li = document.createElement('li');
            li.textContent = '\\u{1F4C1} ' + name;
            li.style.padding = '0.5rem 0.75rem';
            li.style.cursor = 'pointer';
            li.style.borderBottom = '1px solid rgba(128,128,128,0.15)';
            li.addEventListener('click', () => {
                const separator = currentPath.endsWith('/') ? '' : '/';
                loadDirectory(currentPath + separator + name);
            });
            browserList.appendChild(li);
        });

        if (data.directories.length === 0) {
            const li = document.createElement('li');
            li.textContent = '(no subfolders)';
            li.style.padding = '0.5rem 0.75rem';
            li.style.opacity = '0.6';
            browserList.appendChild(li);
        }
    }

    browseUpBtn.addEventListener('click', () => {
        if (parentPath) loadDirectory(parentPath);
    });

    useFolderBtn.addEventListener('click', async () => {
        if (!currentPath) return;
        settingsStatus.textContent = 'Saving...';
        const response = await fetch('/api/set-music-directory', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: currentPath })
        });
        const data = await response.json();
        if (!response.ok) {
            settingsStatus.textContent = data.message || data.error || 'Failed to set music directory';
            return;
        }
        currentDirValue.textContent = data.musicDirectory;
        audioCountValue.textContent = data.fileCount;
        imageCountValue.textContent = data.imageCount;
        videoCountValue.textContent = data.videoCount;
        settingsStatus.textContent = 'Saved! Found ' + data.fileCount + ' audio, ' + data.imageCount + ' image, ' + data.videoCount + ' video file(s).';
    });

    loadDirectory(currentPath);
})();
</script>
</body>
</html>`);
});

// Shared function for B2 folder endpoints with enhanced search support and directory structure
async function handleB2FolderEndpoint(folderName, req, res) {
    try {
        // Check if B2 credentials are configured
        if (!process.env.B2_APPLICATION_KEY_ID || !process.env.B2_APPLICATION_KEY || !process.env.B2_BUCKET_NAME ||
            process.env.B2_APPLICATION_KEY_ID === '' || process.env.B2_APPLICATION_KEY === '' || process.env.B2_BUCKET_NAME === '') {
            res.writeHead(500, { 'Content-Type': 'text/html' });
            res.end(`
                <html>
                <head>
                    <title>Configuration Error</title>
                    <link rel="stylesheet" href="styles.css">
                </head>
                <body>
                    <div class="container">
                        <h1>B2 Configuration Missing</h1>
                        <p>Backblaze B2 credentials are not configured. Please set the following environment variables:</p>
                        <ul>
                            <li>B2_APPLICATION_KEY_ID</li>
                            <li>B2_APPLICATION_KEY</li>
                            <li>B2_BUCKET_NAME</li>
                        </ul>
                    </div>
                </body>
                </html>
            `);
            return;
        }

        // Check internet connectivity before attempting to use B2
        console.log('Checking B2 connectivity...');
        const connectivity = await checkB2Connectivity();
        
        if (!connectivity.connected) {
            if (connectivity.isNetworkError) {
                // Show friendly offline page for network errors (no internet gateway)
                console.log(`No internet gateway - showing offline page for /${folderName}`);
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(generateOfflinePage(folderName));
                return;
            } else {
                // Show technical error for auth/config issues
                console.error('B2 authentication error:', connectivity.error);
                res.writeHead(500, { 'Content-Type': 'text/html' });
                res.end(`
                    <html>
                    <head>
                        <title>B2 Connection Error</title>
                        <link rel="stylesheet" href="styles.css">
                    </head>
                    <body>
                        <div class="container">
                            <h1>B2 Authentication Error</h1>
                            <p>Unable to connect to Backblaze B2: ${connectivity.error}</p>
                            <p>Please check your B2 credentials and try again.</p>
                            <p><a href="/">Back to Local Music</a></p>
                        </div>
                    </body>
                    </html>
                `);
                return;
            }
        }
        
        console.log('✓ B2 connection successful');

        await b2.authorize();

        // Check cache first for folder listings
        const folderCacheKey = folderName;
        const cachedFolderData = folderListingCache.get(folderCacheKey);
        let b2Files;

        if (isCacheValid(cachedFolderData)) {
            console.log(`✓ Cache hit for folder listing: ${folderName}`);
            b2Files = cachedFolderData.data;
        } else {
            console.log(`✗ Cache miss for folder listing: ${folderName}`);

            const bucketId = await getCachedBucketId();
            console.log(`Using bucket ID: ${bucketId}`);

            const response = await Promise.race([
                b2.listFileNames({
                    bucketId: bucketId,
                    startFileName: `${folderName}/`,
                    prefix: `${folderName}/`,
                    maxFileCount: 10000
                }),
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('B2 listFileNames timed out')), 30000)
                )
            ]);

            console.log(`Found ${response.data.files.length} files in ${folderName} folder`);

            // Parse B2 files and extract directory structure (audio, images, videos)
            b2Files = [];
            for (const file of response.data.files) {
                const mediaType = getMediaType(file.fileName);
                if (mediaType && file.fileName !== `${folderName}/`) {
                    // Remove the folderName prefix to get the relative path
                    const relativePath = file.fileName.substring(folderName.length + 1);
                    const fileName = relativePath.split('/').pop();
                    const folderPath = relativePath.includes('/')
                        ? relativePath.substring(0, relativePath.lastIndexOf('/'))
                        : '';

                    // B2 uploadTimestamp is in milliseconds since epoch
                    const timestamp = file.uploadTimestamp || Date.now();

                    b2Files.push({
                        fileName: fileName,
                        relativePath: relativePath,
                        folderPath: folderPath,
                        fullB2Path: file.fileName, // Keep the full B2 path for proxy URLs
                        mediaType: mediaType,
                        modified: new Date(timestamp),
                        size: file.contentLength || 0
                    });
                }
            }
            console.log(`Parsed ${b2Files.length} media files from B2`);

            // Cache the folder listing
            folderListingCache.set(folderCacheKey, {
                data: b2Files,
                timestamp: Date.now()
            });
            console.log(`✓ Cached folder listing for: ${folderName} (${b2Files.length} files)`);
        }

        // Get the current directory from query parameter (relative to the folderName root)
        const currentDir = req.query.dir || '';

        // Build directory structure using the existing function
        const dirStructure = buildDirectoryStructure(b2Files);

        // Determine which directory to display
        const displayDir = currentDir || '__root__';
        const currentDirData = dirStructure.get(displayDir);

        if (!currentDirData) {
            res.writeHead(404, { 'Content-Type': 'text/html' });
            res.end('Directory not found');
            return;
        }

        // Build breadcrumb navigation
        const folderDisplayName = folderName.charAt(0).toUpperCase() + folderName.slice(1);
        let breadcrumbHtml = currentDir
            ? `<a href="/${folderName}" class="breadcrumb-link">${folderDisplayName}</a>`
            : `<span class="breadcrumb-current">${folderDisplayName}</span>`;

        if (currentDir) {
            const pathParts = currentDir.split('/');
            let accumulatedPath = '';
            for (let i = 0; i < pathParts.length; i++) {
                accumulatedPath += (i > 0 ? '/' : '') + pathParts[i];
                const isLast = i === pathParts.length - 1;
                if (isLast) {
                    breadcrumbHtml += ` / <span class="breadcrumb-current">${pathParts[i]}</span>`;
                } else {
                    breadcrumbHtml += ` / <a href="/${folderName}?dir=${encodeURIComponent(accumulatedPath)}" class="breadcrumb-link">${pathParts[i]}</a>`;
                }
            }
        }

        // Start HTML response
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.write(`<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>analogarchivejs - ${folderName.charAt(0).toUpperCase() + folderName.slice(1)}</title>
    <link rel="stylesheet" href="styles.css">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body>
<nav class="top-nav">
    <div class="top-nav-left">
        <div class="source-selector" id="sourceSelector">
            <button class="source-selector-button" id="sourceSelectorButton">
                <span class="source-selector-icon">&#x2601;</span>
                <span class="source-selector-text">${folderName.charAt(0).toUpperCase() + folderName.slice(1)}</span>
                <span class="source-selector-arrow">&#x25BC;</span>
            </button>
            <div class="source-selector-dropdown">
                <a href="/" class="source-selector-option">
                    <span class="source-option-icon">&#x1F4BF;</span>
                    <span class="source-option-text">
                        <span class="source-option-name">Local Music</span>
                        <span class="source-option-location">On Device</span>
                    </span>
                    <span class="source-option-status local">&#x25CF;</span>
                </a>
                <a href="/analog" class="source-selector-option${folderName === 'analog' ? ' active' : ''}">
                    <span class="source-option-icon">&#x2601;</span>
                    <span class="source-option-text">
                        <span class="source-option-name">Analog</span>
                        <span class="source-option-location">Cloud Storage</span>
                    </span>
                    <span class="source-option-status online">&#x25CF;</span>
                </a>
                <a href="/live" class="source-selector-option${folderName === 'live' ? ' active' : ''}">
                    <span class="source-option-icon">&#x2601;</span>
                    <span class="source-option-text">
                        <span class="source-option-name">Live</span>
                        <span class="source-option-location">Cloud Storage</span>
                    </span>
                    <span class="source-option-status online">&#x25CF;</span>
                </a>
                <a href="/digital" class="source-selector-option${folderName === 'digital' ? ' active' : ''}">
                    <span class="source-option-icon">&#x2601;</span>
                    <span class="source-option-text">
                        <span class="source-option-name">Digital</span>
                        <span class="source-option-location">Cloud Storage</span>
                    </span>
                    <span class="source-option-status online">&#x25CF;</span>
                </a>
            </div>
        </div>
    </div>
    <div class="breadcrumb">${breadcrumbHtml}</div>
    <div class="top-nav-right">
        ${showSettings ? '<a href="/settings" class="nav-external-link" title="Settings">&#x2699;&#xFE0F; Settings</a>' : ''}
    </div>
</nav>
<div id="endpointLoadingOverlay" class="endpoint-loading-overlay">
    <div class="endpoint-loading-content">
        <div class="endpoint-loading-spinner">&#9679;</div>
        <div class="endpoint-loading-text">Downloading track information...</div>
    </div>
</div>
<div class="container">`);

        // Add recent songs section if we're at the root (renders immediately, metadata loads async)
        if (currentDir === '') {
            const recentSongs = getMostRecentSongs(b2Files, 7);
            if (recentSongs.length > 0) {
                const formatDate = (date) => date.toLocaleDateString();

                res.write(`<div class="recent-songs-section" data-source="b2" data-folder="${folderName}">`);
                res.write('<h2 class="recent-songs-header">Recently Added <button onclick="loadRecentSongsMetadata()" style="margin-left: 10px; padding: 2px 8px; font-size: 11px; cursor: pointer; background: #333; color: #0f0; border: 1px solid #0f0; border-radius: 4px;" title="Refresh ID3 metadata">&#x21bb; ID3</button></h2>');
                res.write('<div class="active-listeners" id="activeListeners"></div>');
                res.write('<div class="recent-songs-list">');

                for (const song of recentSongs) {
                    const encodedPath = song.relativePath.split('/').map(part => encodeURIComponent(part)).join('/');
                    const proxyUrl = `/b2proxy/${folderName}/${encodedPath}`;
                    const metadataUrl = `/b2metadata/${folderName}/${encodedPath}`;

                    res.write(`
                    <div class="recent-song-item" data-path="${song.relativePath}" data-loading="true">
                        <a class="recent-song-link link"
                           data-filename="${song.fileName}"
                           data-folder="${song.folderPath}"
                           data-relative-path="${song.relativePath}"
                           data-proxy-url="${proxyUrl}"
                           data-metadata-url="${metadataUrl}"
                           data-audio-type="b2">
                            <div class="recent-song-artwork-placeholder">&#127925;</div>
                            <div class="recent-song-info">
                                <div class="recent-song-title">${song.fileName}</div>
                                <div class="recent-song-artist"></div>
                                <div class="recent-song-album"></div>
                                <div class="recent-song-meta">
                                    <span>${formatDate(song.modified)}</span>
                                </div>
                            </div>
                            <span class="recent-song-duration"></span>
                        </a>
                        <a class="direct-link" href="${proxyUrl}" title="Copy link to file">&#128203;</a>
                    </div>`);
                }

                res.write('</div></div>');
            }
        }

        // Render subdirectories (folders)
        if (currentDirData.subdirs && currentDirData.subdirs.size > 0) {
            res.write('<div class="media-section directory-section"><h2 class="section-header">Directories</h2>');
            const sortedSubdirs = Array.from(currentDirData.subdirs).sort();
            for (const subdir of sortedSubdirs) {
                const subdirPath = currentDir ? `${currentDir}/${subdir}` : subdir;
                const folderUrl = `/${folderName}?dir=${encodeURIComponent(subdirPath)}`;
                res.write(`
                <div class="folder-row">
                    <a href="${folderUrl}" class="folder-link">${subdir}</a>
                </div>`);
            }
            res.write('</div>');
        }

        // Render files in the current directory - separate by media type
        if (currentDirData.files && currentDirData.files.length > 0) {
            const audioFiles = currentDirData.files.filter(f => !f.mediaType || f.mediaType === 'audio');
            const imageFiles = currentDirData.files.filter(f => f.mediaType === 'image');
            const videoFiles = currentDirData.files.filter(f => f.mediaType === 'video');

            // Render audio files
            if (audioFiles.length > 0) {
                res.write('<div class="media-section audio-section"><h2 class="section-header">Songs <button id="refreshSongMeta" onclick="loadB2SongMetadata()" style="margin-left: 10px; padding: 2px 8px; font-size: 11px; cursor: pointer; background: #333; color: #0f0; border: 1px solid #0f0; border-radius: 4px;" title="Refresh ID3 metadata">&#x21bb; ID3</button></h2>');
                for (const file of audioFiles) {
                    const encodedPath = file.relativePath.split('/').map(part => encodeURIComponent(part)).join('/');
                    const proxyUrl = `/b2proxy/${folderName}/${encodedPath}`;
                    const metadataUrl = `/b2metadata/${folderName}/${encodedPath}`;

                    res.write(`
                    <div class="song-row b2-song-row" data-path="${file.relativePath}">
                        <a class="link"
                           data-filename="${file.fileName}"
                           data-folder="${file.folderPath}"
                           data-relative-path="${file.relativePath}"
                           data-proxy-url="${proxyUrl}"
                           data-metadata-url="${metadataUrl}"
                           data-audio-type="b2">
                        <span class="b2-song-title">${file.fileName}</span>
                        <span class="b2-song-artist" style="font-size: 12px; opacity: 0.7; margin-left: 8px;"></span>
                        <span class="b2-song-duration" style="font-size: 11px; opacity: 0.6; margin-left: 8px;"></span>
                        </a>
                        <a class="direct-link" href="${proxyUrl}" title="Copy link to file">&#128203;</a>
                    </div>`);
                }
                res.write('</div>');
            }

            // Render image gallery
            if (imageFiles.length > 0) {
                res.write('<div class="media-section image-section"><h2 class="section-header">Images</h2><div class="image-gallery">');
                for (const file of imageFiles) {
                    const encodedPath = file.relativePath.split('/').map(part => encodeURIComponent(part)).join('/');
                    const proxyUrl = `/b2proxy/${folderName}/${encodedPath}`;
                    const thumbUrl = `/thumb/${folderName}/${encodedPath}`;

                    res.write(`
                    <div class="image-item" data-media-type="image" data-original-url="${proxyUrl}">
                        <a href="${proxyUrl}" target="_blank" class="image-link">
                            <img src="${thumbUrl}" alt="${file.fileName}" loading="lazy" onerror="handleMediaError(this)">
                            <div class="image-filename">${file.fileName}</div>
                        </a>
                    </div>`);
                }
                res.write('</div></div>');
            }

            // Render video players
            if (videoFiles.length > 0) {
                res.write('<div class="media-section video-section"><h2 class="section-header">Videos</h2><div class="video-gallery">');
                const videoPoster = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150"><rect fill="#333" width="200" height="150"/><g transform="translate(100, 75)"><rect x="-40" y="-20" width="60" height="40" fill="#666" rx="4"/><circle cx="-10" cy="0" r="12" fill="#888"/><circle cx="-10" cy="0" r="8" fill="#555"/><polygon points="20,-10 35,0 20,10" fill="#888"/></g><text x="100" y="130" text-anchor="middle" font-size="12" fill="#888">Click to play</text></svg>');

                for (const file of videoFiles) {
                    const encodedPath = file.relativePath.split('/').map(part => encodeURIComponent(part)).join('/');
                    const proxyUrl = `/b2proxy/${folderName}/${encodedPath}`;

                    // Determine proper video MIME type
                    const videoExt = file.fileName.split('.').pop().toLowerCase();
                    let videoMimeType = 'video/mp4'; // default
                    if (videoExt === 'mov') videoMimeType = 'video/quicktime';
                    else if (videoExt === 'webm') videoMimeType = 'video/webm';
                    else if (videoExt === 'ogv') videoMimeType = 'video/ogg';
                    else if (videoExt === 'avi') videoMimeType = 'video/x-msvideo';
                    else if (videoExt === 'mkv') videoMimeType = 'video/x-matroska';

                    res.write(`
                    <div class="video-item" data-media-type="video" data-original-url="${proxyUrl}">
                        <video controls preload="none" poster="${videoPoster}" crossorigin="anonymous" onerror="handleMediaError(this)" data-lazy-video>
                            <source data-src="${proxyUrl}" type="${videoMimeType}">
                            Your browser does not support the video tag.
                        </video>
                        <div class="video-filename">${file.fileName}</div>
                    </div>`);
                }
                res.write('</div></div>');
            }
        }

        res.write(`</div>
<script src="/discogs-service.js"></script>
<script src="/audio-handler.js"></script>
<script>
    // Source selector dropdown
    (function() {
        const selector = document.getElementById('sourceSelector');
        const button = document.getElementById('sourceSelectorButton');

        if (selector && button) {
            button.addEventListener('click', function(e) {
                e.stopPropagation();
                selector.classList.toggle('open');
            });

            // Close dropdown when clicking outside
            document.addEventListener('click', function(e) {
                if (!selector.contains(e.target)) {
                    selector.classList.remove('open');
                }
            });
        }

        // Show loading overlay when switching endpoints
        const endpointOptions = document.querySelectorAll('.source-selector-option');
        endpointOptions.forEach(option => {
            option.addEventListener('click', function(e) {
                // Don't show overlay if clicking the current endpoint
                if (option.classList.contains('active')) {
                    return;
                }

                // Show loading overlay
                const overlay = document.getElementById('endpointLoadingOverlay');
                if (overlay) {
                    overlay.classList.add('active');
                }

                // Store state to persist across navigation
                sessionStorage.setItem('endpointSwitching', 'true');
            });
        });

        // Check cloud connectivity status
        async function updateCloudStatus() {
            try {
                const response = await fetch('/api/cloud-status');
                const data = await response.json();

                // Update all cloud endpoint status indicators
                const cloudStatuses = document.querySelectorAll('.source-option-status.online, .source-option-status.offline');
                cloudStatuses.forEach(status => {
                    if (!status.classList.contains('local')) {
                        if (data.online) {
                            status.className = 'source-option-status online';
                        } else {
                            status.className = 'source-option-status offline';
                        }
                    }
                });
            } catch (error) {
                // If fetch fails, mark as offline
                const cloudStatuses = document.querySelectorAll('.source-option-status.online, .source-option-status.offline');
                cloudStatuses.forEach(status => {
                    if (!status.classList.contains('local')) {
                        status.className = 'source-option-status offline';
                    }
                });
            }
        }

        // Check status on load
        updateCloudStatus();

        // Check status every 30 seconds
        setInterval(updateCloudStatus, 30000);
    })();

    // Helper to clean unprintable characters from ID3 metadata
    function cleanMetadataText(text) {
        if (!text) return '';
        var result = '';
        for (var i = 0; i < text.length; i++) {
            var code = text.charCodeAt(i);
            // Keep printable characters (32-126) and extended chars (160+)
            if ((code >= 32 && code < 127) || code > 159) {
                result += text[i];
            }
        }
        return result.trim();
    }

    // Format seconds as m:ss (or h:mm:ss for long files)
    function formatSongDuration(seconds) {
        if (typeof seconds === 'string' && seconds.indexOf(':') !== -1) return seconds;
        seconds = Number(seconds);
        if (!seconds || !isFinite(seconds)) return '';
        var h = Math.floor(seconds / 3600);
        var m = Math.floor((seconds % 3600) / 60);
        var sec = Math.floor(seconds % 60);
        var ss = sec < 10 ? '0' + sec : '' + sec;
        if (h > 0) return h + ':' + (m < 10 ? '0' + m : m) + ':' + ss;
        return m + ':' + ss;
    }

    // Fetch with a timeout so a hung request can't stall the sequential metadata loop forever
    async function fetchWithTimeout(url, ms = 8000) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ms);
        try {
            return await fetch(url, { signal: controller.signal });
        } finally {
            clearTimeout(timer);
        }
    }

    // Initialize search functionality for B2 pages
    // Safari probes <video preload="metadata"> eagerly for .mov/QuickTime sources,
    // firing large Range requests for every video on the page at once and stalling
    // the rest of the page. The B2 proxy also streams each video in full (no Range
    // passthrough), so even "metadata" preload pulls the whole multi-hundred-MB file -
    // a folder with several videos visible at once (all within IntersectionObserver
    // range on load) was queuing many full-file downloads concurrently and saturating
    // B2's API, which then started 503'ing. Cap it to a couple of videos loading at once.
    function initLazyVideos() {
        const videos = document.querySelectorAll('video[data-lazy-video]');
        if (videos.length === 0) return;

        const MAX_CONCURRENT_LOADS = 2;
        let activeLoads = 0;
        const pending = [];

        function runNext() {
            if (activeLoads >= MAX_CONCURRENT_LOADS || pending.length === 0) return;
            const video = pending.shift();
            activeLoads++;

            const finish = () => {
                video.removeEventListener('loadedmetadata', finish);
                video.removeEventListener('error', finish);
                activeLoads--;
                runNext();
            };
            video.addEventListener('loadedmetadata', finish, { once: true });
            video.addEventListener('error', finish, { once: true });

            const source = video.querySelector('source[data-src]');
            if (source) {
                source.src = source.dataset.src;
                video.preload = 'metadata';
                video.load();
            } else {
                finish();
            }
        }

        function enqueue(video) {
            if (video.dataset.lazyLoaded) return;
            video.dataset.lazyLoaded = 'true';
            pending.push(video);
            runNext();
        }

        if ('IntersectionObserver' in window) {
            const observer = new IntersectionObserver((entries) => {
                entries.forEach(entry => {
                    if (entry.isIntersecting) {
                        enqueue(entry.target);
                        observer.unobserve(entry.target);
                    }
                });
            }, { rootMargin: '0px' });

            videos.forEach(video => observer.observe(video));
        } else {
            // No IntersectionObserver support: hydrate on demand when played
            videos.forEach(video => {
                video.addEventListener('play', () => enqueue(video), { once: true });
            });
        }
    }

    function initB2Page() {
        audioHandler.initializePage();

        // Hide loading overlay after page is fully loaded
        const overlay = document.getElementById('endpointLoadingOverlay');
        if (overlay) {
            // Wait a bit for files to load, then hide overlay
            setTimeout(() => {
                overlay.classList.remove('active');
                sessionStorage.removeItem('endpointSwitching');
            }, 500);
        }

        // Load metadata for B2 subdirectory songs one at a time
        loadB2SongMetadata();

        // Incrementally load metadata for recent songs
        loadRecentSongsMetadata();

        // Show who's listening right now, refreshed periodically
        loadActiveListeners();
        setInterval(loadActiveListeners, 15000);

        // Defer video metadata probing until videos are near the viewport
        initLazyVideos();
    }

    // Load metadata for B2 songs in subdirectories
    async function loadB2SongMetadata() {
        const songRows = document.querySelectorAll('.b2-song-row');
        for (const row of songRows) {
            const link = row.querySelector('a.link[data-audio-type="b2"]');
            if (!link) continue;

            const metadataUrl = link.dataset.metadataUrl;
            if (!metadataUrl) continue;

            try {
                const response = await fetchWithTimeout(metadataUrl);
                const metadata = await response.json();

                // Match the format used by audio-handler's updateLinkDisplay
                var artist = cleanMetadataText(metadata.artist) || 'Unknown Artist';
                var album = cleanMetadataText(metadata.album) || 'Unknown Album';
                var title = cleanMetadataText(metadata.title) || link.dataset.filename;

                // Store original content for restoration later
                if (!link.dataset.originalContent) {
                    link.dataset.originalContent = link.innerHTML;
                }

                // Update link content to match played song format: Artist Album Title
                link.innerHTML = artist + ' ' + album + ' ' + title;

                // Show duration on the link
                var duration = formatSongDuration(metadata.duration);
                if (duration) {
                    var durationEl = document.createElement('span');
                    durationEl.className = 'song-duration';
                    durationEl.textContent = duration;
                    link.appendChild(durationEl);
                }

                // Add artwork thumbnail if available
                if (metadata.artwork) {
                    var artwork = metadata.artwork.startsWith('data:') ? metadata.artwork : 'data:image/jpeg;base64,' + metadata.artwork;
                    var img = document.createElement('img');
                    img.className = 'song-artwork-thumb';
                    img.src = artwork;
                    img.alt = '';
                    img.style.cssText = 'width: 50px; height: 50px; object-fit: cover; margin-left: auto; border-radius: 4px;';
                    link.appendChild(img);
                    link.style.display = 'flex';
                    link.style.alignItems = 'center';
                }
            } catch (err) {
                // Silently fail if metadata can't be loaded
            }
        }
    }

    // Initialize immediately - script is at end of HTML after all song rows
    initB2Page();

    // Render the active listener count and what each listener is playing
    async function loadActiveListeners() {
        const container = document.getElementById('activeListeners');
        if (!container) return;

        try {
            const me = typeof audioHandler !== 'undefined' ? audioHandler.listenerId : '';
            const response = await fetch('/api/listeners?me=' + encodeURIComponent(me));
            const data = await response.json();
            const sourceLabels = { root: 'Local', analog: 'Analog', live: 'Live', digital: 'Digital' };

            container.innerHTML = '';
            const summary = document.createElement('div');
            summary.className = 'active-listeners-count';
            summary.textContent = data.count === 0
                ? 'No one listening right now'
                : data.count + (data.count === 1 ? ' listener' : ' listeners') + ' right now';
            container.appendChild(summary);

            for (const listener of data.listeners) {
                const row = document.createElement('div');
                row.className = 'active-listener';

                const source = document.createElement('span');
                source.className = 'active-listener-source';
                source.textContent = sourceLabels[listener.source] || listener.source;
                row.appendChild(source);

                const track = document.createElement('span');
                track.className = 'active-listener-track';
                track.textContent = [listener.artist, listener.title].filter(Boolean).join(' - ') || 'Unknown track';
                if (listener.album && listener.album !== 'Unknown Album') {
                    const album = document.createElement('span');
                    album.className = 'active-listener-album';
                    album.textContent = ' · ' + listener.album;
                    track.appendChild(album);
                }
                row.appendChild(track);

                if (listener.isYou) {
                    const you = document.createElement('span');
                    you.className = 'active-listener-you';
                    you.textContent = '(you)';
                    row.appendChild(you);
                }
                container.appendChild(row);

                // Path to the track, with the folder linked so others can go listen too
                if (listener.path) {
                    const pathRow = document.createElement('div');
                    pathRow.className = 'active-listener-path';
                    const slash = listener.path.lastIndexOf('/');
                    const folder = slash >= 0 ? listener.path.slice(0, slash) : '';
                    const fileName = listener.path.slice(slash + 1);
                    const sourceBase = listener.source === 'root' ? '/' : '/' + listener.source;

                    const folderLink = document.createElement('a');
                    folderLink.href = folder ? sourceBase + '?dir=' + encodeURIComponent(folder) : sourceBase;
                    folderLink.textContent = folder ? folder + '/' : (sourceLabels[listener.source] || listener.source) + '/';
                    folderLink.title = 'Open this folder';
                    pathRow.appendChild(folderLink);
                    pathRow.appendChild(document.createTextNode(fileName));
                    container.appendChild(pathRow);
                }
            }
        } catch (error) {
            console.error('Failed to load active listeners:', error);
        }
    }

    // Load metadata for recent songs sequentially
    async function loadRecentSongsMetadata() {
        const section = document.querySelector('.recent-songs-section');
        if (!section) return;

        const source = section.dataset.source;
        const folder = section.dataset.folder;
        const items = section.querySelectorAll('.recent-song-item[data-loading="true"]');

        // Helper to load single item
        async function loadItemMetadata(item) {
            const path = item.dataset.path;
            if (!path) return;

            try {
                let url;
                if (source === 'b2' && folder) {
                    url = '/api/b2-song-metadata/' + folder + '?path=' + encodeURIComponent(path);
                } else {
                    url = '/api/song-metadata?path=' + encodeURIComponent(path);
                }

                const response = await fetchWithTimeout(url);
                const data = await response.json();

                // Update the item with metadata
                const artworkPlaceholder = item.querySelector('.recent-song-artwork-placeholder');
                const titleEl = item.querySelector('.recent-song-title');
                const artistEl = item.querySelector('.recent-song-artist');
                const albumEl = item.querySelector('.recent-song-album');
                const durationEl = item.querySelector('.recent-song-duration');

                // Update artwork
                if (data.artwork && artworkPlaceholder) {
                    const img = document.createElement('img');
                    img.className = 'recent-song-artwork';
                    img.src = data.artwork.startsWith('data:') ? data.artwork : 'data:image/jpeg;base64,' + data.artwork;
                    img.alt = '';
                    artworkPlaceholder.replaceWith(img);
                } else if (artworkPlaceholder) {
                    artworkPlaceholder.classList.remove('loading-pulse');
                }

                // Update title (use metadata title or keep filename)
                if (data.title && titleEl) {
                    titleEl.textContent = cleanMetadataText(data.title);
                }

                // Update artist
                if (artistEl) {
                    artistEl.classList.remove('loading-text');
                    artistEl.textContent = cleanMetadataText(data.artist) || '';
                }

                // Update album
                if (albumEl) {
                    albumEl.textContent = cleanMetadataText(data.album) || '';
                }

                // Update duration
                if (durationEl) {
                    durationEl.classList.remove('loading-text');
                    durationEl.textContent = data.duration || '';
                }

                // Mark as loaded
                item.dataset.loading = 'false';

            } catch (err) {
                console.error('Failed to load metadata for:', path, err);
                item.dataset.loading = 'false';
            }
        }

        // Load items sequentially to avoid overwhelming B2 on first load
        // (cached loads will be fast on subsequent visits)
        for (const item of Array.from(items)) {
            await loadItemMetadata(item);
        }
    }
</script>
</body></html>`);
        res.end();
    } catch (err) {
        console.error(`Error fetching ${folderName} folder:`, err);
        res.writeHead(500);
        res.end('Internal Server Error');
    }
}

// Scan media files on server startup
async function scanMusicFiles() {
    console.log('Scanning media directory...');
    const scanStart = Date.now();
    try {
        // Check if media directory exists
        try {
            await promises.access(directoryPathMusic);
        } catch (err) {
            console.error(`Media directory "${directoryPathMusic}" not found. Please create it or add a symlink.`);
            musicFilesCache = [];
            imageFilesCache = [];
            videoFilesCache = [];
            return;
        }

        const mediaFiles = await findMediaFiles(directoryPathMusic);
        musicFilesCache = mediaFiles.audio;
        imageFilesCache = mediaFiles.images;
        videoFilesCache = mediaFiles.videos;

        const totalFiles = musicFilesCache.length + imageFilesCache.length + videoFilesCache.length;
        const scanDuration = ((Date.now() - scanStart) / 1000).toFixed(2);
        console.log(`Scan complete: ${musicFilesCache.length} audio, ${imageFilesCache.length} images, ${videoFilesCache.length} videos (${totalFiles} total) in ${scanDuration}s`);
    } catch (err) {
        console.error('Failed to scan media directory:', err.message);
        musicFilesCache = [];
        imageFilesCache = [];
        videoFilesCache = [];
    }
}

// Create HTTP or HTTPS server and start listening
const server = useHttps ? createHttpsServer(options, app) : createHttpServer(app);
server.listen(port, async () => {
    console.log(`Server listening on port ${port} (${useHttps ? 'https' : 'http'})`);
    console.log(`Server listening at /analog`);
    console.log(`Server listening at /live`);
    console.log(`Server listening at /digital`);

    // Scan music directory on startup
    scanMusicFiles();
});

async function extractArtwork(filePath) {
    const fileExt = extname(filePath).toLowerCase();
    let mimeType;
    if (fileExt === '.flac') {
        mimeType = 'audio/flac';
    } else if (fileExt === '.m4b') {
        mimeType = 'audio/mp4';
    } else {
        mimeType = 'audio/mpeg';
    }
    const metadata = await parseFile(filePath, { mimeType });
    if(metadata.common.picture===undefined){
        return "";
    }else {
        const picture = metadata.common.picture[0];
        // Ensure picture.data is a Buffer before converting to base64
        if (Buffer.isBuffer(picture.data)) {
            return picture.data.toString('base64');
        } else {
            return Buffer.from(picture.data).toString('base64');
        }
    }
}