'use strict';

/**
 * Simulated MARO Model 1 for tests: HTTPS server with TLS 1.3 and the API endpoints of the OpenAPI
 * description. api "v1" behaves like firmware 2.2.1 (/api/v1/..., live updates as server-sent events, the
 * old paths answer 308), api "legacy" like firmware 2.2.0 (/api/status, /api/action, /api/profiles).
 * With `heaters` (default true) the status carries "machine" and the action set_cup_tray exists, like firmware
 * 2.2.2; without it the status is that of firmware 2.2.1.
 */

const https = require('node:https');
const net = require('node:net');
const crypto = require('node:crypto');
const selfsigned = require('selfsigned');

/**
 * @typedef {{cert: string, key: string, fingerprint: string}} Certificate
 */

/**
 * @returns {Promise<Certificate>} Test CA (like the MARO Root CA)
 */
async function makeCa() {
    const pems = await selfsigned.generate([{ name: 'commonName', value: 'Test Root CA' }], {
        keySize: 2048,
        algorithm: 'sha256',
        days: 3650,
        extensions: [
            { name: 'basicConstraints', cA: true, critical: true },
            { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
        ],
    });
    const fingerprint = new crypto.X509Certificate(pems.cert).fingerprint256;
    return { cert: pems.cert, key: pems.private, fingerprint };
}

/**
 * @param {Certificate} [ca] - Issuing CA (without: self-signed)
 * @param {string} [name] - Host name in the certificate (default maro-api)
 * @returns {Promise<Certificate>} Certificate of the machine
 */
async function makeCertificate(ca, name = 'maro-api') {
    const pems = await selfsigned.generate([{ name: 'commonName', value: 'MARO Model 1 REST API' }], {
        keySize: 2048,
        algorithm: 'sha256',
        days: 3650,
        extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: name }] }],
        ...(ca ? { ca: { cert: ca.cert, key: ca.key } } : {}),
    });
    const fingerprint = new crypto.X509Certificate(pems.cert).fingerprint256;
    return { cert: pems.cert, key: pems.private, fingerprint };
}

class MaroSimulator {
    /**
     * @param {object} opts - Options
     * @param {string} opts.token - Valid token
     * @param {{cert: string, key: string}} opts.certificate - Certificate of the server
     * @param {'v1'|'legacy'} [opts.api] - Firmware behaviour (default v1)
     * @param {boolean} [opts.heaters] - Firmware 2.2.2: heaters in the status, set_cup_tray (default true)
     */
    constructor(opts) {
        this.token = opts.token;
        this.certificate = opts.certificate;
        this.initialApi = opts.api || 'v1';
        this.initialHeaters = opts.heaters !== false;
        this.port = 0;
        /** @type {{server: import('node:net').Server, sockets: Set<import('node:net').Socket>} | null} machine left the network */
        this.hole = null;
        /** @type {import('node:https').Server | null} */
        this.server = null;
        /** @type {Set<import('node:http').ServerResponse>} open event streams */
        this.streams = new Set();
        /** @type {string} */
        this._status = 'idle';
        /** @type {NodeJS.Timeout | undefined} */
        this.keepAliveTimer = undefined;
        this.reset();
    }

    /** Restores the default behaviour */
    reset() {
        this.closeStreams();
        /** @type {'v1'|'legacy'} */
        this.api = this.initialApi;
        /** firmware 2.2.2: heaters in the status, set_cup_tray */
        this.heaters = this.initialHeaters;
        /** stored cup tray target (°C, 0 = off); reported as null while the machine cannot heat it */
        this.cupTray = 0;
        /** @type {number[]} temperatures received with set_cup_tray */
        this.cupTrayRequests = [];
        this.status = 'idle';
        /** @type {string | null} */
        this.update = null;
        this.info = { id: 'MM1-EG-0-0001', model: 'mm1', app_version: 'v2.2.1', os_version: 'v2.2.1', api_version: 1 };
        this.active = '0/0/1';
        this.profiles = [
            { id: '0/0/1', name: 'Espresso', coffee: 'Blend A', roaster: 'Roaster X', mode: 'expert' },
            { id: '0/0/2', name: 'Lungo', coffee: 'Blend A', roaster: 'Roaster X', mode: 'explorer' },
        ];
        this.delayMs = 10;
        /** @type {number | null} HTTP status forced for all requests */
        this.forceStatus = null;
        /** @type {number | null} HTTP status for the event stream only */
        this.eventsStatus = null;
        /** event streams are accepted but send nothing (dead stream) */
        this.silentStreams = false;
        this.busy = false;
        this.profilesBroken = false;
        this.authSeen = 0;
        this.requests = 0;
        this.streamRequests = 0;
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
    async stop() {
        if (this.hole) {
            const { server, sockets } = this.hole;
            this.hole = null;
            for (const sock of sockets) {
                sock.destroy();
            }
            await new Promise(r => server.close(() => r(undefined)));
        }
        return this.stopServer();
    }

    /** @returns {Promise<void>} Resolves when the HTTPS server is closed */
    stopServer() {
        return new Promise(resolve => {
            this.closeStreams();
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
     * Switching off at the power switch, as seen with firmware 2.2.1: the API stops first (open streams end,
     * every request is answered with 503), then the machine leaves the network. Leaving the network is
     * simulated by a server that accepts connections but never answers (the client runs into its timeout).
     *
     * @param {number} [apiStopMs] - How long the API answers 503 before the machine leaves the network
     */
    async powerOff(apiStopMs = 1500) {
        this.forceStatus = 503;
        this.closeStreams();
        await new Promise(r => setTimeout(r, apiStopMs));
        await this.leaveNetwork();
    }

    /** The machine leaves the network without stopping its API before (e.g. WLAN dropout) */
    async leaveNetwork() {
        await this.stop();
        await new Promise((resolve, reject) => {
            /** @type {Set<import('node:net').Socket>} */
            const sockets = new Set();
            const hole = net.createServer(sock => {
                sockets.add(sock);
                sock.on('close', () => sockets.delete(sock));
                sock.on('error', () => undefined);
            });
            hole.on('error', reject);
            hole.listen(this.port, '127.0.0.1', () => {
                this.hole = { server: hole, sockets };
                resolve(undefined);
            });
        });
    }

    /**
     * The machine is back in the network (switched on, or end of a WLAN dropout).
     *
     * @param {string} [status] - Status after the start
     */
    async backInNetwork(status = 'sleeping') {
        if (this.hole) {
            const { server, sockets } = this.hole;
            this.hole = null;
            for (const sock of sockets) {
                sock.destroy();
            }
            await new Promise(r => server.close(() => r(undefined)));
        }
        this.forceStatus = null;
        this._status = status;
        await this.start();
    }

    /** Ends all open event streams (e.g. network dropout) */
    closeStreams() {
        for (const res of this.streams || []) {
            try {
                res.destroy();
            } catch {
                // already closed
            }
        }
        if (this.streams) {
            this.streams.clear();
        }
    }

    /**
     * Sends the machine's keep-alive (the status) on every open stream every `ms`.
     *
     * @param {number} ms - Interval (0 = off)
     */
    keepAlive(ms) {
        if (this.keepAliveTimer) {
            clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = undefined;
        }
        if (ms > 0) {
            this.keepAliveTimer = setInterval(() => this.sendStatus(), ms);
            this.keepAliveTimer.unref();
        }
    }

    /**
     * @param {string} event - Event name
     * @param {unknown} data - Data (sent as JSON)
     */
    broadcast(event, data) {
        if (this.silentStreams) {
            return;
        }
        for (const res of this.streams) {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        }
    }

    /** @returns {Record<string, unknown>} Status object as the API sends it */
    statusBody() {
        if (this.api !== 'v1') {
            return { status: this.status };
        }
        if (!this.heaters) {
            return { status: this.status, update: this.update };
        }
        const cannotHeat = ['sleeping', 'circulating', 'brewing', 'steaming', 'shutting_down'].includes(this.status);
        return {
            status: this.status,
            update: this.update,
            machine: {
                heater: {
                    cup_tray_target: cannotHeat ? null : this.cupTray,
                    preheat_percent: this.status === 'preheating' ? 40 : null,
                },
                active_profile: this.active,
            },
        };
    }

    /** Sends the status on all streams */
    sendStatus() {
        this.broadcast('status', this.statusBody());
    }

    /**
     * Sets the firmware update phase; like the machine, the change is reported on the open streams.
     *
     * @param {string | null} phase - downloading, ready, installing or null
     */
    setUpdate(phase) {
        this.update = phase;
        this.sendStatus();
    }

    /** Sends the profiles on all streams */
    sendProfiles() {
        this.broadcast('profiles', { active: this.active, profiles: this.profiles });
    }

    /** @returns {string} Status of the machine */
    get status() {
        return this._status;
    }

    /**
     * Changes the status; like the machine, every change is reported on the open streams.
     *
     * @param {string} status - New status
     */
    set status(status) {
        const changed = status !== this._status;
        this._status = status;
        if (changed && this.streams) {
            this.sendStatus();
        }
    }

    /**
     * @param {import('node:http').IncomingMessage} req - Request
     * @param {import('node:http').ServerResponse} res - Response
     */
    async handle(req, res) {
        const url = String(req.url);
        const isStream = this.api === 'v1' && url === '/api/v1/events';
        this.requests++;
        this.arrivals.push(Date.now());
        if (!isStream) {
            this.concurrent++;
            this.maxConcurrent = Math.max(this.maxConcurrent, this.concurrent);
        }
        if (req.headers.authorization) {
            this.authSeen++;
        }
        let body = '';
        req.on('data', c => {
            body += c;
        });
        await new Promise(r => req.on('end', r));
        await new Promise(r => setTimeout(r, this.delayMs));
        if (!isStream) {
            this.concurrent--;
        }
        this.log.push({ method: String(req.method), url, body });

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
        // firmware 2.2.1: the old paths are moved without authentication
        if (this.api === 'v1' && /^\/api\/(status|action|profiles)$/.test(url)) {
            res.writeHead(308, { Location: url.replace('/api/', '/api/v1/'), 'Content-Length': '0' });
            res.end();
            return;
        }
        if (req.headers.authorization !== `Bearer ${this.token}`) {
            send(401, { error: 'unauthorized' });
            return;
        }
        const base = this.api === 'v1' ? '/api/v1' : '/api';
        if (!url.startsWith(`${base}/`)) {
            send(404, { error: 'not found' });
            return;
        }
        const path = url.slice(base.length + 1);

        if (this.api === 'v1' && path === 'info' && req.method === 'GET') {
            send(200, this.info);
            return;
        }
        if (this.api === 'v1' && path === 'events' && req.method === 'GET') {
            this.streamRequests++;
            if (this.eventsStatus) {
                send(this.eventsStatus, { error: 'forced' });
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
            res.flushHeaders();
            this.streams.add(res);
            res.on('close', () => this.streams.delete(res));
            if (!this.silentStreams) {
                res.write(`event: status\ndata: ${JSON.stringify(this.statusBody())}\n\n`);
                res.write(
                    `event: profiles\ndata: ${JSON.stringify({ active: this.active, profiles: this.profiles })}\n\n`,
                );
            }
            return;
        }
        if (path === 'status' && req.method === 'GET') {
            send(200, this.statusBody());
            return;
        }
        if (path === 'profiles' && req.method === 'GET') {
            if (this.profilesBroken) {
                send(404, { error: 'not found' });
                return;
            }
            send(200, { active: this.active, profiles: this.profiles });
            return;
        }
        if (path === 'action' && req.method === 'POST') {
            if (this.busy) {
                send(409, { error: 'busy' });
                return;
            }
            let action;
            let data;
            try {
                ({ action, data } = JSON.parse(body));
            } catch {
                send(400, { error: 'bad body' });
                return;
            }
            if (action === 'preheat') {
                this.status = 'preheated';
            } else if (action === 'sleep') {
                this.status = 'sleeping';
            } else if (action === 'set_cup_tray' && this.api === 'v1' && this.heaters) {
                const t = data && typeof data === 'object' ? Number(data.temperature) : NaN;
                if (!Number.isFinite(t) || t > 55) {
                    send(400, { error: 'implausible parameter' });
                    return;
                }
                this.cupTrayRequests.push(t);
                this.cupTray = t <= 30 ? 0 : Math.round(t);
                this.sendStatus();
            } else {
                send(400, { error: 'bad action' });
                return;
            }
            send(200, this.statusBody());
            return;
        }
        if (path === 'profiles' && req.method === 'POST') {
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
            this.sendProfiles();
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

module.exports = { MaroSimulator, makeCa, makeCertificate, encryptLikeController };
