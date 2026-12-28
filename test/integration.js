'use strict';

const path = require('node:path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');
const { MaroSimulator, makeCertificate } = require('./lib/maroSimulator');
const { DEFAULT_FINGERPRINT } = require('../lib/constants');

const TOKEN = 'INTEGRATION-TOKEN';
const NS = 'maro.0';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Waits until a condition is true.
 *
 * @param {() => Promise<boolean>} fn - Condition
 * @param {number} timeoutMs - Maximum wait
 * @param {string} what - Description for the error
 */
async function waitFor(fn, timeoutMs, what) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (await fn()) {
            return;
        }
        await sleep(200);
    }
    throw new Error(`Timeout waiting for ${what}`);
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        /** @type {{cert: string, key: string, fingerprint: string}} */
        let good;
        /** @type {{cert: string, key: string, fingerprint: string}} */
        let other;
        /** @type {MaroSimulator} */
        let sim;

        const baseNative = () => ({
            host: '127.0.0.1',
            port: sim.port,
            token: TOKEN,
            certFingerprint: good.fingerprint,
            pollBrewSec: 1,
            pollAwakeSec: 2,
            pollSleepSec: 10,
            pollFaultSec: 10,
            minBrewSec: 3,
        });

        before(async function () {
            this.timeout(30000);
            good = await makeCertificate();
            other = await makeCertificate();
            sim = new MaroSimulator({ token: TOKEN, certificate: good });
            await sim.start();
        });

        after(async () => {
            await sim.stop();
        });

        suite('Not configured', getHarness => {
            it('starts, reports "unconfigured" and stays yellow', async function () {
                this.timeout(60000);
                const harness = getHarness();
                await harness.changeAdapterConfig('maro', { native: { host: '', token: '' } });
                await harness.startAdapterAndWait();
                await waitFor(
                    async () => (await harness.states.getStateAsync(`${NS}.status.state`))?.val === 'unconfigured',
                    15000,
                    'status unconfigured',
                );
                expect((await harness.states.getStateAsync(`${NS}.info.connection`)).val).to.equal(false);
                expect(harness.hasLog(/Not configured/, 'error')).to.equal(true);
                expect(sim.requests).to.equal(0);
            });
        });

        suite('Normal operation', getHarness => {
            let harness;
            const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
            const write = (id, val) => harness.states.setStateAsync(`${NS}.${id}`, { val, ack: false });

            before(async function () {
                this.timeout(90000);
                sim.reset();
                harness = getHarness();
                await harness.changeAdapterConfig('maro', {
                    common: { loglevel: 'debug' },
                    native: baseNative(),
                });
                await harness.startAdapterAndWait(true);
            });

            it('connects, reads status and profiles', async function () {
                this.timeout(20000);
                await waitFor(async () => (await st('profile.activeName')).val === 'Espresso', 15000, 'profiles');
                expect((await st('info.connection')).val).to.equal(true);
                expect((await st('status.state')).val).to.equal('idle');
                expect((await st('status.awake')).val).to.equal(true);
                expect((await st('status.screenLocked')).val).to.equal(false);
                expect((await st('info.certificate')).val).to.equal('custom');
                expect((await st('info.api')).val).to.equal('events');
                expect((await st('info.machineId')).val).to.equal('MM1-EG-0-0001');
                expect((await st('info.appVersion')).val).to.equal('v2.2.1');
                expect((await st('info.osVersion')).val).to.equal('v2.2.1');
                expect((await st('status.update')).val).to.equal('');
                expect(sim.streams.size).to.equal(1);
                const obj = await harness.objects.getObjectAsync(`${NS}.profile.active`);
                expect(obj.common.states).to.deep.equal({
                    '0/0/1': 'Roaster X · Blend A: Espresso',
                    '0/0/2': 'Roaster X · Blend A: Lungo',
                });
                expect(JSON.parse((await st('profile.list')).val)).to.have.length(2);
                // token stored encrypted
                const inst = await harness.objects.getObjectAsync('system.adapter.maro.0');
                expect(inst.native.token).to.not.equal(TOKEN);
            });

            it('writes states with quality "good" and logs request times', async function () {
                this.timeout(10000);
                expect((await st('info.certificate')).q).to.equal(0);
                expect((await st('status.state')).q).to.equal(0);
                expect(harness.hasLog(/GET \/api\/v1\/info: HTTP 200 in \d+ ms/, 'debug')).to.equal(true);
                expect(harness.hasLog(/API v1: live updates of the machine are used/, 'info')).to.equal(true);
            });

            it('receives live updates and does not poll', async function () {
                this.timeout(30000);
                const polls = () => sim.log.filter(l => l.url === '/api/v1/status').length;
                const before = polls();
                await sleep(6000);
                expect(polls()).to.equal(before);
                sim.update = 'ready';
                sim.sendStatus();
                await waitFor(async () => (await st('status.update')).val === 'ready', 5000, 'update ready');
                await waitFor(async () => harness.hasLog(/firmware update is ready/, 'info'), 5000, 'log line');
                sim.update = null;
                sim.broadcast('something-new', { x: 1 }); // unknown events are ignored
                sim.sendStatus();
                await waitFor(async () => (await st('status.update')).val === '', 5000, 'no update');
                expect((await st('info.connection')).val).to.equal(true);
                expect(harness.getLogs('warn')).to.have.length(0);
            });

            it('puts the machine to sleep and wakes it up (screen locked)', async function () {
                this.timeout(20000);
                // status.awake and status.screenLocked are written a few ms after status.state
                await write('status.awake', false);
                await waitFor(
                    async () => {
                        const awake = await st('status.awake');
                        return (
                            (await st('status.state')).val === 'sleeping' && awake.val === false && awake.ack === true
                        );
                    },
                    10000,
                    'sleeping, acknowledged',
                );
                await write('status.awake', true);
                await waitFor(
                    async () => {
                        const awake = await st('status.awake');
                        return (
                            (await st('status.state')).val === 'preheated' &&
                            awake.val === true &&
                            awake.ack === true &&
                            (await st('status.screenLocked')).val === true
                        );
                    },
                    10000,
                    'preheated, acknowledged, screen locked',
                );
                expect(
                    sim.log.filter(l => l.url === '/api/v1/action').map(l => JSON.parse(l.body).action),
                ).to.deep.equal(['sleep', 'preheat']);
            });

            it('acknowledges a repeated command with the same value', async function () {
                this.timeout(10000);
                await write('status.awake', true);
                await waitFor(async () => (await st('status.awake')).ack === true, 8000, 'ack');
                expect((await st('status.awake')).val).to.equal(true);
            });

            it('selects a profile and rejects invalid or unknown ids', async function () {
                this.timeout(20000);
                await write('profile.active', '0/0/2');
                await waitFor(async () => (await st('profile.activeName')).val === 'Lungo', 10000, 'profile 0/0/2');
                expect((await st('profile.active')).ack).to.equal(true);
                expect(sim.active).to.equal('0/0/2');

                await write('profile.active', 'nonsense');
                await waitFor(async () => (await st('profile.active')).ack === true, 8000, 'reset invalid');
                expect((await st('profile.active')).val).to.equal('0/0/2');

                await write('profile.active', '9/9/9');
                await waitFor(async () => (await st('profile.active')).ack === true, 8000, 'reset unknown');
                expect((await st('profile.active')).val).to.equal('0/0/2');
                expect(sim.active).to.equal('0/0/2');
            });

            it('rejects a command while the machine is busy (409) and restores the state', async function () {
                this.timeout(15000);
                sim.busy = true;
                harness.clearLogs();
                await write('status.awake', false);
                await waitFor(async () => harness.hasLog(/machine busy \(409\)/, 'warn'), 10000, 'busy warning');
                await waitFor(async () => (await st('status.awake')).ack === true, 8000, 'ack');
                expect((await st('status.awake')).val).to.equal(true);
                sim.busy = false;
            });

            it('counts a brew and measures its duration', async function () {
                this.timeout(30000);
                const before = Number((await st('brew.count')).val || 0);
                sim.status = 'brewing';
                await waitFor(async () => (await st('brew.running')).val === true, 3000, 'brew running');
                await sleep(5000);
                sim.status = 'idle';
                await waitFor(async () => (await st('brew.running')).val === false, 6000, 'brew finished');
                // brew.count is written last, a few ms after brew.running
                await waitFor(async () => (await st('brew.count')).val === before + 1, 5000, 'brew counted');
                const duration = (await st('brew.lastDuration')).val;
                expect(duration).to.be.within(4, 8);
                expect((await st('brew.lastStart')).val).to.be.above(Date.now() - 30000);
            });

            it('does not count a brewing phase shorter than the minimum', async function () {
                this.timeout(30000);
                const before = (await st('brew.count')).val;
                sim.status = 'brewing';
                await waitFor(async () => (await st('brew.running')).val === true, 6000, 'brew running');
                sim.status = 'idle';
                await waitFor(async () => (await st('brew.running')).val === false, 6000, 'brew finished');
                expect((await st('brew.count')).val).to.equal(before);
            });

            it('resets the brew counter', async function () {
                this.timeout(10000);
                await write('brew.countReset', true);
                await waitFor(async () => (await st('brew.count')).val === 0, 8000, 'counter reset');
            });

            it('reports a rejected token as "error" (not offline) and recovers', async function () {
                this.timeout(120000);
                harness.clearLogs();
                sim.token = 'CHANGED';
                sim.closeStreams(); // the open stream stays authorized, so the machine has to end it
                await waitFor(async () => (await st('status.state')).val === 'error', 15000, 'status error');
                expect((await st('info.connection')).val).to.equal(false);
                expect((await st('status.awake')).val).to.equal(true); // unchanged
                expect((await st('info.lastError')).val).to.match(/401/);
                await sleep(12000); // one more retry
                expect(harness.getLogs('warn').filter(l => /401/.test(l.message))).to.have.length(1);
                expect(harness.hasLog(/switched off/)).to.equal(false);
                sim.token = TOKEN;
                // after an authentication error the next attempt follows after 30 to 60 s
                // info.connection is written a few ms after status.state
                await waitFor(
                    async () => (await st('status.state')).val === 'idle' && (await st('info.connection')).val === true,
                    70000,
                    'recovered',
                );
            });

            it('ignores commands while in error state', async function () {
                this.timeout(120000);
                sim.token = 'CHANGED';
                sim.closeStreams();
                await waitFor(async () => (await st('status.state')).val === 'error', 15000, 'status error');
                const actions = sim.log.filter(l => l.url === '/api/v1/action').length;
                await write('status.awake', false);
                await waitFor(async () => (await st('status.awake')).ack === true, 8000, 'ack');
                expect((await st('status.awake')).val).to.equal(true);
                expect(sim.log.filter(l => l.url === '/api/v1/action').length).to.equal(actions);
                sim.token = TOKEN;
                await waitFor(async () => (await st('status.state')).val === 'idle', 70000, 'recovered');
            });

            it('detects a switched-off machine and its return', async function () {
                this.timeout(90000);
                harness.clearLogs();
                const port = sim.port;
                await sim.stop();
                // status.awake is written a few ms after status.state
                await waitFor(
                    async () =>
                        (await st('status.state')).val === 'offline' && (await st('status.awake')).val === false,
                    45000,
                    'offline',
                );
                expect((await st('info.connection')).val).to.equal(false);
                expect(harness.getLogs('warn')).to.have.length(0);
                expect(harness.getLogs('info').filter(l => /unreachable/.test(l.message))).to.have.length(1);
                sim.port = port;
                await sim.start();
                // info.connection is written a few ms after status.state
                await waitFor(
                    async () => (await st('status.state')).val === 'idle' && (await st('info.connection')).val === true,
                    30000,
                    'back',
                );
                // the log line is written a few ms after the state change
                await waitFor(async () => harness.hasLog(/reachable again/, 'info'), 5000, 'log line');
            });

            it('answers the dialog: test connection', async function () {
                this.timeout(20000);
                await harness.enableSendTo();
                const ask = (cmd, msg) => new Promise(resolve => harness.sendTo(NS, cmd, msg, resolve));
                const ok = await ask('testConnection', {
                    host: '127.0.0.1',
                    port: String(sim.port),
                    token: TOKEN,
                    fingerprint: good.fingerprint,
                });
                expect(ok.result).to.match(/idle/);
                const wrongToken = await ask('testConnection', {
                    host: '127.0.0.1',
                    port: String(sim.port),
                    token: 'X',
                    fingerprint: good.fingerprint,
                });
                expect(wrongToken.error).to.match(/401/);
                const noToken = await ask('testConnection', {
                    host: '127.0.0.1',
                    token: '',
                    fingerprint: good.fingerprint,
                });
                expect(noToken.error).to.be.a('string');
            });

            it('answers the dialog: show, adopt and reset the certificate', async function () {
                this.timeout(20000);
                const ask = (cmd, msg) => new Promise(resolve => harness.sendTo(NS, cmd, msg, resolve));
                const shown = await ask('fetchCertificate', {
                    host: '127.0.0.1',
                    port: String(sim.port),
                    fingerprint: other.fingerprint,
                });
                // that no token is sent is verified in test/testMaroClient.js (no HTTP request at all)
                expect(shown.native._certFp.replace(/:/g, '')).to.equal(good.fingerprint.replace(/:/g, ''));
                expect(shown.native._certInfo).to.match(/MARO Model 1 REST API/);
                expect(shown.native._certConfirm).to.equal(false);
                expect(shown.native._certRootCa).to.equal(false);

                const refused = await ask('adoptCertificate', {
                    fingerprint: shown.native._certFp,
                    confirmed: 'false',
                });
                expect(refused.error).to.be.a('string');
                const viaCa = await ask('adoptCertificate', {
                    fingerprint: shown.native._certFp,
                    confirmed: 'true',
                    rootCa: 'true',
                });
                expect(viaCa.error).to.be.a('string');
                const adopted = await ask('adoptCertificate', {
                    fingerprint: shown.native._certFp,
                    confirmed: 'true',
                    rootCa: 'false',
                });
                expect(adopted.native.certFingerprint).to.equal(shown.native._certFp);
                expect(adopted.native.certCustomSince).to.match(/^\d{4}-\d{2}-\d{2}$/);

                const standard = await ask('adoptCertificate', { fingerprint: DEFAULT_FINGERPRINT, confirmed: 'true' });
                expect(standard.error).to.be.a('string');

                const reset = await ask('resetCertificate', {});
                expect(reset.native.certFingerprint).to.equal('');
                expect(reset.native.certCustomSince).to.equal('');
            });

            it('stops cleanly', async function () {
                this.timeout(20000);
                await harness.stopAdapter();
                const requests = sim.requests;
                await sleep(3000);
                expect(sim.requests).to.equal(requests);
                expect(sim.streams.size).to.equal(0);
            });
        });

        suite('Wrong certificate', getHarness => {
            it('does not send the token and reports error', async function () {
                this.timeout(60000);
                sim.reset();
                const harness = getHarness();
                await harness.changeAdapterConfig('maro', {
                    native: { ...baseNative(), certFingerprint: other.fingerprint },
                });
                await harness.startAdapterAndWait();
                await waitFor(
                    async () => (await harness.states.getStateAsync(`${NS}.status.state`))?.val === 'error',
                    15000,
                    'status error',
                );
                expect(sim.authSeen).to.equal(0);
                expect(harness.hasLog(/Certificate not trusted, token NOT sent/, 'warn')).to.equal(true);
                await harness.stopAdapter();
            });
        });

        suite('Firmware 2.2.0 (API without version, polling)', getHarness => {
            let harness;
            const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};

            before(async function () {
                this.timeout(60000);
                sim.reset();
                sim.api = 'legacy';
                harness = getHarness();
                await harness.changeAdapterConfig('maro', {
                    common: { loglevel: 'debug' },
                    native: baseNative(),
                });
                await harness.startAdapterAndWait(true);
            });

            it('polls the paths without version', async function () {
                this.timeout(20000);
                await waitFor(async () => (await st('profile.activeName')).val === 'Espresso', 15000, 'profiles');
                expect((await st('info.api')).val).to.equal('legacy');
                expect((await st('info.machineId')).val).to.equal('');
                expect(sim.streams.size).to.equal(0);
                expect(harness.hasLog(/GET \/api\/status: HTTP 200 in \d+ ms/, 'debug')).to.equal(true);
            });

            it('slows polling down on slow answers and returns to normal', async function () {
                this.timeout(90000);
                harness.clearLogs();
                sim.delayMs = 2500;
                await waitFor(
                    async () => harness.hasLog(/polling slowed down by factor 2/, 'debug'),
                    20000,
                    'slowed down',
                );
                sim.delayMs = 10;
                await waitFor(async () => harness.hasLog(/polling back to normal/, 'debug'), 60000, 'back to normal');
                expect((await st('info.connection')).val).to.equal(true);
            });

            it('polls about every second while brewing and counts the brew', async function () {
                this.timeout(30000);
                sim.status = 'brewing';
                await waitFor(async () => (await st('brew.running')).val === true, 6000, 'brew running');
                const requestsAtStart = sim.requests;
                await sleep(5000);
                expect(sim.requests - requestsAtStart).to.be.within(3, 6);
                sim.status = 'idle';
                await waitFor(async () => (await st('brew.count')).val === 1, 8000, 'brew counted');
            });

            it('switches to live updates after a firmware update to 2.2.1', async function () {
                this.timeout(30000);
                harness.clearLogs();
                sim.api = 'v1';
                await waitFor(async () => (await st('info.api')).val === 'events', 20000, 'API v1 with live updates');
                expect((await st('info.appVersion')).val).to.equal('v2.2.1');
                sim.status = 'sleeping';
                await waitFor(async () => (await st('status.state')).val === 'sleeping', 5000, 'live status');
                expect(harness.getLogs('warn')).to.have.length(0);
                await harness.stopAdapter();
            });
        });

        suite('Live updates refused by the machine', getHarness => {
            it('polls API v1 instead', async function () {
                this.timeout(60000);
                sim.reset();
                sim.eventsStatus = 405; // an answer below 500: not retried at once
                const harness = getHarness();
                await harness.changeAdapterConfig('maro', { native: baseNative() });
                await harness.startAdapterAndWait(true);
                const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
                await waitFor(async () => (await st('info.api')).val === 'v1-polling', 15000, 'polling API v1');
                await waitFor(async () => (await st('info.connection')).val === true, 10000, 'connected');
                sim.update = 'downloading';
                sim.status = 'sleeping';
                await waitFor(
                    async () =>
                        (await st('status.state')).val === 'sleeping' &&
                        (await st('status.update')).val === 'downloading',
                    10000,
                    'polled status',
                );
                expect(sim.log.filter(l => l.url === '/api/v1/status').length).to.be.at.least(2);
                expect(sim.streamRequests).to.equal(1);
                await harness.stopAdapter();
            });
        });

        suite('Settings of version 0.3 (standard fingerprint pinned)', getHarness => {
            it('removes the standard fingerprint from the settings once', async function () {
                this.timeout(30000);
                sim.reset();
                const harness = getHarness();
                await harness.changeAdapterConfig('maro', {
                    native: { ...baseNative(), certFingerprint: DEFAULT_FINGERPRINT, certCustomSince: '' },
                });
                await harness.startAdapterAndWait();
                await waitFor(
                    async () =>
                        (await harness.objects.getObjectAsync('system.adapter.maro.0')).native.certFingerprint === '',
                    15000,
                    'fingerprint removed',
                );
                await waitFor(async () => harness.hasLog(/Settings migrated/, 'info'), 5000, 'log line');
                expect(sim.authSeen).to.equal(0);
                await harness.stopAdapter();
            });
        });

        suite('Power switch', getHarness => {
            let harness;
            const POWER = '0_userdata.0.maroPower';
            const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
            const ask = (cmd, msg) => new Promise(resolve => harness.sendTo(NS, cmd, msg, resolve));

            before(async function () {
                this.timeout(60000);
                sim.reset();
                sim.status = 'idle';
                harness = getHarness();
                await harness.objects.setObjectAsync(POWER, {
                    type: 'state',
                    common: {
                        name: 'power switch',
                        type: 'boolean',
                        role: 'button',
                        read: true,
                        write: true,
                        states: { true: 'press', false: 'release' },
                    },
                    native: {},
                });
                await harness.objects.setObjectAsync('0_userdata.0.readOnly', {
                    type: 'state',
                    common: { name: 'read only', type: 'number', role: 'value', read: true, write: false },
                    native: {},
                });
                await harness.changeAdapterConfig('maro', {
                    common: { loglevel: 'debug' },
                    native: {
                        ...baseNative(),
                        powerSwitchOid: POWER,
                        powerSwitchValue: 'true',
                        powerSwitchSchedule: false,
                        powerSwitchManual: true,
                    },
                });
                await harness.startAdapterAndWait(true);
            });

            it('offers the values of the data point and checks the value in the settings', async function () {
                this.timeout(20000);
                expect(
                    harness.hasLog(/Power switch 0_userdata\.0\.maroPower = true is used for manual wake-ups/, 'info'),
                ).to.equal(true);
                const values = await ask('powerSwitchValues', { oid: POWER });
                expect(values).to.deep.equal([
                    { value: 'true', label: 'true (press)', noTranslation: true },
                    { value: 'false', label: 'false (release)', noTranslation: true },
                ]);
                expect(await ask('powerSwitchValues', { oid: '' })).to.deep.equal({});
                const ok = await ask('powerSwitchInfo', { oid: POWER, value: 'true' });
                expect(ok.text).to.match(/boolean.*button.*true/);
                expect(ok.style.color).to.equal('#2e7d32');
                const missing = await ask('powerSwitchInfo', { oid: POWER, value: '' });
                expect(missing.style.color).to.equal('#e65100');
                const readOnly = await ask('powerSwitchInfo', { oid: '0_userdata.0.readOnly', value: '1' });
                expect(readOnly.style.color).to.equal('#d32f2f');
                const own = await ask('powerSwitchInfo', { oid: `${NS}.status.awake`, value: 'true' });
                expect(own.style.color).to.equal('#d32f2f');
            });

            it('does not press the power switch after a WLAN dropout', async function () {
                this.timeout(120000);
                await waitFor(async () => (await st('info.connection')).val === true, 15000, 'connected');
                harness.clearLogs();
                await sim.leaveNetwork();
                await waitFor(async () => (await st('info.connection')).val === false, 60000, 'offline');
                await harness.states.setStateAsync(`${NS}.status.awake`, true, false);
                await waitFor(
                    async () => harness.hasLog(/Power switch not pressed \(manual wake-up\)/, 'warn'),
                    10000,
                    'power switch refused',
                );
                expect((await st('info.powerSwitch')).val).to.equal('notSwitchedOff');
                expect((await st('info.switchedOff')).val).to.equal(false);
                expect((await harness.states.getStateAsync(POWER))?.val).to.not.equal(true);
                await sim.backInNetwork('idle');
                await waitFor(async () => (await st('info.connection')).val === true, 70000, 'back');
                // cleared right after info.connection
                await waitFor(async () => (await st('info.powerSwitch')).val === '', 5000, 'info.powerSwitch cleared');
            });

            it('detects the switch-off and switches the machine on for a manual wake-up', async function () {
                this.timeout(240000);
                harness.clearLogs();
                await sim.powerOff();
                await waitFor(async () => (await st('info.powerSwitch')).val === 'ready', 90000, 'switch-off detected');
                expect((await st('info.switchedOff')).val).to.equal(true);
                await waitFor(
                    async () => harness.hasLog(/Machine switched off at its power switch \(last status idle\)/, 'info'),
                    5000,
                    'log line',
                );
                await waitFor(async () => (await st('info.connection')).val === false, 60000, 'offline');

                const pressedAt = Date.now();
                await harness.states.setStateAsync(`${NS}.status.awake`, true, false);
                await waitFor(async () => (await harness.states.getStateAsync(POWER))?.val === true, 10000, 'pressed');
                expect((await harness.states.getStateAsync(POWER)).ack).to.equal(false);
                await waitFor(async () => (await st('info.powerSwitch')).val === 'triggered', 5000, 'triggered');
                await sleep(5000);
                await sim.backInNetwork('sleeping');
                await waitFor(async () => (await st('info.connection')).val === true, 90000, 'reachable again');
                // reached at the earliest 50 s after pressing the power switch
                expect(Date.now() - pressedAt).to.be.at.least(49000);
                await waitFor(async () => sim.status === 'preheated', 15000, 'woken up');
                // the adapter writes status.awake a few ms after the machine answered the command
                await waitFor(async () => (await st('status.awake')).val === true, 5000, 'status.awake');
                expect((await st('info.switchedOff')).val).to.equal(false);
                expect((await st('info.powerSwitch')).val).to.equal('');
                expect(harness.hasLog(/Machine reachable \d+ s after pressing its power switch/, 'info')).to.equal(
                    true,
                );
                expect(harness.getLogs('warn')).to.have.length(0);
            });

            it('does not press the power switch after switching off while busy', async function () {
                this.timeout(150000);
                harness.clearLogs();
                await harness.states.setStateAsync(POWER, false, true);
                sim.status = 'cleaning';
                await waitFor(async () => (await st('status.state')).val === 'cleaning', 10000, 'cleaning');
                await sim.powerOff();
                await waitFor(
                    async () => (await st('info.powerSwitch')).val === 'blockedStatus',
                    90000,
                    'switch-off detected',
                );
                expect((await st('info.switchedOff')).val).to.equal(true);
                await waitFor(async () => (await st('info.connection')).val === false, 60000, 'offline');
                await harness.states.setStateAsync(`${NS}.status.awake`, true, false);
                await waitFor(
                    async () =>
                        harness.hasLog(/Power switch not pressed \(manual wake-up\): switched off while busy/, 'warn'),
                    10000,
                    'refused',
                );
                expect((await harness.states.getStateAsync(POWER)).val).to.equal(false);
                await harness.stopAdapter();
                await sim.backInNetwork('idle');
            });
        });

        suite('Brew already running at start', getHarness => {
            it('does not count a brew whose start was not observed', async function () {
                this.timeout(60000);
                sim.reset();
                sim.status = 'brewing';
                const harness = getHarness();
                await harness.changeAdapterConfig('maro', { native: baseNative() });
                await harness.startAdapterAndWait(true);
                const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
                await waitFor(async () => (await st('brew.running')).val === true, 10000, 'brew running');
                await sleep(4500);
                sim.status = 'idle';
                await waitFor(async () => (await st('brew.running')).val === false, 6000, 'brew finished');
                expect(Number((await st('brew.count')).val || 0)).to.equal(0);
                await harness.stopAdapter();
            });
        });

        /** Start time on the next full minute at least 15 s from now, as HH:mm:ss (local time) */
        const nextMinute = () => {
            const t = new Date(Math.ceil((Date.now() + 15000) / 60000) * 60000);
            const p2 = n => String(n).padStart(2, '0');
            return { at: t.getTime(), time: `${p2(t.getHours())}:${p2(t.getMinutes())}:00` };
        };

        suite('Wake-up schedule with keep warm', getHarness => {
            let harness;
            let start;
            const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
            const write = (id, val) => harness.states.setStateAsync(`${NS}.${id}`, { val, ack: false });

            before(async function () {
                this.timeout(60000);
                sim.reset();
                sim.status = 'sleeping';
                start = nextMinute();
                harness = getHarness();
                await harness.changeAdapterConfig('maro', {
                    native: {
                        ...baseNative(),
                        scheduleEnabled: true,
                        schedule: [
                            {
                                enabled: true,
                                days: 'daily',
                                time: start.time,
                                keepAwake: true,
                                duration: 10,
                                sleepAfter: true,
                            },
                            { enabled: true, days: 'nonsense', time: '07:00:00' },
                        ],
                    },
                });
                await harness.startAdapterAndWait(true);
            });

            it('reports the next start and ignores an invalid entry with a warning', async function () {
                this.timeout(15000);
                await waitFor(async () => (await st('schedule.next')).val === start.at, 12000, 'schedule.next');
                expect((await st('schedule.enabled')).val).to.equal(true);
                expect((await st('schedule.active')).val).to.equal(false);
                expect(harness.hasLog(/row 2: invalid days/, 'warn')).to.equal(true);
            });

            it('wakes the sleeping machine at the start time', async function () {
                this.timeout(120000);
                await waitFor(async () => sim.status === 'preheated', 100000, 'wake-up');
                expect(Date.now()).to.be.at.least(start.at);
                // schedule.current is written a few ms after schedule.active
                await waitFor(
                    async () =>
                        (await st('schedule.active')).val === true &&
                        /10 min/.test(String((await st('schedule.current')).val)),
                    15000,
                    'schedule.active and schedule.current',
                );
                await waitFor(async () => harness.hasLog(/machine woken up/, 'info'), 5000, 'log line');
            });

            it('wakes it again when it falls asleep during the window', async function () {
                this.timeout(90000);
                sim.status = 'sleeping';
                await waitFor(async () => sim.status === 'preheated', 80000, 'second wake-up');
                await waitFor(async () => harness.hasLog(/woken up again \(keep warm\)/, 'info'), 5000, 'log line');
            });

            it('respects a sleep command during the window', async function () {
                this.timeout(90000);
                await write('status.awake', false);
                await waitFor(async () => sim.status === 'sleeping', 10000, 'sleep');
                await sleep(55000);
                expect(sim.status).to.equal('sleeping');
                expect(harness.hasLog(/keeping warm paused/, 'info')).to.equal(true);
            });

            it('can be switched off via schedule.enabled without restart', async function () {
                this.timeout(30000);
                await write('schedule.enabled', false);
                await waitFor(async () => (await st('schedule.enabled')).ack === true, 10000, 'ack');
                // schedule.next is written a few ms after schedule.active
                await waitFor(
                    async () => (await st('schedule.active')).val === false && (await st('schedule.next')).val === 0,
                    15000,
                    'inactive, no next start',
                );
                await harness.stopAdapter();
            });
        });

        suite('Wake-up schedule skipped once', getHarness => {
            it('skips the next start and resets skipNext', async function () {
                this.timeout(150000);
                sim.reset();
                sim.status = 'sleeping';
                const start = nextMinute();
                const harness = getHarness();
                await harness.changeAdapterConfig('maro', {
                    native: {
                        ...baseNative(),
                        scheduleEnabled: true,
                        schedule: [{ enabled: true, days: 'daily', time: start.time }],
                    },
                });
                await harness.startAdapterAndWait(true);
                await harness.states.setStateAsync(`${NS}.schedule.skipNext`, { val: true, ack: false });
                await waitFor(
                    async () => (await harness.states.getStateAsync(`${NS}.schedule.skipNext`))?.ack === true,
                    10000,
                    'ack',
                );
                await waitFor(async () => Date.now() > start.at + 25000, 100000, 'start passed');
                expect(sim.status).to.equal('sleeping');
                expect((await harness.states.getStateAsync(`${NS}.schedule.skipNext`)).val).to.equal(false);
                expect(harness.hasLog(/skipped once/, 'info')).to.equal(true);
                await harness.stopAdapter();
            });
        });

        suite('Cup tray heating (firmware 2.2.2)', getHarness => {
            let harness;
            const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
            const write = (id, val) => harness.states.setStateAsync(`${NS}.${id}`, { val, ack: false });

            before(async function () {
                this.timeout(90000);
                sim.reset();
                sim.cupTray = 0;
                harness = getHarness();
                await harness.changeAdapterConfig('maro', {
                    common: { loglevel: 'debug' },
                    native: { ...baseNative(), cupTrayTemperature: 44, cupTrayWake: 'next' },
                });
                await harness.startAdapterAndWait(true);
                await waitFor(async () => (await st('info.cupTraySupported')).val === true, 15000, 'supported');
            });

            it('reads the heaters and the active profile from the status', async function () {
                this.timeout(15000);
                await waitFor(async () => (await st('cupTray.enabled')).val === false, 5000, 'cupTray.enabled');
                expect((await st('cupTray.heatingPossible')).val).to.equal(true);
                expect((await st('status.preheatProgress')).val).to.equal(null);
                expect((await st('cupTray.request')).val).to.equal(0);
                expect(harness.hasLog(/Cup tray heating available/, 'info')).to.equal(true);
                // the active profile of the status updates profile.active before the next profile event
                sim.active = '0/0/2';
                sim.sendStatus();
                await waitFor(async () => (await st('profile.active')).val === '0/0/2', 5000, 'profile.active');
                await waitFor(async () => (await st('profile.activeName')).val === 'Lungo', 5000, 'activeName');
            });

            it('sets the temperature and switches the cup tray heating off', async function () {
                this.timeout(15000);
                await write('cupTray.targetTemperature', 47);
                await waitFor(async () => (await st('cupTray.targetTemperature')).ack === true, 5000, 'ack');
                expect(sim.cupTrayRequests).to.deep.equal([47]);
                expect((await st('cupTray.targetTemperature')).val).to.equal(47);
                await waitFor(async () => (await st('cupTray.enabled')).val === true, 5000, 'enabled');
                await write('cupTray.enabled', false);
                await waitFor(async () => (await st('cupTray.enabled')).ack === true, 5000, 'ack');
                expect(sim.cupTrayRequests).to.deep.equal([47, 0]);
                expect((await st('cupTray.enabled')).val).to.equal(false);
                // switched off, the temperature keeps its value
                expect((await st('cupTray.targetTemperature')).val).to.equal(47);
            });

            it('rejects an invalid temperature', async function () {
                this.timeout(10000);
                harness.clearLogs();
                await write('cupTray.targetTemperature', 60);
                await waitFor(async () => (await st('cupTray.targetTemperature')).ack === true, 5000, 'ack');
                expect((await st('cupTray.targetTemperature')).val).to.equal(47);
                expect(sim.cupTrayRequests).to.deep.equal([47, 0]);
                expect(harness.hasLog(/invalid temperature, 60 °C is outside 31-55 °C/, 'warn')).to.equal(true);
            });

            it('sends to a sleeping machine with the temperature of the settings, without waking it', async function () {
                this.timeout(15000);
                sim.status = 'sleeping';
                await waitFor(async () => (await st('cupTray.heatingPossible')).val === false, 5000, 'cannot heat');
                await write('cupTray.enabled', true);
                await waitFor(async () => (await st('cupTray.enabled')).ack === true, 5000, 'ack');
                expect(sim.cupTrayRequests).to.deep.equal([47, 0, 44]);
                expect((await st('cupTray.enabled')).val).to.equal(true);
                expect((await st('cupTray.targetTemperature')).val).to.equal(44);
                await sleep(1000);
                expect(sim.status).to.equal('sleeping');
                expect((await st('cupTray.request')).val).to.equal(0);
            });

            it('keeps a request while the machine is unreachable and sends it when it is back', async function () {
                this.timeout(150000);
                await sim.leaveNetwork();
                await waitFor(async () => (await st('info.connection')).val === false, 70000, 'offline');
                await write('cupTray.enabled', false);
                await waitFor(async () => (await st('cupTray.request')).val === 1, 5000, 'pending');
                expect((await st('cupTray.enabled')).ack).to.equal(false);
                await sim.backInNetwork('idle');
                await waitFor(async () => (await st('info.connection')).val === true, 70000, 'back');
                await waitFor(async () => (await st('cupTray.request')).val === 0, 10000, 'sent');
                expect(sim.cupTrayRequests).to.deep.equal([47, 0, 44, 0]);
                expect((await st('cupTray.enabled')).val).to.equal(false);
                expect((await st('cupTray.enabled')).ack).to.equal(true);
            });

            it('stops cleanly', async function () {
                this.timeout(10000);
                await harness.stopAdapter();
            });
        });

        suite('Cup tray heating: wake the machine at once', getHarness => {
            it('sets the cup tray heating, then wakes the sleeping machine', async function () {
                this.timeout(60000);
                sim.reset();
                sim.status = 'sleeping';
                const harness = getHarness();
                await harness.changeAdapterConfig('maro', {
                    native: { ...baseNative(), cupTrayTemperature: 50, cupTrayWake: 'now' },
                });
                await harness.startAdapterAndWait(true);
                const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
                await waitFor(async () => (await st('info.cupTraySupported')).val === true, 15000, 'supported');
                await harness.states.setStateAsync(`${NS}.cupTray.enabled`, { val: true, ack: false });
                await waitFor(async () => sim.status === 'preheated', 10000, 'woken up');
                expect(sim.cupTrayRequests).to.deep.equal([50]);
                const actions = sim.log.filter(l => l.url === '/api/v1/action').map(l => JSON.parse(l.body).action);
                expect(actions).to.deep.equal(['set_cup_tray', 'preheat']);
                await waitFor(async () => (await st('cupTray.request')).val === 0, 5000, 'done');
                await waitFor(async () => (await st('status.awake')).val === true, 5000, 'status.awake');
                await harness.stopAdapter();
            });
        });

        suite('Cup tray heating with firmware 2.2.1', getHarness => {
            it('reports it as not available and rejects commands', async function () {
                this.timeout(60000);
                sim.reset();
                sim.heaters = false;
                const harness = getHarness();
                await harness.changeAdapterConfig('maro', { native: baseNative() });
                await harness.startAdapterAndWait(true);
                const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
                await waitFor(async () => (await st('info.cupTraySupported')).val === false, 15000, 'not supported');
                expect(harness.hasLog(/MARO firmware 2\.2\.2 or newer required/, 'info')).to.equal(true);
                await harness.states.setStateAsync(`${NS}.cupTray.enabled`, { val: true, ack: false });
                await waitFor(async () => (await st('cupTray.enabled')).ack === true, 5000, 'ack');
                expect(harness.hasLog(/not sent, MARO firmware 2\.2\.2 or newer required/, 'warn')).to.equal(true);
                expect(sim.cupTrayRequests).to.deep.equal([]);
                expect((await st('status.preheatProgress')).val).to.equal(null);
                await harness.stopAdapter();
                sim.heaters = true;
            });
        });

        suite('Wake-up schedule with cup tray', getHarness => {
            it('switches the cup tray heating on after the wake-up and restores it when the machine sleeps', async function () {
                this.timeout(150000);
                sim.reset();
                sim.status = 'sleeping';
                sim.cupTray = 0;
                const start = nextMinute();
                const harness = getHarness();
                await harness.changeAdapterConfig('maro', {
                    native: {
                        ...baseNative(),
                        cupTrayTemperature: 46,
                        scheduleEnabled: true,
                        schedule: [{ enabled: true, days: 'daily', time: start.time, cupTray: 'activate' }],
                    },
                });
                await harness.startAdapterAndWait(true);
                await waitFor(async () => sim.status === 'preheated', 100000, 'wake-up');
                await waitFor(async () => sim.cupTray === 46, 10000, 'cup tray on');
                sim.status = 'sleeping';
                await waitFor(async () => sim.cupTray === 0, 10000, 'restored');
                expect(sim.cupTrayRequests).to.deep.equal([46, 0]);
                // the simulator has the value before the adapter has the answer: wait for its log line
                await waitFor(
                    async () => harness.hasLog(/Cup tray heating off \(restored after schedule/, 'info'),
                    5000,
                    'restore logged',
                );
                await harness.stopAdapter();
            });
        });

        suite('Firmware update: no commands while downloading or installing', getHarness => {
            let harness;
            const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
            const write = (id, val) => harness.states.setStateAsync(`${NS}.${id}`, { val, ack: false });
            const posts = () => sim.log.filter(r => r.method === 'POST').length;

            before(async function () {
                this.timeout(90000);
                sim.reset();
                sim.status = 'sleeping';
                harness = getHarness();
                await harness.changeAdapterConfig('maro', {
                    common: { loglevel: 'silly' },
                    native: { ...baseNative(), cupTrayTemperature: 44, cupTrayWake: 'next' },
                });
                await harness.startAdapterAndWait(true);
                await waitFor(async () => (await st('info.cupTraySupported')).val === true, 15000, 'supported');
            });

            it('logs the raw events at log level silly', async function () {
                this.timeout(10000);
                await waitFor(
                    async () => harness.hasLog(/Raw event status: \{"status":"sleeping"/, 'silly'),
                    5000,
                    'raw',
                );
            });

            it('rejects manual commands with a warning while an update is downloaded', async function () {
                this.timeout(20000);
                sim.setUpdate('downloading');
                await waitFor(async () => (await st('status.update')).val === 'downloading', 5000, 'status.update');
                expect(harness.hasLog(/firmware update is being downloaded/, 'info')).to.equal(true);
                const before = posts();
                await write('status.awake', true);
                await waitFor(async () => (await st('status.awake')).ack === true, 5000, 'awake ack');
                expect((await st('status.awake')).val).to.equal(false);
                expect(
                    harness.hasLog(/Command preheat not sent: firmware update in progress \(downloading\)/, 'warn'),
                ).to.equal(true);
                await write('profile.active', '0/0/2');
                await waitFor(async () => (await st('profile.active')).ack === true, 5000, 'profile ack');
                expect((await st('profile.active')).val).to.equal('0/0/1');
                expect(harness.hasLog(/Profile selection: not sent, firmware update in progress/, 'warn')).to.equal(
                    true,
                );
                expect(posts()).to.equal(before);
                expect(sim.status).to.equal('sleeping');
            });

            it('keeps a cup tray command until the update has finished', async function () {
                this.timeout(20000);
                await write('cupTray.targetTemperature', 46);
                await waitFor(async () => (await st('cupTray.request')).val === 1, 5000, 'request pending');
                expect(sim.cupTrayRequests).to.deep.equal([]);
                expect(
                    harness.hasLog(
                        /Cup tray heating 46 °C: firmware update in progress \(downloading\), sent when/,
                        'info',
                    ),
                ).to.equal(true);
                sim.setUpdate('ready'); // download finished: "ready" blocks nothing
                await waitFor(async () => sim.cupTrayRequests.length === 1, 5000, 'cup tray sent');
                expect(sim.cupTrayRequests).to.deep.equal([46]);
                await waitFor(async () => (await st('cupTray.request')).val === 0, 5000, 'request done');
                expect(harness.hasLog(/Firmware update: downloading finished \(now ready\)/, 'info')).to.equal(true);
            });

            it('sends commands again while the update only waits for the confirmation', async function () {
                this.timeout(15000);
                await write('status.awake', true);
                await waitFor(async () => sim.status === 'preheated', 5000, 'woken up');
                sim.setUpdate(null);
                await waitFor(async () => (await st('status.update')).val === '', 5000, 'no update');
            });

            it('reports an empty water tank and a fault', async function () {
                this.timeout(20000);
                expect((await st('status.waterEmpty')).val).to.equal(false);
                expect((await st('status.fault')).val).to.equal(false);
                sim.status = 'water_empty';
                await waitFor(async () => (await st('status.waterEmpty')).val === true, 5000, 'waterEmpty');
                expect(harness.hasLog(/Water tank empty \(reported by the machine\)/, 'info')).to.equal(true);
                sim.status = 'water_full';
                await waitFor(async () => (await st('status.waterEmpty')).val === false, 5000, 'refilled');
                expect(harness.hasLog(/Water tank no longer reported empty \(status water_full\)/, 'info')).to.equal(
                    true,
                );
                sim.status = 'panic';
                await waitFor(async () => (await st('status.fault')).val === true, 5000, 'fault');
                expect(harness.hasLog(/reports a fault \(panic\)/, 'warn')).to.equal(true);
                sim.status = 'idle';
                await waitFor(async () => (await st('status.fault')).val === false, 5000, 'fault over');
            });

            it('logs changes of the cup tray at log level debug', async function () {
                this.timeout(10000);
                expect(harness.hasLog(/Cup tray target .* -> 46 °C/, 'debug')).to.equal(true);
            });

            after(async function () {
                this.timeout(30000);
                await harness.stopAdapter();
            });
        });

        suite('Machine switched off at start', getHarness => {
            it('goes offline without warnings', async function () {
                this.timeout(60000);
                const harness = getHarness();
                await harness.changeAdapterConfig('maro', { native: { ...baseNative(), port: 1 } });
                await harness.startAdapterAndWait();
                await waitFor(
                    async () => (await harness.states.getStateAsync(`${NS}.status.state`))?.val === 'offline',
                    20000,
                    'offline',
                );
                expect(harness.getLogs('warn')).to.have.length(0);
                await harness.stopAdapter();
            });
        });
    },
});
