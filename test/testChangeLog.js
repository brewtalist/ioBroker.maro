'use strict';

const { expect } = require('chai');
const { ProgressLog, describeCupTray } = require('../lib/changeLog');

describe('lib/changeLog', () => {
    it('describes the cup tray target', () => {
        expect(describeCupTray(45)).to.equal('45 °C');
        expect(describeCupTray(0)).to.equal('off');
        expect(describeCupTray(null)).to.equal('not reported');
    });

    it('logs the preheating progress only at its start, every quarter and its end', () => {
        const p = new ProgressLog();
        // a cold start as measured on 28.12.2026: one event per percent
        const lines = [];
        for (const v of [null, 0, 1, 2, 24, 25, 26, 49, 51, 74, 75, 99, null, null]) {
            const l = p.next(v);
            if (l) {
                lines.push(l);
            }
        }
        expect(lines).to.deep.equal([
            'Preheating progress: started at 0 %',
            'Preheating progress: 25 %',
            'Preheating progress: 51 %',
            'Preheating progress: 75 %',
            'Preheating progress: finished (last 99 %)',
        ]);
    });

    it('starts a warm machine at its first value and skips steps already passed', () => {
        const p = new ProgressLog();
        // a warm start: several percent per event
        expect(p.next(74)).to.equal('Preheating progress: started at 74 %');
        expect(p.next(76)).to.equal('Preheating progress: 76 %');
        expect(p.next(89)).to.equal(null);
        expect(p.next(null)).to.equal('Preheating progress: finished (last 89 %)');
    });

    it('starts anew after a reset', () => {
        const p = new ProgressLog();
        p.next(30);
        p.reset();
        expect(p.next(40)).to.equal('Preheating progress: started at 40 %');
    });
});
