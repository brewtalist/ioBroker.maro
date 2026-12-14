'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { expect } = require('chai');
const { OBJECT_NAMES, objectName } = require('../lib/objectNames');

const LANGS = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];
const mainJs = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const ioPackage = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'io-package.json'), 'utf8'));

/** @param {unknown} name - common.name of an object */
function expectAllLanguages(name) {
    expect(name).to.be.an('object');
    for (const lang of LANGS) {
        expect(name, lang).to.have.property(lang).that.is.a('string').and.not.empty;
    }
}

describe('object names', () => {
    it('are translated into all languages of ioBroker', () => {
        for (const [id, name] of Object.entries(OBJECT_NAMES)) {
            expect(id).to.be.a('string');
            expectAllLanguages(name);
        }
    });

    it('exist for every object created in main.js', () => {
        const ids = [...mainJs.matchAll(/objectName\('([\w.]+)'\)/g)].map(m => m[1]);
        expect(ids.length).to.be.greaterThan(20);
        for (const id of ids) {
            expect(OBJECT_NAMES, id).to.have.property(id);
        }
    });

    it('are all used in main.js', () => {
        for (const id of Object.keys(OBJECT_NAMES)) {
            expect(mainJs, id).to.include(`objectName('${id}')`);
        }
    });

    it('of the instance objects are translated into all languages', () => {
        for (const obj of ioPackage.instanceObjects) {
            expectAllLanguages(obj.common.name);
        }
    });

    it('throws for an unknown object', () => {
        expect(() => objectName('unknown.state')).to.throw('unknown.state');
    });
});
