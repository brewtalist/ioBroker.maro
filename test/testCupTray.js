'use strict';

const { expect } = require('chai');
const CT = require('../lib/cupTray');

/** Answers of a MARO with firmware 2.2.2 (27.12.2026) */
const REAL = {
    preheatedOff: {
        status: 'preheated',
        update: null,
        machine: { heater: { cup_tray_target: 0.0, preheat_percent: null }, active_profile: '5/1/1' },
    },
    sleeping: {
        status: 'sleeping',
        update: null,
        machine: { heater: { cup_tray_target: null, preheat_percent: null }, active_profile: '5/1/1' },
    },
    preheating: {
        status: 'preheating',
        update: null,
        machine: { heater: { cup_tray_target: 45.0, preheat_percent: 0 }, active_profile: '5/1/1' },
    },
};

describe('lib/cupTray', () => {
    describe('parseMachine', () => {
        it('reads the answers of firmware 2.2.2', () => {
            expect(CT.parseMachine(REAL.preheatedOff)).to.deep.equal({
                supported: true,
                target: 0,
                preheat: null,
                activeProfile: '5/1/1',
            });
            expect(CT.parseMachine(REAL.sleeping)).to.deep.equal({
                supported: true,
                target: null,
                preheat: null,
                activeProfile: '5/1/1',
            });
            expect(CT.parseMachine(REAL.preheating)).to.deep.equal({
                supported: true,
                target: 45,
                preheat: 0,
                activeProfile: '5/1/1',
            });
        });

        it('reports older firmware (no "machine") as not supported', () => {
            expect(CT.parseMachine({ status: 'idle', update: null })).to.deep.equal({
                supported: false,
                target: null,
                preheat: null,
                activeProfile: undefined,
            });
            expect(CT.parseMachine(null).supported).to.equal(false);
            expect(CT.parseMachine({ status: 'idle', machine: null }).supported).to.equal(false);
            expect(CT.parseMachine({ status: 'idle', machine: [] }).supported).to.equal(false);
        });

        it('tolerates missing or broken fields', () => {
            const r = CT.parseMachine({
                machine: { heater: { cup_tray_target: 'hot', preheat_percent: 140.4 }, active_profile: 'x' },
            });
            expect(r).to.deep.equal({ supported: true, target: null, preheat: 100, activeProfile: null });
            expect(CT.parseMachine({ machine: {} })).to.deep.equal({
                supported: true,
                target: null,
                preheat: null,
                activeProfile: undefined,
            });
            expect(
                CT.parseMachine({ machine: { heater: { cup_tray_target: 41.6 }, active_profile: null } }),
            ).to.include({
                target: 42,
                activeProfile: null,
            });
        });
    });

    describe('temperatures', () => {
        it('accepts 31 to 55 °C in whole degrees', () => {
            expect(CT.parseTemperature(42)).to.deep.equal({ value: 42 });
            expect(CT.parseTemperature('45')).to.deep.equal({ value: 45 });
            expect(CT.parseTemperature('45,4')).to.deep.equal({ value: 45 });
            expect(CT.parseTemperature(31)).to.deep.equal({ value: 31 });
            expect(CT.parseTemperature(55)).to.deep.equal({ value: 55 });
        });

        it('rejects other values', () => {
            for (const v of [30, 56, 0, -5, '', 'hot', null, undefined, true, NaN]) {
                expect(CT.parseTemperature(v), String(v)).to.have.property('error');
            }
        });

        it('uses 42 °C for an invalid setting', () => {
            expect(CT.configTemperature(50)).to.equal(50);
            expect(CT.configTemperature(undefined)).to.equal(42);
            expect(CT.configTemperature(70)).to.equal(42);
        });
    });

    describe('CupTrayTerm (schedule "activate")', () => {
        /** @param {number} [t0] - Start time */
        function make(t0 = 1000) {
            const clock = { t: t0 };
            return { clock, term: new CT.CupTrayTerm(() => clock.t) };
        }

        it('waits for the value of the machine, sets the temperature and restores it at the end of the window', () => {
            const { term } = make();
            term.begin('daily 06:30', 42, true);
            expect(term.active).to.equal(true);
            expect(term.onTarget(0)).to.equal(42);
            expect(term.onTarget(42)).to.equal(null); // reported again: nothing more to do
            expect(term.machineAsleep(42)).to.equal(null); // a window decides the end
            expect(term.windowEnded(42)).to.deep.equal({ label: 'daily 06:30', restore: 0, changed: false });
            expect(term.active).to.equal(false);
        });

        it('without window it ends when the machine falls asleep', () => {
            const { term } = make();
            term.begin('daily 06:30', 42, false);
            expect(term.onTarget(50)).to.equal(42);
            expect(term.windowEnded(42)).to.equal(null);
            expect(term.machineAsleep(42)).to.deep.equal({ label: 'daily 06:30', restore: 50, changed: false });
        });

        it('does not restore a value changed meanwhile', () => {
            const { term } = make();
            term.begin('daily 06:30', 42, true);
            term.onTarget(0);
            expect(term.windowEnded(48)).to.deep.equal({ label: 'daily 06:30', restore: null, changed: true });
        });

        it('sends nothing if the machine already has the temperature', () => {
            const { term } = make();
            term.begin('daily 06:30', 42, true);
            expect(term.onTarget(42)).to.equal(null);
            expect(term.windowEnded(42)).to.deep.equal({ label: 'daily 06:30', restore: null, changed: false });
        });

        it('restores nothing if the value of the machine was never read', () => {
            const { term } = make();
            term.begin('daily 06:30', 42, false);
            expect(term.machineAsleep(null)).to.deep.equal({ label: 'daily 06:30', restore: null, changed: false });
        });

        it('a further entry extends the term and keeps the value from before the first one', () => {
            const { term } = make();
            term.begin('daily 06:30', 42, false);
            expect(term.onTarget(0)).to.equal(42);
            term.begin('daily 06:40', 42, true);
            expect(term.onTarget(42)).to.equal(null);
            expect(term.machineAsleep(42)).to.equal(null); // now it has a window
            expect(term.windowEnded(42)).to.deep.equal({ label: 'daily 06:40', restore: 0, changed: false });
        });

        it('gives up waiting after 15 min', () => {
            const { clock, term } = make();
            term.begin('daily 06:30', 42, true);
            clock.t += CT.TERM_WAIT_MS - 1;
            expect(term.expire()).to.equal(null);
            clock.t += 1;
            expect(term.expire()).to.equal('daily 06:30');
            expect(term.active).to.equal(false);
        });

        it('does not expire once the value was read', () => {
            const { clock, term } = make();
            term.begin('daily 06:30', 42, true);
            term.onTarget(0);
            clock.t += CT.TERM_WAIT_MS * 2;
            expect(term.expire()).to.equal(null);
            expect(term.active).to.equal(true);
        });

        it('is cancelled by a manual change', () => {
            const { term } = make();
            expect(term.cancel()).to.equal(null);
            term.begin('daily 06:30', 42, true);
            term.onTarget(0);
            expect(term.cancel()).to.equal('daily 06:30');
            expect(term.windowEnded(42)).to.equal(null);
        });
    });
});
