'use strict';

const { expect } = require('chai');
const { MaroClient, RequestQueue, normalizeFingerprint, formatFingerprint } = require('../lib/maroClient');
const { DEFAULT_FINGERPRINT } = require('../lib/constants');
const { MaroSimulator, makeCertificate } = require('./lib/maroSimulator');

const TOKEN = 'TESTTOKEN123';

describe('lib/maroClient', function () {
    this.timeout(20000);

    /** @type {{cert: string, key: string, fingerprint: string}} */
    let good;
    /** @type {{cert: string, key: string, fingerprint: string}} */
    let bad;
    /** @type {MaroSimulator} */
    let sim;

    const client = (extra = {}) =>
        new MaroClient({
            queue: new RequestQueue({ minGapMs: 0, coolDownMs: 0 }),
            host: '127.0.0.1',
            port: sim.port,
            token: TOKEN,
            fingerprint: good.fingerprint,
            timeoutMs: 1500,
            retryDelayMs: 10,
            ...extra,
        });

    before(async () => {
        good = await makeCertificate();
        bad = await makeCertificate();
        sim = new MaroSimulator({ token: TOKEN, certificate: good });
        await sim.start();
    });

    after(async () => {
        await sim.stop();
    });

    beforeEach(() => sim.reset());

    describe('fingerprint helpers', () => {
        it('normalizes any notation and rejects invalid values', () => {
            expect(normalizeFingerprint(DEFAULT_FINGERPRINT)).to.have.length(64);
            expect(normalizeFingerprint(DEFAULT_FINGERPRINT.toLowerCase().replace(/:/g, ' '))).to.equal(
                normalizeFingerprint(DEFAULT_FINGERPRINT),
            );
            expect(normalizeFingerprint('12:34')).to.equal('');
            expect(normalizeFingerprint('')).to.equal('');
            expect(formatFingerprint(normalizeFingerprint(DEFAULT_FINGERPRINT))).to.equal(DEFAULT_FINGERPRINT);
        });
    });

    describe('requests', () => {
        it('reads status and profiles', async () => {
            const c = client();
            expect(await c.getStatus()).to.deep.equal({ status: 'idle' });
            const p = await c.getProfiles();
            expect(p.active).to.equal('0/0/1');
            expect(p.profiles).to.have.length(2);
            c.destroy();
        });

        it('sends actions and profile selection', async () => {
            const c = client();
            expect((await c.setAction('preheat')).status).to.equal('preheated');
            expect((await c.setAction('sleep')).status).to.equal('sleeping');
            expect((await c.setProfile('0/0/2')).active).to.equal('0/0/2');
            c.destroy();
        });

        it('reports the duration of every request', async () => {
            const seen = [];
            const c = client({ onTiming: (m, p, r, ms) => seen.push([m, p, r, ms]) });
            await c.getStatus();
            await c.setProfile('9/9/9').catch(() => undefined);
            expect(seen[0].slice(0, 3)).to.deep.equal(['GET', '/api/status', 'HTTP 200']);
            expect(seen[0][3]).to.be.a('number');
            expect(seen[1][2]).to.equal('HTTP 404');
            c.destroy();
        });

        it('never runs requests in parallel', async () => {
            const queue = new RequestQueue();
            const a = client({ queue });
            const b = client({ queue });
            sim.delayMs = 50;
            await Promise.all([a.getStatus(), b.getStatus(), a.getProfiles(), b.getStatus(), a.getStatus()]);
            expect(sim.maxConcurrent).to.equal(1);
            a.destroy();
            b.destroy();
        });
    });

    describe('request queue', () => {
        const fast = () => new RequestQueue({ minGapMs: 0, coolDownMs: 0 });

        it('keeps a minimum gap between two requests', async () => {
            const queue = new RequestQueue({ minGapMs: 300, coolDownMs: 0 });
            const c = client({ queue });
            await Promise.all([c.getStatus(), c.getStatus(), c.getStatus()]);
            const a = sim.arrivals;
            expect(a).to.have.length(3);
            expect(a[1] - a[0]).to.be.at.least(300);
            expect(a[2] - a[1]).to.be.at.least(300);
            c.destroy();
        });

        it('pauses after a request failed because the machine was not reachable', async () => {
            const queue = new RequestQueue({ minGapMs: 0, coolDownMs: 1500 });
            const dead = new MaroClient({
                host: '127.0.0.1',
                port: 1,
                token: TOKEN,
                fingerprint: good.fingerprint,
                queue,
            });
            const c = client({ queue });
            const t0 = Date.now();
            const [e] = await Promise.all([dead.getStatus().catch(x => x), c.getStatus()]);
            expect(e.kind).to.equal('unreachable');
            expect(sim.arrivals[0] - t0).to.be.at.least(1400);
            dead.destroy();
            c.destroy();
        });

        it('sends only the newest of several waiting commands of the same kind', async () => {
            const queue = fast();
            const c = client({ queue });
            sim.delayMs = 200;
            const first = c.getStatus(); // occupies the machine
            const p1 = c.setAction('preheat').catch(e => e);
            const p2 = c.setAction('sleep').catch(e => e);
            const p3 = c.setAction('preheat');
            await first;
            expect((await p1).kind).to.equal('superseded');
            expect((await p2).kind).to.equal('superseded');
            expect((await p3).status).to.equal('preheated');
            expect(sim.log.filter(l => l.url === '/api/action')).to.have.length(1);
            c.destroy();
        });

        it('drops a command that waited too long', async () => {
            const queue = fast();
            const c = client({ queue });
            sim.delayMs = 400;
            const first = c.getStatus();
            const late = queue.run(() => c.request('POST', '/api/action', { action: 'sleep' }), { maxWaitMs: 100 });
            await first;
            const e = await late.catch(x => x);
            expect(e.kind).to.equal('stale');
            expect(sim.log.filter(l => l.url === '/api/action')).to.have.length(0);
            c.destroy();
        });

        it('refuses requests beyond the maximum length', async () => {
            const queue = new RequestQueue({ minGapMs: 0, coolDownMs: 0, maxLength: 2 });
            const c = client({ queue });
            sim.delayMs = 100;
            const all = [c.getStatus(), c.getStatus(), c.getStatus(), c.getStatus()].map(p => p.catch(e => e));
            const res = await Promise.all(all);
            expect(res.filter(r => r && r.kind === 'overload')).to.have.length(1);
            c.destroy();
        });

        it('rejects waiting jobs when destroyed', async () => {
            const queue = fast();
            const c = client({ queue });
            sim.delayMs = 300;
            const first = c.getStatus().catch(e => e);
            const waiting = c.getStatus().catch(e => e);
            queue.destroy();
            expect((await waiting).kind).to.equal('stopped');
            await first;
            c.destroy();
        });

        it('closes connections properly instead of resetting them', async () => {
            const c = client({ queue: fast() });
            await c.getStatus();
            await c.getProfiles();
            await new Promise(r => setTimeout(r, 1200));
            expect(sim.connections).to.equal(2);
            expect(sim.resets).to.equal(0);
            expect(c.sockets.size).to.equal(0);
            expect(c.timers.size).to.equal(0);
            c.destroy();
        });
    });

    describe('certificate pinning', () => {
        it('does not send the token if the fingerprint differs', async () => {
            const c = client({ fingerprint: bad.fingerprint });
            const err = await c.getStatus().catch(e => e);
            expect(err.kind).to.equal('certificate');
            expect(err.message).to.match(/token NOT sent/);
            expect(sim.authSeen).to.equal(0);
            c.destroy();
        });

        it('does not send the token without a valid fingerprint', async () => {
            const c = client({ fingerprint: '' });
            const err = await c.getStatus().catch(e => e);
            expect(err.kind).to.equal('certificate');
            expect(sim.authSeen).to.equal(0);
            c.destroy();
        });

        it('reads the certificate without sending a token', async () => {
            const c = client({ fingerprint: bad.fingerprint });
            const info = await c.fetchCertificate();
            expect(normalizeFingerprint(info.fingerprint)).to.equal(normalizeFingerprint(good.fingerprint));
            expect(info.subject).to.equal('MARO Model 1 REST API');
            expect(info.matches).to.equal(false);
            expect(info.altNames).to.contain('maro-api');
            expect(sim.requests).to.equal(0);
            c.destroy();
        });
    });

    describe('adapter timers', () => {
        /**
         * Timers like the ones of the adapter, counting the calls.
         *
         * @param {{noTimer?: boolean, delayNeverEnds?: boolean}} [opts] - noTimer: setTimeout returns undefined (adapter stopping)
         */
        const adapterTimers = (opts = {}) => {
            const t = {
                started: 0,
                cleared: 0,
                delays: 0,
                setTimeout: (/** @type {() => void} */ cb, /** @type {number} */ ms) => {
                    if (opts.noTimer) {
                        return undefined;
                    }
                    t.started++;
                    return setTimeout(cb, ms);
                },
                clearTimeout: (/** @type {any} */ h) => {
                    t.cleared++;
                    clearTimeout(h);
                },
                delay: (/** @type {number} */ ms) => {
                    t.delays++;
                    return opts.delayNeverEnds ? new Promise(() => undefined) : new Promise(r => setTimeout(r, ms));
                },
            };
            return t;
        };

        it('uses the timers passed by the adapter', async () => {
            const timers = adapterTimers();
            const queue = new RequestQueue({ minGapMs: 50, coolDownMs: 0, timers });
            const c = client({ queue, timers });
            await Promise.all([c.getStatus(), c.getStatus()]);
            expect(timers.started).to.be.at.least(3); // 2 request timeouts + 1 gap
            await new Promise(r => setTimeout(r, 200));
            expect(c.timers.size).to.equal(0);
            c.destroy();
        });

        it('rejects waiting jobs if no timer can be started (adapter stopping)', async () => {
            const queue = new RequestQueue({ minGapMs: 1000, coolDownMs: 0, timers: adapterTimers({ noTimer: true }) });
            const first = await queue.run(() => Promise.resolve(1));
            const err = await queue.run(() => Promise.resolve(2)).catch(e => e);
            expect(first).to.equal(1);
            expect(err.kind).to.equal('stopped');
            expect(queue.destroyed).to.equal(true);
        });

        it('does not keep a connection without timeout if no timer can be started', async () => {
            const c = client({ timers: adapterTimers({ noTimer: true }) });
            const err = await c.getStatus().catch(e => e);
            expect(err.kind).to.equal('stopped');
            expect(c.sockets.size).to.equal(0);
            await new Promise(r => setTimeout(r, 100));
            expect(sim.requests).to.equal(0);
            c.destroy();
        });

        it('ends a wait early when the client is destroyed', async () => {
            const timers = adapterTimers({ delayNeverEnds: true });
            const c = client({ timers });
            const t0 = Date.now();
            const p = c._delay(10000).catch(e => e);
            setTimeout(() => c.destroy(), 50);
            const err = await p;
            expect(timers.delays).to.equal(1);
            expect(err.kind).to.equal('stopped');
            expect(Date.now() - t0).to.be.below(1000);
        });
    });

    describe('error kinds', () => {
        it('401 -> auth', async () => {
            const c = client({ token: 'WRONG' });
            const err = await c.getStatus().catch(e => e);
            expect(err.kind).to.equal('auth');
            c.destroy();
        });

        it('409 -> busy', async () => {
            sim.busy = true;
            const c = client();
            const err = await c.setAction('preheat').catch(e => e);
            expect(err.kind).to.equal('busy');
            c.destroy();
        });

        it('404 -> request', async () => {
            sim.profilesBroken = true;
            const c = client();
            const err = await c.getProfiles().catch(e => e);
            expect(err.kind).to.equal('request');
            c.destroy();
        });

        it('503 html page -> unreachable, html removed from message', async () => {
            sim.forceStatus = 503;
            const c = client();
            const err = await c.getStatus().catch(e => e);
            expect(err.kind).to.equal('unreachable');
            expect(err.message).to.not.match(/</);
            c.destroy();
        });

        it('refused connection -> unreachable', async () => {
            const c = new MaroClient({
                host: '127.0.0.1',
                port: 1,
                token: TOKEN,
                fingerprint: good.fingerprint,
                timeoutMs: 1500,
            });
            const err = await c.getStatus().catch(e => e);
            expect(err.kind).to.equal('unreachable');
            c.destroy();
        });

        it('timeout -> unreachable', async () => {
            sim.delayMs = 3000;
            const c = client({ timeoutMs: 300 });
            const err = await c.getStatus().catch(e => e);
            expect(err.kind).to.equal('unreachable');
            expect(err.message).to.match(/Timeout/);
            c.destroy();
            await new Promise(r => setTimeout(r, 3100));
        });

        it('destroy() aborts a running request at once and leaves no timer behind', async () => {
            sim.delayMs = 3000;
            const c = client({ timeoutMs: 5000 });
            const t0 = Date.now();
            const p = c.getStatus().catch(e => e);
            await new Promise(r => setTimeout(r, 200));
            c.destroy();
            const err = await p;
            expect(err.kind).to.equal('stopped');
            expect(Date.now() - t0).to.be.below(1000);
            expect(c.timers.size).to.equal(0);
            expect(c.sockets.size).to.equal(0);
            await new Promise(r => setTimeout(r, 3000));
        });

        it('destroyed client rejects with kind stopped', async () => {
            const c = client();
            c.destroy();
            const err = await c.getStatus().catch(e => e);
            expect(err.kind).to.equal('stopped');
        });
    });
});
