import fs from 'fs';
import http from 'http';
import https from 'https';
import { CONFIG } from './config';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function createTransportServer(handler: http.RequestListener): http.Server | https.Server {
    const { HOST, API_TOKEN, TLS_CERT_FILE, TLS_KEY_FILE } = CONFIG;
    const loopback = ['127.0.0.1', '::1', 'localhost'].includes(HOST.toLowerCase());
    if (!loopback && !API_TOKEN) {
        throw new Error('SCAN2FORM_API_TOKEN is required when HOST is not loopback');
    }
    if ((!loopback || TLS_CERT_FILE || TLS_KEY_FILE) && !(TLS_CERT_FILE && TLS_KEY_FILE)) {
        throw new Error('TLS certificate and key must be configured together and are required outside loopback');
    }

    const server = TLS_CERT_FILE
        ? https.createServer({ cert: fs.readFileSync(TLS_CERT_FILE), key: fs.readFileSync(TLS_KEY_FILE) }, handler)
        : http.createServer(handler);

    if (loopback) {
        // Also enforce the exception when a caller supplies its own listen() address.
        server.on('connection', socket => {
            if (!LOOPBACK_ADDRESSES.has(socket.localAddress || '') || !LOOPBACK_ADDRESSES.has(socket.remoteAddress || '')) {
                socket.destroy();
            }
        });
    }
    return server;
}
