'use strict';

/**
 * Simulated MARO Model 1 for tests: HTTPS server with TLS 1.3 and the API endpoints
 * of the OpenAPI description (status, action, profiles).
 */

const https = require('node:https');
const crypto = require('node:crypto');
const selfsigned = require('selfsigned');

/**
 * @returns {Promise<{cert: string, key: string, fingerprint: string}>} Self-signed certificate
 */
async function makeCertificate() {
    const pems = await selfsigned.generate([{ name: 'commonName', value: 'MARO Model 1 REST API' }], {
        keySize: 2048,
        algorithm: 'sha256',
        days: 3650,
        extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: 'maro-api' }] }],
    });
    const fingerprint = new crypto.X509Certificate(pems.cert).fingerprint256;
    return { cert: pems.cert, key: pems.private, fingerprint };
}

class MaroSimulator {
    /**
     * @param {object} opts - Options
     * @param {string} opts.token - Valid token
     * @param {{cert: string, key: string}} opts.certificate - Certificate of the server
     */
    constructor(opts) {
        this.token = opts.token;
        this.certificate = opts.certificate;
        this.port = 0;
        /** @type {import('node:https').Server | null} */
        this.server = null;
        this.reset();
    }

    /** Restores the default behaviour */
    reset() {
        this.status = 'idle';
        this.active = '0/0/1';
        this.profiles = [
            { id: '0/0/1', name: 'Espresso', coffee: 'Blend A', roaster: 'Roaster X', mode: 'expert' },
            { id: '0/0/2', name: 'Lungo', coffee: 'Blend A', roaster: 'Roaster X', mode: 'explorer' },
        ];
        this.delayMs = 10;
        /** @type {number | null} HTTP status forced for all requests */
        this.forceStatus = null;
        this.busy = false;
        this.profilesBroken = false;
        this.authSeen = 0;
        this.requests = 0;
        this.concurrent = 0;
        this.maxConcurrent = 0;
        /** @type {Array<{method: string, url: string, body: string}>} */
        this.log = [];
        /** @type {number[]} arrival time of every request */
        this.arrivals = [];
        this.gracefulCloses = 0;
        this.resets = 0;
        this.connections = 0;
    }

    /** @returns {Promise<void>} Resolves when listening */
    start() {
        return new Promise((resolve, reject) => {
            const server = https.createServer(
                { cert: this.certificate.cert, key: this.certificate.key, minVersion: 'TLSv1.3' },
                (req, res) => void this.handle(req, res),
            );
            server.on('error', reject);
            server.on('secureConnection', sock => {
                this.connections++;
                sock.on('end', () => this.gracefulCloses++);
                sock.on('error', e => {
                    if (/** @type {any} */ (e).code === 'ECONNRESET') {
                        this.resets++;
                    }
                });
            });
            server.listen(this.port, '127.0.0.1', () => {
                const addr = server.address();
                this.port = addr && typeof addr === 'object' ? addr.port : 0;
                this.server = server;
                resolve();
            });
        });
    }

    /** @returns {Promise<void>} Resolves when closed (simulates switching off) */
    stop() {
        return new Promise(resolve => {
            if (!this.server) {
                resolve();
                return;
            }
            const s = this.server;
            this.server = null;
            s.closeAllConnections();
            s.close(() => resolve());
        });
    }

    /**
     * @param {import('node:http').IncomingMessage} req - Request
     * @param {import('node:http').ServerResponse} res - Response
     */
    async handle(req, res) {
        this.requests++;
        this.arrivals.push(Date.now());
        this.concurrent++;
        this.maxConcurrent = Math.max(this.maxConcurrent, this.concurrent);
        if (req.headers.authorization) {
            this.authSeen++;
        }
        let body = '';
        req.on('data', c => {
            body += c;
        });
        await new Promise(r => req.on('end', r));
        await new Promise(r => setTimeout(r, this.delayMs));
        this.concurrent--;
        this.log.push({ method: String(req.method), url: String(req.url), body });

        const send = (code, obj) => {
            res.writeHead(code, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(obj));
        };
        if (this.forceStatus === 503) {
            res.writeHead(503, { 'Content-Type': 'text/html' });
            res.end('<html><body><h1>503 Service Unavailable</h1></body></html>');
            return;
        }
        if (this.forceStatus) {
            send(this.forceStatus, { error: 'forced' });
            return;
        }
        if (req.headers.authorization !== `Bearer ${this.token}`) {
            send(401, { error: 'unauthorized' });
            return;
        }
        if (req.url === '/api/status' && req.method === 'GET') {
            send(200, { status: this.status });
            return;
        }
        if (req.url === '/api/profiles' && req.method === 'GET') {
            if (this.profilesBroken) {
                send(404, { error: 'not found' });
                return;
            }
            send(200, { active: this.active, profiles: this.profiles });
            return;
        }
        if (req.url === '/api/action' && req.method === 'POST') {
            if (this.busy) {
                send(409, { error: 'busy' });
                return;
            }
            let action;
            try {
                action = JSON.parse(body).action;
            } catch {
                send(400, { error: 'bad body' });
                return;
            }
            if (action === 'preheat') {
                this.status = 'preheated';
            } else if (action === 'sleep') {
                this.status = 'sleeping';
            } else {
                send(400, { error: 'bad action' });
                return;
            }
            send(200, { status: this.status });
            return;
        }
        if (req.url === '/api/profiles' && req.method === 'POST') {
            if (this.busy) {
                send(409, { error: 'busy' });
                return;
            }
            let id;
            try {
                id = JSON.parse(body).active;
            } catch {
                send(400, { error: 'bad body' });
                return;
            }
            if (!this.profiles.some(p => p.id === id)) {
                send(404, { error: 'unknown profile' });
                return;
            }
            this.active = id;
            send(200, { active: this.active, profiles: this.profiles });
            return;
        }
        send(404, { error: 'not found' });
    }
}

/**
 * Encrypts a value like js-controller does for encryptedNative (aes-192-cbc with the system secret).
 *
 * @param {string} key - System secret (48 hex characters)
 * @param {string} value - Plain value
 * @returns {string} Encrypted value
 */
function encryptLikeController(key, value) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-192-cbc', Buffer.from(key, 'hex'), iv);
    const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
    return `$/aes-192-cbc:${iv.toString('hex')}:${encrypted.toString('hex')}`;
}

module.exports = { MaroSimulator, makeCertificate, encryptLikeController };
