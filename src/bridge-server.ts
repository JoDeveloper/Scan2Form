#!/usr/bin/env node
// Zero-dependency bridge server. Every HTTP concern below is implemented with
// Node built-ins so that installing this package pulls in no third-party code.
import http from 'http';
import https from 'https';
import { pipeline } from 'stream/promises';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { CONFIG } from './config';
import { createTransportServer } from './transport';
import { createScanDirectory, openScan, prepareScanRoot, removeScan } from './scan-storage';
import { ScannerEngine } from './engines/scanner-engine';
import { Naps2Engine } from './engines/naps2-engine';
import { SaneEngine } from './engines/sane-engine';
import { getErrorMessage, ScanError } from './errors';
import { Device, ScanFormat, ScanMode, ScanOptions } from './types';

interface RequestContext {
    requestId: string;
    scanRoot: string;
}

class HttpError extends Error {
    constructor(
        public status: number,
        public code: string,
        message: string,
    ) {
        super(message);
    }
}

const STATIC_MIME_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.tiff': 'image/tiff',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
};

const SCAN_MIME_TYPES: Record<string, string> = {
    pdf: 'application/pdf',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    tiff: 'image/tiff',
};

const STATIC_MAX_AGE_SECONDS = 3600;
const CORS_METHODS = 'GET, POST, OPTIONS';
const CORS_ALLOWED_HEADERS = 'Accept, Content-Type, Authorization';
const CORS_MAX_AGE_SECONDS = 600;
const SHUTDOWN_FORCE_EXIT_MS = 5000;

const EXAMPLE_ROOT = path.join(__dirname, '../example');
const ESM_CLIENT_ROOT = path.join(__dirname, '../dist/esm');

const scheme = CONFIG.TLS_CERT_FILE ? 'https' : 'http';
const localOrigins = new Set(['127.0.0.1', 'localhost', '[::1]'].map(host =>
    new URL(`${scheme}://${host}:${CONFIG.PORT}`).origin
));

const displayHost = CONFIG.HOST.includes(':') ? `[${CONFIG.HOST}]` : CONFIG.HOST;
const bridgeOrigin = new URL(`${scheme}://${displayHost}:${CONFIG.PORT}`).origin;

function isAllowedOrigin(origin: string): boolean {
    return origin === bridgeOrigin || localOrigins.has(origin) || CONFIG.ALLOWED_ORIGINS.includes(origin);
}

function getOrigin(req: http.IncomingMessage): string | undefined {
    const origin = req.headers.origin;
    return typeof origin === 'string' && origin.length > 0 ? origin : undefined;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.statusCode = status;
    res.end(JSON.stringify(payload));
}

function sendError(res: http.ServerResponse, status: number, code: string, message: string, ctx: RequestContext): void {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, status, { error: message, code, requestId: ctx.requestId });
}

function isJsonContentType(headerValue: string | undefined): boolean {
    if (!headerValue) return false;
    const mediaType = headerValue.split(';', 1)[0].trim().toLowerCase();
    return mediaType === 'application/json' || (mediaType.length > 5 && mediaType.endsWith('+json'));
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        let settled = false;

        req.on('data', (chunk: Buffer) => {
            if (settled) return;
            receivedBytes += chunk.length;
            if (receivedBytes > CONFIG.JSON_BODY_LIMIT_BYTES) {
                settled = true;
                req.resume();
                reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large'));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (settled) return;
            settled = true;
            if (chunks.length === 0) {
                // Parity with body-parser: an empty JSON body resolves to {}.
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
                reject(new HttpError(400, 'INVALID_JSON', 'Request body must contain valid JSON'));
            }
        });
        req.on('error', (error) => {
            if (settled) return;
            settled = true;
            reject(new HttpError(400, 'INVALID_REQUEST', getErrorMessage(error)));
        });
    });
}

/**
 * Resolves a decoded URL subpath inside rootDir. Returns null for any path
 * that escapes the root, targets a dotfile, or carries unusual separators.
 */
function resolveStaticPath(rootDir: string, subpath: string): string | null {
    let decoded: string;
    try {
        decoded = decodeURIComponent(subpath);
    } catch {
        return null;
    }
    if (decoded.includes('\0')) return null;

    const segments = decoded.split('/').filter(segment => segment.length > 0);
    if (segments.some(segment =>
        segment === '..' || segment === '.' || segment.startsWith('.') || segment.includes('\\')
    )) {
        return null;
    }

    const root = path.resolve(rootDir);
    const resolved = path.resolve(root, ...segments);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
    return resolved;
}

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, ctx: RequestContext, rootDir: string, subpath: string): Promise<void> {
    const relativePath = subpath === '' || subpath === '/' ? '/index.html' : subpath;
    const filePath = resolveStaticPath(rootDir, relativePath);
    if (!filePath) {
        sendError(res, 404, 'NOT_FOUND', 'Not found', ctx);
        return;
    }

    let stats: fs.Stats;
    try {
        stats = await fs.promises.stat(filePath);
        if (stats.isDirectory()) stats = await fs.promises.stat(path.join(filePath, 'index.html'));
    } catch {
        sendError(res, 404, 'NOT_FOUND', 'Not found', ctx);
        return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', STATIC_MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Content-Length', stats.size);
    res.setHeader('Cache-Control', `public, max-age=${STATIC_MAX_AGE_SECONDS}`);
    if (req.method === 'HEAD') {
        res.end();
        return;
    }

    await new Promise<void>(resolve => {
        const stream = fs.createReadStream(filePath);
        stream.once('error', (error) => {
            console.error(`[${ctx.requestId}] Static file error:`, getErrorMessage(error));
            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                sendError(res, 500, 'DELIVERY_FAILED', 'Unable to deliver the file', ctx);
            } else {
                res.destroy();
            }
            resolve();
        });
        res.once('close', () => resolve());
        stream.pipe(res);
    });
}

const engines: ScannerEngine[] = [new Naps2Engine(), new SaneEngine()];
let cachedEngine: { engine: ScannerEngine; checkedAt: number } | null = null;
let engineDiscovery: Promise<ScannerEngine> | null = null;
let deviceDiscovery: Promise<Device[]> | null = null;
let deviceCache: { engineName: string; devices: Device[]; expiresAt: number } | null = null;
const deviceAttempts = new Map<string, number[]>();
const scanAttempts = new Map<string, number[]>();
let activeScanAbort: AbortController | null = null;

async function getEngine(forceRefresh = false): Promise<ScannerEngine> {
    if (!forceRefresh && cachedEngine && Date.now() - cachedEngine.checkedAt < CONFIG.ENGINE_CACHE_TTL_MS) {
        return cachedEngine.engine;
    }
    if (engineDiscovery) return engineDiscovery;

    engineDiscovery = (async () => {
        for (const engine of engines) {
            if (await engine.isAvailable()) {
                console.log(`Using Scanner Engine: ${engine.name}`);
                cachedEngine = { engine, checkedAt: Date.now() };
                return engine;
            }
        }
        throw new ScanError('NO_ENGINE', 'No supported scanner software found (NAPS2 or SANE).', null, 503);
    })();

    try {
        return await engineDiscovery;
    } finally {
        engineDiscovery = null;
    }
}

function publicError(error: unknown, fallback: string): { status: number; code: string; message: string } {
    if (error instanceof ScanError) {
        const status = error.httpStatus >= 400 && error.httpStatus < 600 ? error.httpStatus : 500;
        return {
            status,
            code: error.code,
            message: status >= 500 ? fallback : error.message,
        };
    }
    return { status: 500, code: 'INTERNAL_ERROR', message: fallback };
}

function rateLimit(
    req: http.IncomingMessage, res: http.ServerResponse, ctx: RequestContext,
    attempts: Map<string, number[]>, clientLimit: number, globalLimit?: number,
): boolean {
    const key = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const cutoff = now - CONFIG.RATE_LIMIT_WINDOW_MS;
    if (attempts.size > 1000) {
        for (const [candidate, times] of attempts) {
            if (times[times.length - 1] <= cutoff) attempts.delete(candidate);
        }
    }

    const recent = (id: string) => (attempts.get(id) || []).filter(time => time > cutoff);
    const client = recent(key);
    const all = globalLimit ? recent('*') : [];
    const waitMs = Math.max(
        client.length >= clientLimit ? client[0] - cutoff : 0,
        globalLimit && all.length >= globalLimit ? all[0] - cutoff : 0,
    );
    if (waitMs > 0) {
        res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
        sendError(res, 429, 'RATE_LIMITED', 'Too many requests. Please wait before trying again.', ctx);
        return false;
    }
    attempts.set(key, [...client, now]);
    if (globalLimit) attempts.set('*', [...all, now]);
    return true;
}

function parseScanRequest(body: unknown): ScanOptions | { error: { error: string; code: string } } {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return { error: { error: 'Request body must be a JSON object', code: 'INVALID_REQUEST' } };
    }

    const input = body as Record<string, unknown>;
    const allowedKeys = new Set(['format', 'deviceId', 'dpi', 'mode']);
    const unknownKey = Object.keys(input).find(key => !allowedKeys.has(key));
    if (unknownKey) {
        return { error: { error: `Unsupported scan option: ${unknownKey}`, code: 'INVALID_REQUEST' } };
    }

    const rawFormat = input.format === undefined ? 'pdf' : input.format;
    if (typeof rawFormat !== 'string') {
        return { error: { error: 'Format must be a string', code: 'INVALID_FORMAT' } };
    }

    const format = rawFormat.trim().toLowerCase() as ScanFormat;
    if (!CONFIG.ALLOWED_FORMATS.includes(format)) {
        return { error: { error: `Invalid format. Supported: ${CONFIG.ALLOWED_FORMATS.join(', ')}`, code: 'INVALID_FORMAT' } };
    }

    const result: ScanOptions = { format };
    if (input.deviceId !== undefined && input.deviceId !== null && input.deviceId !== '') {
        if (typeof input.deviceId !== 'string') {
            return { error: { error: 'Device ID must be a string', code: 'INVALID_DEVICE_ID' } };
        }

        const deviceId = input.deviceId.trim();
        if (!deviceId || deviceId.length > CONFIG.MAX_DEVICE_ID_LENGTH || /[\u0000-\u001F\u007F]/.test(deviceId)) {
            return { error: { error: `Device ID must be between 1 and ${CONFIG.MAX_DEVICE_ID_LENGTH} safe characters`, code: 'INVALID_DEVICE_ID' } };
        }
        result.deviceId = deviceId;
    }

    if (input.dpi !== undefined) {
        if (typeof input.dpi !== 'number' || !Number.isInteger(input.dpi) || input.dpi < 75 || input.dpi > 600) {
            return { error: { error: 'DPI must be an integer between 75 and 600', code: 'INVALID_DPI' } };
        }
        result.dpi = input.dpi;
    }

    if (input.mode !== undefined) {
        if (input.mode !== 'color' && input.mode !== 'gray' && input.mode !== 'bw') {
            return { error: { error: 'Mode must be color, gray, or bw', code: 'INVALID_MODE' } };
        }
        result.mode = input.mode as ScanMode;
    }

    return result;
}

// --- Endpoints ---

async function handleHealth(res: http.ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    try {
        const engine = await getEngine();
        sendJson(res, 200, {
            status: 'ok',
            engine: engine.name,
            version: CONFIG.VERSION,
            formats: CONFIG.ALLOWED_FORMATS,
            busy: activeScanAbort !== null,
        });
    } catch (error) {
        console.warn('Health check: no scanner engine available:', getErrorMessage(error));
        sendJson(res, 503, {
            status: 'error',
            error: 'No scanner engine is available',
            code: 'NO_ENGINE',
            version: CONFIG.VERSION,
            busy: activeScanAbort !== null,
        });
    }
}

async function handleDevices(url: URL, res: http.ServerResponse, ctx: RequestContext): Promise<void> {
    const refresh = url.searchParams.get('refresh') === 'true' || url.searchParams.get('refresh') === '1';
    try {
        const engine = await getEngine();
        if (!refresh && deviceCache && deviceCache.engineName === engine.name && deviceCache.expiresAt > Date.now()) {
            res.setHeader('Cache-Control', 'no-store');
            sendJson(res, 200, { devices: deviceCache.devices });
            return;
        }

        if (!deviceDiscovery) {
            deviceDiscovery = engine.listDevices().then(devices => {
                deviceCache = { engineName: engine.name, devices, expiresAt: Date.now() + CONFIG.DEVICE_CACHE_TTL_MS };
                return devices;
            }).finally(() => { deviceDiscovery = null; });
        }
        const devices = await deviceDiscovery;
        res.setHeader('Cache-Control', 'no-store');
        sendJson(res, 200, { devices });
    } catch (error) {
        console.error('Device list error:', getErrorMessage(error));
        const result = publicError(error, 'Unable to list scanners');
        sendError(res, result.status, result.code, result.message, ctx);
    }
}

async function sendScanFile(
    res: http.ServerResponse, filePath: string, extension: string, controller: AbortController,
): Promise<void> {
    const { file, size } = await openScan(filePath);
    const expire = () => {
        controller.abort();
        res.destroy();
    };
    const deadline = setTimeout(expire, CONFIG.DELIVERY_TIMEOUT_MS);
    try {
        if (controller.signal.aborted || res.destroyed) return;
        res.setTimeout(CONFIG.DELIVERY_IDLE_TIMEOUT_MS, expire);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Disposition', `inline; filename="scanned_document.${extension}"`);
        res.statusCode = 200;
        res.setHeader('Content-Type', SCAN_MIME_TYPES[extension] || 'application/octet-stream');
        res.setHeader('Content-Length', size);

        // Supplying fd prevents reopening the path. Bound reads to the checked size.
        const stream = fs.createReadStream('', { fd: file, end: size - 1 });
        await pipeline(stream, res, { signal: controller.signal });
    } finally {
        clearTimeout(deadline);
        res.removeListener('timeout', expire);
        await file.close();
    }
}

function rejectBusyScan(res: http.ServerResponse, ctx: RequestContext): boolean {
    if (!activeScanAbort) return false;
    res.setHeader('Retry-After', '5');
    sendError(res, 409, 'SCAN_IN_PROGRESS', 'A scan is already in progress.', ctx);
    return true;
}

async function handleScan(req: http.IncomingMessage, res: http.ServerResponse, ctx: RequestContext): Promise<void> {
    if (rejectBusyScan(res, ctx)) return;
    if (!rateLimit(req, res, ctx, scanAttempts, CONFIG.MAX_SCAN_REQUESTS_PER_WINDOW)) return;

    let body: unknown;
    try {
        body = isJsonContentType(req.headers['content-type']) ? await readJsonBody(req) : undefined;
    } catch (error) {
        if (error instanceof HttpError) {
            sendError(res, error.status, error.code, error.message, ctx);
            return;
        }
        throw error;
    }

    const request = parseScanRequest(body);
    if ('error' in request) {
        sendError(res, 400, request.error.code, request.error.error, ctx);
        return;
    }

    // Other requests may have finished parsing first. Check and claim the
    // single slot synchronously, using its abort controller as the owner.
    if (res.destroyed || rejectBusyScan(res, ctx)) return;
    const abortController = new AbortController();
    activeScanAbort = abortController;
    const abortScan = () => abortController.abort();
    const onClose = () => {
        if (!res.writableFinished) abortScan();
    };
    req.once('aborted', abortScan);
    res.once('close', onClose);

    let finalFilePath: string | undefined;
    try {
        const engine = await getEngine();
        const ext = request.format === 'jpeg' ? 'jpg' : request.format;
        const directory = await createScanDirectory(ctx.scanRoot);
        finalFilePath = path.join(directory, `scan_${ctx.requestId}.${ext}`);
        if (abortController.signal.aborted) return;
        console.log(`Starting scan with ${engine.name}...`);
        await engine.scan(request, finalFilePath, abortController.signal);
        if (abortController.signal.aborted) return;
        await sendScanFile(res, finalFilePath, ext, abortController);
    } catch (error) {
        if (abortController.signal.aborted) return;
        const result = publicError(error, 'Scan failed');
        console.error(`[${ctx.requestId}] Scan error (${result.code}):`, getErrorMessage(error));
        if (result.status >= 500) {
            cachedEngine = null;
            deviceCache = null;
        }
        sendError(res, result.status, result.code, result.message, ctx);
    } finally {
        req.removeListener('aborted', abortScan);
        res.removeListener('close', onClose);
        if (abortController.signal.aborted && !res.destroyed) res.destroy();
        if (finalFilePath) {
            await removeScan(finalFilePath).catch(error => console.error('Scan cleanup error:', getErrorMessage(error)));
        }
        if (activeScanAbort === abortController) activeScanAbort = null;
    }
}

function applyCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = getOrigin(req);
    if (!origin) return;
    res.setHeader('Vary', 'Origin');
    if (isAllowedOrigin(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
}

function handlePreflight(req: http.IncomingMessage, res: http.ServerResponse, ctx: RequestContext): void {
    const origin = getOrigin(req);
    if (origin && !isAllowedOrigin(origin)) {
        sendError(res, 403, 'ORIGIN_NOT_ALLOWED', 'Origin is not allowed to access the local bridge', ctx);
        return;
    }
    if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', CORS_METHODS);
        res.setHeader('Access-Control-Allow-Headers', CORS_ALLOWED_HEADERS);
        res.setHeader('Access-Control-Max-Age', String(CORS_MAX_AGE_SECONDS));
    }
    res.writeHead(204);
    res.end();
}

function isAuthorized(req: http.IncomingMessage): boolean {
    if (!CONFIG.API_TOKEN) return true;

    const authorization = req.headers.authorization || '';
    const receivedToken = authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length)
        : '';
    const expected = Buffer.from(CONFIG.API_TOKEN);
    const received = Buffer.from(receivedToken);
    return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse, ctx: RequestContext): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();

    let url: URL;
    try {
        url = new URL(req.url || '/', 'http://localhost');
    } catch {
        sendError(res, 404, 'NOT_FOUND', 'Not found', ctx);
        return;
    }
    const pathname = url.pathname;

    if (method === 'OPTIONS') {
        handlePreflight(req, res, ctx);
        return;
    }

    if (pathname === '/health' || pathname === '/devices' || pathname === '/scan') {
        const origin = getOrigin(req);
        const site = req.headers['sec-fetch-site'];
        if (origin ? !isAllowedOrigin(origin) : site === 'cross-site') {
            sendError(res, 403, 'ORIGIN_NOT_ALLOWED', 'Origin is not allowed to access the local bridge', ctx);
            return;
        }
        if (!isAuthorized(req)) {
            sendError(res, 401, 'UNAUTHORIZED', 'A valid bridge token is required', ctx);
            return;
        }
        // Browsers can omit Origin on same-origin GETs. Match the destination
        // against the bridge itself before accepting that Fetch Metadata signal.
        if (pathname === '/devices' && !origin && !CONFIG.API_TOKEN &&
            !(site === 'same-origin' && localOrigins.has(`${scheme}://${req.headers.host}`))) {
            sendError(res, 403, 'ORIGIN_NOT_ALLOWED', 'Device discovery requires a trusted origin or bridge token', ctx);
            return;
        }
    }

    if (pathname === '/health' && (method === 'GET' || method === 'HEAD')) {
        await handleHealth(res);
        return;
    }
    if (pathname === '/devices' && (method === 'GET' || method === 'HEAD')) {
        if (!rateLimit(req, res, ctx, deviceAttempts, CONFIG.MAX_DEVICE_REQUESTS_PER_WINDOW,
            CONFIG.MAX_GLOBAL_DEVICE_REQUESTS_PER_WINDOW)) return;
        await handleDevices(url, res, ctx);
        return;
    }
    if (pathname === '/scan' && method === 'POST') {
        await handleScan(req, res, ctx);
        return;
    }
    if (method === 'GET' || method === 'HEAD') {
        if (pathname === '/example' || pathname.startsWith('/example/')) {
            await serveStatic(req, res, ctx, EXAMPLE_ROOT, pathname.slice('/example'.length));
            return;
        }
        if (pathname === '/dist/esm' || pathname.startsWith('/dist/esm/')) {
            await serveStatic(req, res, ctx, ESM_CLIENT_ROOT, pathname.slice('/dist/esm'.length));
            return;
        }
    }
    sendError(res, 404, 'NOT_FOUND', 'Not found', ctx);
}

function requestHandler(req: http.IncomingMessage, res: http.ServerResponse, scanRoot: string): void {
    const ctx: RequestContext = { requestId: crypto.randomUUID(), scanRoot };
    res.setHeader('X-Request-Id', ctx.requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
        'Content-Security-Policy',
        `default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; script-src 'self'; style-src 'self'; connect-src 'self'`
    );
    applyCorsHeaders(req, res);

    handleRequest(req, res, ctx).catch(error => {
        console.error('Unhandled bridge error:', getErrorMessage(error));
        sendError(res, 500, 'INTERNAL_ERROR', 'Internal bridge error', ctx);
    });
}

function createBridgeServer(): http.Server | https.Server {
    const server = createTransportServer((req, res) => requestHandler(req, res, scanRoot));
    const scanRoot = prepareScanRoot();
    server.headersTimeout = 15000;
    server.requestTimeout = 30000;
    // SANE may run two consecutive commands before a response can start.
    server.setTimeout(2 * CONFIG.SCAN_TIMEOUT_MS + 30000);
    return server;
}

const CLI_HELP = `Scan2Form Bridge v${CONFIG.VERSION}

Usage: scan2form-server [options]

Options:
  --help      Show this help text
  --version   Print the bridge version

Configuration is provided through environment variables:

  PORT=${CONFIG.PORT}                              Listen port
  HOST=${CONFIG.HOST}                        Bind address (keep on loopback)
  SCAN2FORM_ALLOWED_ORIGINS                Comma-separated browser origin allowlist
  SCAN2FORM_API_TOKEN                      Bearer token (required outside loopback)
  SCAN2FORM_TLS_CERT_FILE                  TLS certificate chain in PEM format
  SCAN2FORM_TLS_KEY_FILE                   TLS private key in PEM format
  TEMP_DIR                                 Private scan directory
  NAPS2_DRIVER                             NAPS2 driver (wia, twain, sane, escl, apple)

See the README for the full list of supported variables.`;

export { createBridgeServer };

if (require.main === module) {
    const args = process.argv.slice(2);
    if (args.includes('--help') || args.includes('-h')) {
        console.log(CLI_HELP);
        process.exit(0);
    }
    if (args.includes('--version') || args.includes('-v')) {
        console.log(CONFIG.VERSION);
        process.exit(0);
    }

    let server: http.Server | https.Server;
    try {
        server = createBridgeServer();
    } catch (error) {
        console.error('Unable to start Scan2Form:', getErrorMessage(error));
        process.exit(1);
    }
    server.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') {
            console.error(`Port ${CONFIG.PORT} is already in use. Stop the other process or set PORT to a different value.`);
        } else {
            console.error('Bridge server error:', getErrorMessage(error));
        }
        process.exit(1);
    });

    const bindHost = CONFIG.HOST.toLowerCase() === 'localhost' ? '127.0.0.1' : CONFIG.HOST;
    server.listen(CONFIG.PORT, bindHost, () => {
        console.log(`Scan2Form Bridge running at ${bridgeOrigin}`);
        console.log(`Open Example: ${bridgeOrigin}/example/index.html`);
        if (CONFIG.ALLOWED_ORIGINS.length > 0) console.log(`Allowed browser origins: ${CONFIG.ALLOWED_ORIGINS.join(', ')}`);
        if (CONFIG.API_TOKEN) console.log('API token authentication is enabled.');
    });

    let shuttingDown = false;
    const shutdown = (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\nReceived ${signal}. Shutting down...`);
        activeScanAbort?.abort();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), SHUTDOWN_FORCE_EXIT_MS).unref();
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
}
