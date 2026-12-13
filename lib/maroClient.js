'use strict';

const tls = require('node:tls');
const nodeTimers = require('node:timers');
const nodeTimersPromises = require('node:timers/promises');
const https = require('node:https');
const { SERVERNAME } = require('./constants');

/**
 * Error kinds:
 *  - unreachable: machine switched off or (not yet) ready (timeout, refused, 502/503/504 ...)
 *  - certificate: certificate does not match the pinned fingerprint (token was NOT sent)
 *  - auth:        token rejected (401)
 *  - busy:        machine busy (409)
 *  - request:     request rejected (400, 404, 405)
 *  - protocol:    unexpected answer (no JSON, other HTTP status)
 *  - stopped:     client was destroyed
 *  - superseded:  a newer command of the same kind replaced this one before it was sent
 *  - stale:       the command waited too long in the queue and was not sent
 *  - overload:    too many requests waiting, the request was not queued
 *
 * @typedef {'unreachable'|'certificate'|'auth'|'busy'|'request'|'protocol'|'stopped'|'superseded'|'stale'|'overload'} MaroErrorKind
 */

/** Error of a request to the machine, classified by kind */
class MaroError extends Error {
    /**
     * @param {string} message - Error text
     * @param {MaroErrorKind} kind - Error kind
     * @param {object} [extra] - Additional data
     */
    constructor(message, kind, extra) {
        super(message);
        this.name = 'MaroError';
        /** @type {MaroErrorKind} */
        this.kind = kind;
        /** @type {boolean} true for a short connection reset (GET is repeated once) */
        this.transient = false;
        Object.assign(this, extra || {});
    }
}

const UNREACHABLE_CODES = [
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EHOSTDOWN',
    'ETIMEDOUT',
    'ECONNRESET',
    'EPIPE',
    'EAI_AGAIN',
    'ENOTFOUND',
];
const TRANSIENT_CODES = ['ECONNRESET', 'EPIPE'];

/** Commands of the same kind replace each other while waiting and are dropped after 30 s in the queue */
const COMMAND_QUEUE_OPTS = {
    action: { key: 'action', maxWaitMs: 30000 },
    profile: { key: 'profile', maxWaitMs: 30000 },
};

/**
 * Converts a socket or other error into a MaroError
 *
 * @param {unknown} err - Original error (usually an Error with an optional code)
 * @returns {MaroError} Error with kind
 */
function toMaroError(err) {
    if (err instanceof MaroError) {
        return err;
    }
    const e = /** @type {{code?: string, message?: string} | null | undefined} */ (err);
    const code = (e && e.code) || undefined;
    const message = (e && e.message) || String(err);
    if ((code && UNREACHABLE_CODES.includes(code)) || /socket hang up/i.test(message)) {
        return new MaroError(code && !message.includes(code) ? `${code}: ${message}` : message, 'unreachable', {
            code,
            transient: (!!code && TRANSIENT_CODES.includes(code)) || /socket hang up/i.test(message),
        });
    }
    return new MaroError(message, 'protocol', { code });
}

/**
 * Normalizes a fingerprint to 64 upper-case hex characters (without separators).
 *
 * @param {unknown} fp - Fingerprint in any notation
 * @returns {string} Normalized fingerprint or '' if invalid
 */
function normalizeFingerprint(fp) {
    const hex = String(fp || '')
        .toUpperCase()
        .replace(/[^0-9A-F]/g, '');
    return hex.length === 64 ? hex : '';
}

/**
 * Formats a fingerprint as AA:BB:CC...
 *
 * @param {unknown} fp - Fingerprint in any notation
 * @returns {string} Formatted fingerprint or '' if invalid
 */
function formatFingerprint(fp) {
    const hex = normalizeFingerprint(fp);
    return hex ? (hex.match(/.{2}/g) || []).join(':') : '';
}

/**
 * Timer functions. The adapter passes its own (this.setTimeout, this.clearTimeout, this.delay),
 * which js-controller clears when the adapter stops.
 *
 * @typedef {object} Timers
 * @property {(cb: () => void, ms: number) => unknown} setTimeout - Starts a timer; returns a handle, or undefined if no timer could be started (adapter stopping)
 * @property {(handle: unknown) => void} clearTimeout - Stops a timer
 * @property {(ms: number) => Promise<void>} delay - Waits
 */

/**
 * Node.js timers. Only used when no adapter timers are passed (unit tests, use outside of an adapter).
 *
 * @type {Timers}
 */
const NODE_TIMERS = {
    setTimeout: (cb, ms) => nodeTimers.setTimeout(cb, ms),
    clearTimeout: handle => nodeTimers.clearTimeout(/** @type {NodeJS.Timeout} */ (handle)),
    delay: ms => nodeTimersPromises.setTimeout(ms).then(() => undefined),
};

/**
 * Certificate fields can hold several values (e.g. more than one CN).
 *
 * @param {string | string[] | undefined} v - Field value
 * @returns {string} Values separated by commas, '' if empty
 */
function joinField(v) {
    return Array.isArray(v) ? v.join(', ') : v || '';
}

/**
 * Runs requests to the machine strictly one after another and protects the machine from bursts:
 *  - at least `minGapMs` between the end of one request and the start of the next,
 *  - a pause of `coolDownMs` after a request failed because the machine was not reachable (it may still be busy),
 *  - jobs with the same `key` (commands) replace each other while waiting: only the newest is sent,
 *  - a job with `maxWaitMs` is dropped if it waited longer,
 *  - at most `maxLength` jobs wait; further jobs are refused.
 */
class RequestQueue {
    /**
     * @param {object} [opts] - Options
     * @param {number} [opts.minGapMs] - Minimum gap between two requests
     * @param {number} [opts.coolDownMs] - Pause after an "unreachable" failure
     * @param {number} [opts.maxLength] - Maximum number of waiting jobs
     * @param {() => number} [opts.now] - Clock
     * @param {Timers} [opts.timers] - Timer functions (default: Node.js timers)
     */
    constructor(opts = {}) {
        this.minGapMs = opts.minGapMs === undefined ? 500 : opts.minGapMs;
        this.coolDownMs = opts.coolDownMs === undefined ? 5000 : opts.coolDownMs;
        this.maxLength = opts.maxLength === undefined ? 10 : opts.maxLength;
        this.now = opts.now || Date.now;
        this.timers = opts.timers || NODE_TIMERS;
        /** @type {Array<{job: () => Promise<unknown>, resolve: (v: unknown) => void, reject: (e: Error) => void, enqueued: number, key?: string, maxWaitMs?: number}>} */
        this.items = [];
        this.running = false;
        this.lastEnd = 0;
        this.coolUntil = 0;
        /** a timer for the next job is running */
        this.waiting = false;
        /** @type {unknown} handle of that timer */
        this.timer = undefined;
        this.destroyed = false;
    }

    /** @returns {number} Number of waiting jobs (not counting the running one) */
    get length() {
        return this.items.length;
    }

    /**
     * @template T
     * @param {() => Promise<T>} job - Job to run
     * @param {{key?: string, maxWaitMs?: number}} [opts] - Coalescing key and maximum waiting time
     * @returns {Promise<T>} Result of the job
     */
    run(job, opts = {}) {
        return new Promise((resolve, reject) => {
            if (this.destroyed) {
                reject(new MaroError('Client stopped', 'stopped'));
                return;
            }
            if (opts.key) {
                for (const old of this.items.filter(it => it.key === opts.key)) {
                    this.items.splice(this.items.indexOf(old), 1);
                    old.reject(new MaroError('Replaced by a newer command', 'superseded'));
                }
            }
            if (this.items.length >= this.maxLength) {
                reject(new MaroError(`Too many requests waiting (${this.items.length}), request dropped`, 'overload'));
                return;
            }
            this.items.push({
                job,
                resolve: /** @type {(v: unknown) => void} */ (resolve),
                reject,
                enqueued: this.now(),
                key: opts.key,
                maxWaitMs: opts.maxWaitMs,
            });
            this._pump();
        });
    }

    /** Starts the next job when allowed */
    _pump() {
        if (this.running || this.waiting || this.destroyed || !this.items.length) {
            return;
        }
        const waitMs = Math.max(this.lastEnd + this.minGapMs, this.coolUntil) - this.now();
        if (waitMs > 0) {
            const handle = this.timers.setTimeout(() => {
                this.waiting = false;
                this.timer = undefined;
                this._pump();
            }, waitMs);
            if (handle === undefined) {
                // No timer possible (adapter stopping): the waiting jobs can never run
                this.destroy();
                return;
            }
            this.waiting = true;
            this.timer = handle;
            return;
        }
        const item = /** @type {NonNullable<ReturnType<typeof this.items.shift>>} */ (this.items.shift());
        if (item.maxWaitMs !== undefined && this.now() - item.enqueued > item.maxWaitMs) {
            item.reject(
                new MaroError(
                    `Not sent, waited ${Math.round((this.now() - item.enqueued) / 1000)} s in the queue`,
                    'stale',
                ),
            );
            this._pump();
            return;
        }
        this.running = true;
        Promise.resolve()
            .then(() => item.job())
            .then(
                val => item.resolve(val),
                err => {
                    if (err && err.kind === 'unreachable') {
                        this.coolUntil = this.now() + this.coolDownMs;
                    }
                    item.reject(err);
                },
            )
            .finally(() => {
                this.running = false;
                this.lastEnd = this.now();
                this._pump();
            });
    }

    /** Rejects all waiting jobs and stops the queue */
    destroy() {
        this.destroyed = true;
        if (this.waiting) {
            this.timers.clearTimeout(this.timer);
            this.waiting = false;
            this.timer = undefined;
        }
        for (const it of this.items.splice(0)) {
            it.reject(new MaroError('Client stopped', 'stopped'));
        }
    }
}

/**
 * Client for the local REST API of a MARO Model 1 (firmware 2.2+).
 * The TLS certificate is checked against a pinned SHA-256 fingerprint BEFORE the token is sent.
 */
class MaroClient {
    /**
     * @param {object} opts - Options
     * @param {string} opts.host - IP address or host name
     * @param {number} [opts.port] - Port (default 443)
     * @param {string} opts.token - API token
     * @param {string} opts.fingerprint - Expected SHA-256 fingerprint of the certificate
     * @param {number} [opts.timeoutMs] - Total timeout per request
     * @param {number} [opts.retryDelayMs] - Wait before repeating a GET after a short connection reset
     * @param {RequestQueue} [opts.queue] - Shared queue (all requests to one machine run one after another)
     * @param {(method: string, path: string, result: string, ms: number) => void} [opts.onTiming] - Called after each request
     * @param {Timers} [opts.timers] - Timer functions (default: Node.js timers)
     */
    constructor(opts) {
        this.host = String(opts.host || '').trim();
        this.port = opts.port || 443;
        this.token = String(opts.token || '');
        this.fingerprint = normalizeFingerprint(opts.fingerprint);
        this.timeoutMs = opts.timeoutMs || 8000;
        this.retryDelayMs = opts.retryDelayMs === undefined ? 250 : opts.retryDelayMs;
        this.timerFns = opts.timers || NODE_TIMERS;
        this.queue = opts.queue || new RequestQueue({ timers: this.timerFns });
        this.onTiming = opts.onTiming || (() => undefined);
        this.destroyed = false;
        /** @type {Set<import('node:tls').TLSSocket>} */
        this.sockets = new Set();
        /** @type {Set<unknown>} handles of running timers */
        this.timers = new Set();
        /** @type {() => void} */
        this._signalStop = () => undefined;
        /** Rejects with kind "stopped" when destroy() is called; ends waits that the adapter no longer completes */
        this.stopped = new Promise((_, reject) => {
            this._signalStop = () => reject(new MaroError('Client stopped', 'stopped'));
        });
        this.stopped.catch(() => undefined);
    }

    /**
     * Starts a timer and tracks it, so destroy() can stop it.
     *
     * @param {() => void} cb - Callback
     * @param {number} ms - Delay
     * @returns {unknown} Handle, or undefined if no timer could be started (adapter stopping)
     */
    _startTimer(cb, ms) {
        /** @type {unknown} */
        let handle = undefined;
        handle = this.timerFns.setTimeout(() => {
            this.timers.delete(handle);
            cb();
        }, ms);
        if (handle !== undefined) {
            this.timers.add(handle);
        }
        return handle;
    }

    /**
     * Stops a timer started with _startTimer.
     *
     * @param {unknown} handle - Handle (undefined is ignored)
     */
    _stopTimer(handle) {
        if (handle !== undefined) {
            this.timerFns.clearTimeout(handle);
            this.timers.delete(handle);
        }
    }

    /**
     * Waits; ends early with kind "stopped" if the client is destroyed meanwhile.
     *
     * @param {number} ms - Time to wait
     * @returns {Promise<void>} Resolves after the time
     */
    _delay(ms) {
        if (this.destroyed) {
            return Promise.reject(new MaroError('Client stopped', 'stopped'));
        }
        return Promise.race([this.timerFns.delay(ms), this.stopped]);
    }

    /** Stops all open connections; further requests fail with kind "stopped". */
    destroy() {
        this.destroyed = true;
        for (const s of this.sockets) {
            try {
                s.destroy();
            } catch {
                // already closed
            }
        }
        this.sockets.clear();
        for (const t of this.timers) {
            this.timerFns.clearTimeout(t);
        }
        this.timers.clear();
        this._signalStop();
    }

    /**
     * Opens a TLS connection and checks the certificate.
     *
     * @template T
     * @param {(socket: import('node:tls').TLSSocket, cert: import('node:tls').PeerCertificate, finish: (err: Error | null, val?: T) => void) => void} onSecure - Called after the handshake
     * @returns {Promise<T>} Result passed to finish
     */
    _connect(onSecure) {
        return new Promise((resolve, reject) => {
            if (this.destroyed) {
                reject(new MaroError('Client stopped', 'stopped'));
                return;
            }
            let settled = false;
            /** @type {unknown} */
            let timer = undefined;
            let socket;

            const finish = (err, val) => {
                if (settled) {
                    return;
                }
                settled = true;
                this._stopTimer(timer);
                if (socket) {
                    if (err) {
                        this.sockets.delete(socket);
                        try {
                            socket.destroy();
                        } catch {
                            // already closed
                        }
                    } else {
                        this._closeGracefully(socket);
                    }
                }
                if (err) {
                    reject(this.destroyed ? new MaroError('Client stopped', 'stopped') : toMaroError(err));
                } else {
                    resolve(val);
                }
            };

            try {
                socket = tls.connect({
                    host: this.host,
                    port: this.port,
                    servername: SERVERNAME,
                    minVersion: 'TLSv1.3',
                    // The MARO Root CA is not public: trust is established by the fingerprint check below.
                    rejectUnauthorized: false,
                });
            } catch (e) {
                finish(e);
                return;
            }
            this.sockets.add(socket);
            // Permanent listener: a late socket error must never stay unhandled.
            socket.on('error', e => finish(e));
            timer = this._startTimer(
                () => finish(new MaroError(`Timeout after ${this.timeoutMs} ms`, 'unreachable')),
                this.timeoutMs,
            );
            if (timer === undefined) {
                // No timer possible (adapter stopping): do not leave a connection without timeout
                finish(new MaroError('Client stopped', 'stopped'));
                return;
            }
            socket.once('secureConnect', () => {
                const s = socket;
                const cert = s.getPeerCertificate();
                onSecure(s, cert, finish);
            });
        });
    }

    /**
     * Closes a connection properly (TLS close_notify and TCP FIN) so the machine can free it.
     * If the machine does not close its side within 1 s, the connection is destroyed.
     *
     * @param {import('node:tls').TLSSocket} socket - Socket
     */
    _closeGracefully(socket) {
        const destroy = () => {
            this.sockets.delete(socket);
            try {
                socket.destroy();
            } catch {
                // already closed
            }
        };
        const t = this._startTimer(destroy, 1000);
        if (t === undefined) {
            // No timer possible (adapter stopping): close at once
            destroy();
            return;
        }
        socket.once('close', () => {
            this._stopTimer(t);
            this.sockets.delete(socket);
        });
        try {
            socket.end();
        } catch {
            this._stopTimer(t);
            destroy();
        }
    }

    /**
     * Reads the certificate of the machine. No token is sent.
     *
     * @returns {Promise<{fingerprint: string, subject: string, issuer: string, validFrom: string, validTo: string, altNames: string, matches: boolean}>} Certificate details
     */
    fetchCertificate() {
        return this.queue.run(() =>
            this._connect((socket, cert, finish) => {
                if (!cert || !cert.fingerprint256) {
                    finish(new MaroError('No certificate received', 'protocol'));
                    return;
                }
                const fp = formatFingerprint(cert.fingerprint256);
                finish(null, {
                    fingerprint: fp,
                    subject: joinField(cert.subject && cert.subject.CN),
                    issuer: joinField(cert.issuer && cert.issuer.CN),
                    validFrom: cert.valid_from || '',
                    validTo: cert.valid_to || '',
                    altNames: cert.subjectaltname || '',
                    matches: !!this.fingerprint && normalizeFingerprint(fp) === this.fingerprint,
                });
            }),
        );
    }

    /**
     * A single request: TLS handshake, fingerprint check, then send the token.
     *
     * @param {string} method - HTTP method
     * @param {string} path - Path
     * @param {object} [payload] - JSON body
     * @returns {Promise<Record<string, unknown>>} JSON object of the answer
     */
    _rawRequest(method, path, payload) {
        const t0 = Date.now();
        const report = result => {
            try {
                this.onTiming(method, path, result, Date.now() - t0);
            } catch {
                // logging must never break a request
            }
        };
        return this._connect((socket, cert, finish) => {
            const fp = cert && cert.fingerprint256 ? normalizeFingerprint(cert.fingerprint256) : '';
            if (!this.fingerprint || fp !== this.fingerprint) {
                finish(
                    new MaroError(
                        `Certificate mismatch, token NOT sent. Expected ${formatFingerprint(this.fingerprint) || '(none)'}, received ${formatFingerprint(fp) || '(none)'}`,
                        'certificate',
                        { received: formatFingerprint(fp) },
                    ),
                );
                return;
            }

            const body = payload ? JSON.stringify(payload) : null;
            const headers = {
                Authorization: `Bearer ${this.token}`,
                Accept: 'application/json',
                Connection: 'close',
            };
            if (body) {
                headers['Content-Type'] = 'application/json';
                headers['Content-Length'] = Buffer.byteLength(body);
            }

            let req;
            try {
                req = https.request(
                    {
                        host: this.host,
                        path,
                        method,
                        headers,
                        createConnection: () => socket, // use the already verified connection
                    },
                    res => {
                        let data = '';
                        res.setEncoding('utf8');
                        res.on('data', c => {
                            data += c;
                        });
                        res.on('error', e => finish(e));
                        res.on('end', () => finish(null, { code: res.statusCode || 0, data }));
                    },
                );
            } catch (e) {
                finish(e);
                return;
            }
            req.on('error', e => finish(e));
            if (body) {
                req.write(body);
            }
            req.end();
        }).then(
            ({ code, data }) => {
                report(`HTTP ${code}`);
                return parseAnswer(method, path, code, data);
            },
            err => {
                report(`failed (${err.kind || 'error'}: ${err.message})`);
                throw err;
            },
        );
    }

    /**
     * Queued request; a GET is repeated once after a short connection reset.
     *
     * @param {string} method - HTTP method
     * @param {string} path - Path
     * @param {object} [payload] - JSON body
     * @param {{key?: string, maxWaitMs?: number}} [queueOpts] - Options for the queue (commands)
     * @returns {Promise<Record<string, unknown>>} JSON object of the answer
     */
    request(method, path, payload, queueOpts) {
        return this.queue.run(async () => {
            try {
                return await this._rawRequest(method, path, payload);
            } catch (err) {
                const e = toMaroError(err);
                if (method === 'GET' && e.kind === 'unreachable' && e.transient && !this.destroyed) {
                    await this._delay(this.retryDelayMs);
                    return this._rawRequest(method, path, payload);
                }
                throw e;
            }
        }, queueOpts);
    }

    /** @returns {Promise<Record<string, unknown>>} {status} */
    getStatus() {
        return this.request('GET', '/api/status');
    }

    /**
     * @param {'preheat'|'sleep'} action - Action
     * @returns {Promise<Record<string, unknown>>} {status}
     */
    setAction(action) {
        return this.request('POST', '/api/action', { action }, COMMAND_QUEUE_OPTS.action);
    }

    /** @returns {Promise<Record<string, unknown>>} {active, profiles} */
    getProfiles() {
        return this.request('GET', '/api/profiles');
    }

    /**
     * @param {string} id - Profile id "roaster/coffee/profile"
     * @returns {Promise<Record<string, unknown>>} {active, profiles}
     */
    setProfile(id) {
        return this.request('POST', '/api/profiles', { active: id }, COMMAND_QUEUE_OPTS.profile);
    }
}

/**
 * Evaluates the HTTP answer.
 *
 * @param {string} method - HTTP method
 * @param {string} path - Path
 * @param {number} code - HTTP status
 * @param {string} data - Body
 * @returns {Record<string, unknown>} JSON object
 */
function parseAnswer(method, path, code, data) {
    // Reduce HTML error pages (e.g. 503 while shutting down) to their text
    const snippet = String(data || '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
    const withBody = txt => txt + (snippet ? `: ${snippet}` : '');
    if (code === 401) {
        throw new MaroError('Token rejected (401)', 'auth', { status: code });
    }
    if (code === 409) {
        throw new MaroError(withBody('Machine busy (409)'), 'busy', { status: code });
    }
    if (code === 400 || code === 404 || code === 405) {
        throw new MaroError(withBody(`Request rejected (${code}) for ${method} ${path}`), 'request', { status: code });
    }
    if (code === 502 || code === 503 || code === 504) {
        // Web server is running, the machine behind it is not (shutting down or starting)
        throw new MaroError(`HTTP ${code} (service unavailable)`, 'unreachable', { status: code });
    }
    if (code < 200 || code >= 300) {
        throw new MaroError(withBody(`HTTP ${code} for ${method} ${path}`), 'protocol', { status: code });
    }
    let json;
    try {
        json = JSON.parse(data);
    } catch {
        throw new MaroError(`Invalid answer (no JSON) for ${method} ${path}: ${snippet}`, 'protocol');
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new MaroError(`Unexpected answer (no JSON object) for ${method} ${path}`, 'protocol');
    }
    return json;
}

module.exports = {
    MaroClient,
    MaroError,
    RequestQueue,
    normalizeFingerprint,
    formatFingerprint,
};
