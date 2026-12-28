'use strict';

const tls = require('node:tls');
const nodeTimers = require('node:timers');
const nodeTimersPromises = require('node:timers/promises');
const https = require('node:https');
const { SERVERNAME, MARO_ROOT_CA, API_BASE } = require('./constants');
const { EventStreamParser } = require('./sseParser');

/**
 * Error kinds:
 *  - unreachable: machine switched off or (not yet) ready (timeout, refused, 502/503/504 ...)
 *  - certificate: certificate not issued by the MARO Root CA and not the custom fingerprint (token was NOT sent)
 *  - auth:        token rejected (401)
 *  - busy:        machine busy (409)
 *  - request:     request rejected (400, 404, 405)
 *  - moved:       the machine answers with a redirect (308): newer firmware with versioned paths
 *  - protocol:    unexpected answer (no JSON, other HTTP status)
 *  - stopped:     client was destroyed
 *  - superseded:  a newer command of the same kind replaced this one before it was sent
 *  - stale:       the command waited too long in the queue and was not sent
 *  - overload:    too many requests waiting, the request was not queued
 *  - blocked:     a command was not sent because the adapter forbids commands at the moment (firmware update)
 *
 * @typedef {'unreachable'|'certificate'|'auth'|'busy'|'request'|'moved'|'protocol'|'stopped'|'superseded'|'stale'|'overload'|'blocked'} MaroErrorKind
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
        /** @type {number | undefined} HTTP status of the answer */
        this.status = undefined;
        /** @type {string | undefined} target of a redirect (kind "moved") */
        this.location = undefined;
        /** @type {string | undefined} fingerprint of the rejected certificate (kind "certificate") */
        this.received = undefined;
        /** @type {string | undefined} why the certificate was not verified (kind "certificate") */
        this.reason = undefined;
        /** @type {string | undefined} system error code */
        this.code = undefined;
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
    cupTray: { key: 'cupTray', maxWaitMs: 30000 },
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
 * Result of the certificate check of a connection.
 *
 * @typedef {object} Trust
 * @property {boolean} trusted - The token may be sent
 * @property {'rootCa'|'custom'|null} via - Why: issued by the MARO Root CA, or the custom fingerprint of the user
 * @property {string} fingerprint - SHA-256 fingerprint of the certificate (AA:BB:...), '' if none
 * @property {string} reason - Why the certificate is not issued by the root CA ('' if it is)
 */

/**
 * Handlers of an event stream.
 *
 * @typedef {object} StreamHandlers
 * @property {() => void} [onOpen] - The machine accepted the stream (HTTP 200)
 * @property {(ev: import('./sseParser').ServerSentEvent) => void} onEvent - An event
 * @property {(err: MaroError) => void} onEnd - The stream ended (always called exactly once, unless closed by close())
 */

/**
 * Client for the local REST API of a MARO Model 1 (firmware 2.2+).
 * The TLS certificate is checked BEFORE the token is sent: it must be issued by the MARO Root CA for the
 * name "maro-api" (as MARO recommends), or match a fingerprint the user adopted explicitly.
 */
class MaroClient {
    /**
     * @param {object} opts - Options
     * @param {string} opts.host - IP address or host name
     * @param {number} [opts.port] - Port (default 443)
     * @param {string} opts.token - API token
     * @param {string} [opts.fingerprint] - Custom SHA-256 fingerprint adopted by the user ('' = only the root CA)
     * @param {string} [opts.ca] - Trusted CA certificate (PEM, default: MARO Root CA)
     * @param {'v1'|'legacy'} [opts.api] - API version (default v1)
     * @param {number} [opts.timeoutMs] - Total timeout per request
     * @param {number} [opts.streamReadTimeoutMs] - An event stream without data for this long is regarded as dead
     * @param {number} [opts.retryDelayMs] - Wait before repeating a GET after a short connection reset
     * @param {RequestQueue} [opts.queue] - Shared queue (all requests to one machine run one after another)
     * @param {(method: string, path: string, result: string, ms: number) => void} [opts.onTiming] - Called after each request
     * @param {() => string | null} [opts.commandGate] - Asked right before a command leaves the queue: a reason
     *   means the command is not sent (kind "blocked")
     * @param {Timers} [opts.timers] - Timer functions (default: Node.js timers)
     */
    constructor(opts) {
        this.host = String(opts.host || '').trim();
        this.port = opts.port || 443;
        this.token = String(opts.token || '');
        this.fingerprint = normalizeFingerprint(opts.fingerprint);
        this.ca = opts.ca || MARO_ROOT_CA;
        /** @type {'v1'|'legacy'} */
        this.api = opts.api === 'legacy' ? 'legacy' : 'v1';
        this.timeoutMs = opts.timeoutMs || 10000;
        this.streamReadTimeoutMs = opts.streamReadTimeoutMs || 150000;
        /** @type {'rootCa'|'custom'|null} why the certificate of the last trusted connection was accepted */
        this.lastTrustVia = null;
        this.retryDelayMs = opts.retryDelayMs === undefined ? 250 : opts.retryDelayMs;
        this.timerFns = opts.timers || NODE_TIMERS;
        this.queue = opts.queue || new RequestQueue({ timers: this.timerFns });
        this.onTiming = opts.onTiming || (() => undefined);
        this.commandGate = opts.commandGate || (() => null);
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

    /** @param {'v1'|'legacy'} api - API version used for the next requests */
    setApi(api) {
        this.api = api === 'legacy' ? 'legacy' : 'v1';
    }

    /**
     * @param {string} name - Endpoint (status, action, profiles, info, events)
     * @returns {string} Path for the current API version
     */
    path(name) {
        return `${API_BASE[this.api]}/${name}`;
    }

    /**
     * Options of a TLS connection: the chain is verified against the trusted CA for the name "maro-api",
     * the result is evaluated by trustOf() before anything is sent.
     *
     * @returns {import('node:tls').ConnectionOptions} Options
     */
    _tlsOptions() {
        return {
            host: this.host,
            port: this.port,
            servername: SERVERNAME,
            minVersion: 'TLSv1.3',
            ca: this.ca,
            // Not rejected here: trustOf() decides, so a custom fingerprint can be accepted and the dialog can
            // show an untrusted certificate. Nothing is sent before trustOf() returned trusted.
            rejectUnauthorized: false,
        };
    }

    /**
     * Evaluates the certificate check of a connection.
     *
     * @param {import('node:tls').TLSSocket} socket - Connected socket
     * @param {import('node:tls').PeerCertificate} cert - Certificate of the machine
     * @returns {Trust} Result
     */
    trustOf(socket, cert) {
        const fingerprint = cert && cert.fingerprint256 ? formatFingerprint(cert.fingerprint256) : '';
        const reason = socket.authorized ? '' : String(socket.authorizationError || 'not verified');
        if (socket.authorized) {
            this.lastTrustVia = 'rootCa';
            return { trusted: true, via: 'rootCa', fingerprint, reason };
        }
        if (this.fingerprint && fingerprint && normalizeFingerprint(fingerprint) === this.fingerprint) {
            this.lastTrustVia = 'custom';
            return { trusted: true, via: 'custom', fingerprint, reason };
        }
        return { trusted: false, via: null, fingerprint, reason };
    }

    /**
     * @param {Trust} trust - Failed check
     * @returns {MaroError} Error of kind "certificate"
     */
    certificateError(trust) {
        return new MaroError(
            `Certificate not trusted, token NOT sent: not issued by the MARO Root CA for "${SERVERNAME}" (${trust.reason})` +
                `${this.fingerprint ? ` and not the custom fingerprint ${formatFingerprint(this.fingerprint)}` : ''}, received ${trust.fingerprint || '(none)'}`,
            'certificate',
            { received: trust.fingerprint, reason: trust.reason },
        );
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
                socket = tls.connect(this._tlsOptions());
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
     * @returns {Promise<{fingerprint: string, subject: string, issuer: string, validFrom: string, validTo: string, altNames: string, rootCa: boolean, reason: string, matches: boolean}>} Certificate details; rootCa = issued by the MARO Root CA, matches = equals the custom fingerprint
     */
    fetchCertificate() {
        return this.queue.run(() =>
            this._connect((socket, cert, finish) => {
                if (!cert || !cert.fingerprint256) {
                    finish(new MaroError('No certificate received', 'protocol'));
                    return;
                }
                const trust = this.trustOf(socket, cert);
                finish(null, {
                    fingerprint: trust.fingerprint,
                    subject: joinField(cert.subject && cert.subject.CN),
                    issuer: joinField(cert.issuer && cert.issuer.CN),
                    validFrom: cert.valid_from || '',
                    validTo: cert.valid_to || '',
                    altNames: cert.subjectaltname || '',
                    rootCa: trust.via === 'rootCa',
                    reason: trust.reason,
                    matches: !!this.fingerprint && normalizeFingerprint(trust.fingerprint) === this.fingerprint,
                });
            }),
        );
    }

    /**
     * A single request: TLS handshake, certificate check, then send the token.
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
            const trust = this.trustOf(socket, cert);
            if (!trust.trusted) {
                finish(this.certificateError(trust));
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
                        res.on('end', () =>
                            finish(null, { code: res.statusCode || 0, data, location: res.headers.location || '' }),
                        );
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
            ({ code, data, location }) => {
                report(`HTTP ${code}`);
                return parseAnswer(method, path, code, data, location);
            },
            err => {
                report(`failed (${err.kind || 'error'}: ${err.message})`);
                throw err;
            },
        );
    }

    /**
     * Queued request; a GET is repeated once after a short connection reset. A command (with a queue key) is
     * not sent while `commandGate` gives a reason.
     *
     * @param {string} method - HTTP method
     * @param {string} path - Path
     * @param {object} [payload] - JSON body
     * @param {{key?: string, maxWaitMs?: number}} [queueOpts] - Options for the queue (commands)
     * @returns {Promise<Record<string, unknown>>} JSON object of the answer
     */
    request(method, path, payload, queueOpts) {
        return this.queue.run(async () => {
            if (queueOpts && queueOpts.key) {
                // checked again right before sending: the situation may have changed while the command waited
                const reason = this.commandGate();
                if (reason) {
                    throw new MaroError(`Not sent: ${reason}`, 'blocked');
                }
            }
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

    /** @returns {Promise<Record<string, unknown>>} {status, update, machine} (update with API v1, machine from firmware 2.2.2) */
    getStatus() {
        return this.request('GET', this.path('status'));
    }

    /** @returns {Promise<Record<string, unknown>>} {id, model, app_version, os_version, api_version} (API v1 only) */
    getInfo() {
        return this.request('GET', `${API_BASE.v1}/info`);
    }

    /**
     * Finds out which API the machine serves: /api/v1/info exists from firmware 2.2.1 on;
     * firmware 2.2.0 answers 404 (unknown path). Sets the API version of this client.
     *
     * @returns {Promise<{api: 'v1'|'legacy', info: Record<string, unknown> | null}>} API version and machine info
     */
    async detectApi() {
        try {
            const info = await this.getInfo();
            this.setApi('v1');
            return { api: 'v1', info };
        } catch (err) {
            if (err instanceof MaroError && err.kind === 'request' && err.status === 404) {
                this.setApi('legacy');
                return { api: 'legacy', info: null };
            }
            throw err;
        }
    }

    /**
     * @param {'preheat'|'sleep'} action - Action
     * @returns {Promise<Record<string, unknown>>} {status}
     */
    setAction(action) {
        return this.request('POST', this.path('action'), { action }, COMMAND_QUEUE_OPTS.action);
    }

    /**
     * Sets the cup tray heating (firmware 2.2.2 or newer). A value sent while the machine sleeps is used once it
     * is woken up. Own queue key: it neither replaces nor is replaced by preheat or sleep.
     *
     * @param {number} temperature - Target temperature in °C, 0 = off
     * @returns {Promise<Record<string, unknown>>} {status, update, machine}
     */
    setCupTray(temperature) {
        return this.request(
            'POST',
            this.path('action'),
            { action: 'set_cup_tray', data: { temperature } },
            COMMAND_QUEUE_OPTS.cupTray,
        );
    }

    /** @returns {Promise<Record<string, unknown>>} {active, profiles} */
    getProfiles() {
        return this.request('GET', this.path('profiles'));
    }

    /**
     * @param {string} id - Profile id "roaster/coffee/profile"
     * @returns {Promise<Record<string, unknown>>} {active, profiles}
     */
    setProfile(id) {
        return this.request('POST', this.path('profiles'), { active: id }, COMMAND_QUEUE_OPTS.profile);
    }

    /**
     * Opens the event stream of API v1 (server-sent events: status and profiles, at connect and whenever they
     * change, the status again every 60 s as keep-alive). Not queued: one stream runs beside the requests,
     * which still run one after another. The certificate is checked before the token is sent.
     * Until the answer arrives the request timeout applies, then the stream is regarded as dead after
     * streamReadTimeoutMs without data.
     *
     * @param {StreamHandlers} handlers - Handlers
     * @returns {{close: () => void}} Handle; after close() no handler is called any more
     */
    openEventStream(handlers) {
        const path = `${API_BASE.v1}/events`;
        const t0 = Date.now();
        let ended = false;
        let closed = false;
        /** @type {import('node:tls').TLSSocket | undefined} */
        let socket = undefined;
        /** @type {unknown} */
        let timer = undefined;
        const stopTimer = () => {
            this._stopTimer(timer);
            timer = undefined;
        };
        /** @param {unknown} err - Reason */
        const end = err => {
            if (ended) {
                return;
            }
            ended = true;
            stopTimer();
            if (socket) {
                this.sockets.delete(socket);
                try {
                    socket.destroy();
                } catch {
                    // already closed
                }
            }
            if (!closed) {
                const e = this.destroyed ? new MaroError('Client stopped', 'stopped') : toMaroError(err);
                try {
                    handlers.onEnd(e);
                } catch {
                    // an error of the handler must not break the client
                }
            }
        };
        /**
         * @param {number} ms - Time
         * @param {string} what - Text of the timeout error
         */
        const arm = (ms, what) => {
            stopTimer();
            timer = this._startTimer(() => end(new MaroError(what, 'unreachable')), ms);
            if (timer === undefined) {
                // no timer possible (adapter stopping): do not keep a connection without watchdog
                end(new MaroError('Client stopped', 'stopped'));
            }
        };
        const handle = {
            close: () => {
                closed = true;
                end(new MaroError('Event stream closed', 'stopped'));
            },
        };
        if (this.destroyed) {
            void Promise.resolve().then(() => end(new MaroError('Client stopped', 'stopped')));
            return handle;
        }
        try {
            socket = tls.connect(this._tlsOptions());
        } catch (e) {
            void Promise.resolve().then(() => end(e));
            return handle;
        }
        this.sockets.add(socket);
        // Permanent listener: a late socket error must never stay unhandled.
        socket.on('error', e => end(e));
        arm(this.timeoutMs, `Timeout after ${this.timeoutMs} ms (event stream)`);
        socket.once('secureConnect', () => {
            const s = /** @type {import('node:tls').TLSSocket} */ (socket);
            const trust = this.trustOf(s, s.getPeerCertificate());
            if (!trust.trusted) {
                end(this.certificateError(trust));
                return;
            }
            let req;
            try {
                req = https.request(
                    {
                        host: this.host,
                        path,
                        method: 'GET',
                        headers: {
                            Authorization: `Bearer ${this.token}`,
                            Accept: 'text/event-stream',
                            'Cache-Control': 'no-cache',
                        },
                        createConnection: () => s, // use the already verified connection
                    },
                    res => {
                        const code = res.statusCode || 0;
                        try {
                            this.onTiming(
                                'GET',
                                path,
                                `HTTP ${code}${code === 200 ? ' (event stream opened)' : ''}`,
                                Date.now() - t0,
                            );
                        } catch {
                            // logging must never break the stream
                        }
                        if (code !== 200) {
                            let data = '';
                            res.setEncoding('utf8');
                            res.on('data', c => {
                                if (data.length < 2000) {
                                    data += c;
                                }
                            });
                            res.on('error', e => end(e));
                            res.on('end', () => {
                                try {
                                    parseAnswer('GET', path, code, data, res.headers.location || '');
                                    end(
                                        new MaroError(`Unexpected answer ${code} for GET ${path}`, 'protocol', {
                                            status: code,
                                        }),
                                    );
                                } catch (e) {
                                    end(e);
                                }
                            });
                            return;
                        }
                        const parser = new EventStreamParser();
                        const watchdog = `No data for ${Math.round(this.streamReadTimeoutMs / 1000)} s (event stream)`;
                        arm(this.streamReadTimeoutMs, watchdog);
                        if (ended) {
                            return;
                        }
                        try {
                            if (handlers.onOpen) {
                                handlers.onOpen();
                            }
                        } catch {
                            // an error of the handler must not break the stream
                        }
                        res.on('data', chunk => {
                            if (ended) {
                                return;
                            }
                            arm(this.streamReadTimeoutMs, watchdog);
                            for (const ev of parser.feed(chunk)) {
                                if (ended) {
                                    return;
                                }
                                try {
                                    handlers.onEvent(ev);
                                } catch {
                                    // an error of the handler must not break the stream
                                }
                            }
                        });
                        res.on('error', e => end(e));
                        res.on('end', () => end(new MaroError('Event stream closed by the machine', 'unreachable')));
                        res.on('close', () => end(new MaroError('Event stream closed', 'unreachable')));
                    },
                );
            } catch (e) {
                end(e);
                return;
            }
            req.on('error', e => end(e));
            req.end();
        });
        return handle;
    }
}

/**
 * Evaluates the HTTP answer.
 *
 * @param {string} method - HTTP method
 * @param {string} path - Path
 * @param {number} code - HTTP status
 * @param {string} data - Body
 * @param {string} [location] - Location header of a redirect
 * @returns {Record<string, unknown>} JSON object
 */
function parseAnswer(method, path, code, data, location) {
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
    if (code === 301 || code === 302 || code === 307 || code === 308) {
        // never followed: the token must not go anywhere else
        throw new MaroError(`Redirect (${code}) for ${method} ${path} to ${location || '(no location)'}`, 'moved', {
            status: code,
            location: location || '',
        });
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
