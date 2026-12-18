'use strict';

/*
 * ioBroker adapter for MARO Model 1 espresso machines (local REST API, firmware 2.2+).
 * Unofficial, not affiliated with MARO Coffee Engineering GmbH.
 */

const utils = require('@iobroker/adapter-core');
const { MaroClient, RequestQueue, normalizeFingerprint, formatFingerprint } = require('./lib/maroClient');
const C = require('./lib/constants');
const { ScheduleRunner, normalizeEntries } = require('./lib/schedule');
const { objectName } = require('./lib/objectNames');
const { EventStreamRunner } = require('./lib/eventStream');

/**
 * Profile as delivered by the API (fields are not validated).
 *
 * @typedef {{id: unknown, name?: unknown, roaster?: unknown, coffee?: unknown, mode?: unknown}} Profile
 */

/**
 * Answer to a message of the configuration dialog.
 *
 * @typedef {{result?: string, error?: string, native?: Record<string, unknown>}} DialogAnswer
 */

const SCHEDULE_TICK_MS = 10000;

/** Options for extendObject: keep a name the user has changed */
const PRESERVE_NAME = { preserve: { common: ['name'] } };

/** Texts for answers to the configuration dialog (admin shows them as they are). */
/** Supported languages of the texts below (the languages of ioBroker) */
const UI_LANGS = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];

/** Answers to the configuration dialog, in all languages of ioBroker */
const TEXTS = {
    missingHost: {
        en: 'Please enter the address of the machine.',
        de: 'Bitte die Adresse der Maschine eintragen.',
        ru: 'Введите адрес кофемашины.',
        pt: 'Insira o endereço da máquina.',
        nl: 'Voer het adres van de machine in.',
        fr: "Veuillez saisir l'adresse de la machine.",
        it: "Inserire l'indirizzo della macchina.",
        es: 'Introduzca la dirección de la máquina.',
        pl: 'Wprowadź adres ekspresu.',
        uk: 'Введіть адресу кавомашини.',
        'zh-cn': '请输入咖啡机的地址。',
    },
    missingToken: {
        en: 'Please enter the API token.',
        de: 'Bitte den API-Token eintragen.',
        ru: 'Введите API-токен.',
        pt: 'Insira o token da API.',
        nl: 'Voer de API-token in.',
        fr: 'Veuillez saisir le jeton API.',
        it: 'Inserire il token API.',
        es: 'Introduzca el token de API.',
        pl: 'Wprowadź token API.',
        uk: 'Введіть API-токен.',
        'zh-cn': '请输入 API 令牌。',
    },
    invalidFingerprint: {
        en: 'The fingerprint is invalid (64 hex characters expected).',
        de: 'Der Fingerprint ist ungültig (64 Hex-Zeichen erwartet).',
        ru: 'Недопустимый отпечаток (ожидается 64 шестнадцатеричных символа).',
        pt: 'A impressão digital é inválida (são esperados 64 caracteres hexadecimais).',
        nl: 'De vingerafdruk is ongeldig (64 hexadecimale tekens verwacht).',
        fr: "L'empreinte est invalide (64 caractères hexadécimaux attendus).",
        it: "L'impronta non è valida (sono attesi 64 caratteri esadecimali).",
        es: 'La huella digital no es válida (se esperan 64 caracteres hexadecimales).',
        pl: 'Odcisk jest nieprawidłowy (oczekiwano 64 znaków szesnastkowych).',
        uk: 'Недійсний відбиток (очікується 64 шістнадцяткові символи).',
        'zh-cn': '指纹无效（需要 64 个十六进制字符）。',
    },
    testOk: {
        en: 'Connected ({api}). Status: {status}, {count} profiles, certificate: {cert}.',
        de: 'Verbunden ({api}). Status: {status}, {count} Profile, Zertifikat: {cert}.',
        ru: 'Подключено ({api}). Статус: {status}, профилей: {count}, сертификат: {cert}.',
        pt: 'Conectado ({api}). Status: {status}, {count} perfis, certificado: {cert}.',
        nl: 'Verbonden ({api}). Status: {status}, {count} profielen, certificaat: {cert}.',
        fr: 'Connecté ({api}). État : {status}, {count} profils, certificat : {cert}.',
        it: 'Connesso ({api}). Stato: {status}, {count} profili, certificato: {cert}.',
        es: 'Conectado ({api}). Estado: {status}, {count} perfiles, certificado: {cert}.',
        pl: 'Połączono ({api}). Stan: {status}, profile: {count}, certyfikat: {cert}.',
        uk: 'Підключено ({api}). Стан: {status}, профілів: {count}, сертифікат: {cert}.',
        'zh-cn': '已连接（{api}）。状态：{status}，{count} 个配置文件，证书：{cert}。',
    },
    testFailed: {
        en: 'Connection test failed: {error}',
        de: 'Verbindungstest fehlgeschlagen: {error}',
        ru: 'Проверка подключения не удалась: {error}',
        pt: 'O teste de conexão falhou: {error}',
        nl: 'Verbindingstest mislukt: {error}',
        fr: 'Le test de connexion a échoué : {error}',
        it: 'Test di connessione non riuscito: {error}',
        es: 'La prueba de conexión falló: {error}',
        pl: 'Test połączenia nie powiódł się: {error}',
        uk: 'Перевірка підключення не вдалася: {error}',
        'zh-cn': '连接测试失败：{error}',
    },
    unreachable: {
        en: 'Machine not reachable (switched off or wrong address?): {error}',
        de: 'Maschine nicht erreichbar (ausgeschaltet oder falsche Adresse?): {error}',
        ru: 'Кофемашина недоступна (выключена или неверный адрес?): {error}',
        pt: 'Máquina não acessível (desligada ou endereço errado?): {error}',
        nl: 'Machine niet bereikbaar (uitgeschakeld of verkeerd adres?): {error}',
        fr: 'Machine injoignable (éteinte ou mauvaise adresse ?) : {error}',
        it: 'Macchina non raggiungibile (spenta o indirizzo errato?): {error}',
        es: 'Máquina no accesible (¿apagada o dirección incorrecta?): {error}',
        pl: 'Ekspres nieosiągalny (wyłączony lub błędny adres?): {error}',
        uk: 'Кавомашина недоступна (вимкнена або неправильна адреса?): {error}',
        'zh-cn': '无法访问咖啡机（已关机或地址错误？）：{error}',
    },
    certInfo: {
        en: 'Fingerprint: {fingerprint}\nSubject: {subject}\nIssuer: {issuer}\nValid from: {validFrom}\nValid to: {validTo}\nNames: {altNames}\nIssued by the MARO Root CA: {rootCa}\nCustom fingerprint: {compare}',
        de: 'Fingerprint: {fingerprint}\nInhaber: {subject}\nAussteller: {issuer}\nGültig ab: {validFrom}\nGültig bis: {validTo}\nNamen: {altNames}\nAusgestellt von der MARO Root CA: {rootCa}\nEigener Fingerprint: {compare}',
        ru: 'Отпечаток: {fingerprint}\nВладелец: {subject}\nИздатель: {issuer}\nДействителен с: {validFrom}\nДействителен до: {validTo}\nИмена: {altNames}\nВыдан MARO Root CA: {rootCa}\nСобственный отпечаток: {compare}',
        pt: 'Impressão digital: {fingerprint}\nTitular: {subject}\nEmissor: {issuer}\nVálido de: {validFrom}\nVálido até: {validTo}\nNomes: {altNames}\nEmitido pela MARO Root CA: {rootCa}\nImpressão digital própria: {compare}',
        nl: 'Vingerafdruk: {fingerprint}\nHouder: {subject}\nUitgever: {issuer}\nGeldig vanaf: {validFrom}\nGeldig tot: {validTo}\nNamen: {altNames}\nUitgegeven door de MARO Root CA: {rootCa}\nEigen vingerafdruk: {compare}',
        fr: "Empreinte : {fingerprint}\nTitulaire : {subject}\nÉmetteur : {issuer}\nValide du : {validFrom}\nValide jusqu'au : {validTo}\nNoms : {altNames}\nÉmis par la MARO Root CA : {rootCa}\nEmpreinte personnalisée : {compare}",
        it: 'Impronta: {fingerprint}\nTitolare: {subject}\nEmittente: {issuer}\nValido dal: {validFrom}\nValido fino al: {validTo}\nNomi: {altNames}\nEmesso dalla MARO Root CA: {rootCa}\nImpronta personalizzata: {compare}',
        es: 'Huella digital: {fingerprint}\nTitular: {subject}\nEmisor: {issuer}\nVálido desde: {validFrom}\nVálido hasta: {validTo}\nNombres: {altNames}\nEmitido por la MARO Root CA: {rootCa}\nHuella digital propia: {compare}',
        pl: 'Odcisk: {fingerprint}\nWłaściciel: {subject}\nWystawca: {issuer}\nWażny od: {validFrom}\nWażny do: {validTo}\nNazwy: {altNames}\nWystawiony przez MARO Root CA: {rootCa}\nWłasny odcisk: {compare}',
        uk: 'Відбиток: {fingerprint}\nВласник: {subject}\nВидавець: {issuer}\nДійсний з: {validFrom}\nДійсний до: {validTo}\nІмена: {altNames}\nВиданий MARO Root CA: {rootCa}\nВласний відбиток: {compare}',
        'zh-cn':
            '指纹：{fingerprint}\n持有者：{subject}\n颁发者：{issuer}\n有效期自：{validFrom}\n有效期至：{validTo}\n名称：{altNames}\n由 MARO Root CA 签发：{rootCa}\n自定义指纹：{compare}',
    },
    certMatches: {
        en: 'matches',
        de: 'stimmt überein',
        ru: 'совпадает',
        pt: 'corresponde',
        nl: 'komt overeen',
        fr: 'correspond',
        it: 'corrisponde',
        es: 'coincide',
        pl: 'zgodny',
        uk: 'збігається',
        'zh-cn': '一致',
    },
    certDiffers: {
        en: 'DIFFERS',
        de: 'WEICHT AB',
        ru: 'ОТЛИЧАЕТСЯ',
        pt: 'DIFERENTE',
        nl: 'WIJKT AF',
        fr: 'DIFFÉRENT',
        it: 'DIVERSO',
        es: 'DIFERENTE',
        pl: 'RÓŻNY',
        uk: 'ВІДРІЗНЯЄТЬСЯ',
        'zh-cn': '不一致',
    },
    certReadFailed: {
        en: 'Could not read the certificate: {error}',
        de: 'Zertifikat konnte nicht gelesen werden: {error}',
        ru: 'Не удалось прочитать сертификат: {error}',
        pt: 'Não foi possível ler o certificado: {error}',
        nl: 'Certificaat kon niet worden gelezen: {error}',
        fr: 'Impossible de lire le certificat : {error}',
        it: 'Impossibile leggere il certificato: {error}',
        es: 'No se pudo leer el certificado: {error}',
        pl: 'Nie można odczytać certyfikatu: {error}',
        uk: 'Не вдалося прочитати сертифікат: {error}',
        'zh-cn': '无法读取证书：{error}',
    },
    certNothingToAdopt: {
        en: 'Please read the certificate of the machine first.',
        de: 'Bitte zuerst das Zertifikat der Maschine anzeigen lassen.',
        ru: 'Сначала нажмите «Показать сертификат кофемашины».',
        pt: 'Primeiro clique em "Mostrar o certificado da máquina".',
        nl: 'Klik eerst op "Certificaat van de machine tonen".',
        fr: "Cliquez d'abord sur « Afficher le certificat de la machine ».",
        it: 'Fare prima clic su "Mostra il certificato della macchina".',
        es: 'Primero haga clic en "Mostrar el certificado de la máquina".',
        pl: 'Najpierw kliknij „Pokaż certyfikat ekspresu”.',
        uk: 'Спочатку натисніть «Показати сертифікат кавомашини».',
        'zh-cn': '请先点击“显示咖啡机的证书”。',
    },
    certIsStandard: {
        en: 'This certificate is issued by the MARO Root CA and trusted anyway. No custom fingerprint is needed.',
        de: 'Dieses Zertifikat ist von der MARO Root CA ausgestellt und wird ohnehin vertraut. Ein eigener Fingerprint ist nicht nötig.',
        ru: 'Этот сертификат выдан MARO Root CA и считается доверенным в любом случае. Собственный отпечаток не нужен.',
        pt: 'Este certificado é emitido pela MARO Root CA e já é confiável. Não é necessária uma impressão digital própria.',
        nl: 'Dit certificaat is uitgegeven door de MARO Root CA en wordt sowieso vertrouwd. Een eigen vingerafdruk is niet nodig.',
        fr: "Ce certificat est émis par la MARO Root CA et est de toute façon approuvé. Aucune empreinte personnalisée n'est nécessaire.",
        it: "Questo certificato è emesso dalla MARO Root CA ed è comunque attendibile. Non serve un'impronta personalizzata.",
        es: 'Este certificado está emitido por la MARO Root CA y ya es de confianza. No se necesita una huella digital propia.',
        pl: 'Ten certyfikat jest wystawiony przez MARO Root CA i jest zaufany. Własny odcisk nie jest potrzebny.',
        uk: 'Цей сертифікат виданий MARO Root CA і вважається довіреним у будь-якому разі. Власний відбиток не потрібен.',
        'zh-cn': '此证书由 MARO Root CA 签发，本来就受信任。无需自定义指纹。',
    },
    certAdopted: {
        en: 'Fingerprint adopted. Please save the settings.',
        de: 'Fingerprint übernommen. Bitte die Einstellungen speichern.',
        ru: 'Отпечаток принят. Сохраните настройки.',
        pt: 'Impressão digital adotada. Salve as configurações.',
        nl: 'Vingerafdruk overgenomen. Sla de instellingen op.',
        fr: 'Empreinte adoptée. Veuillez enregistrer les paramètres.',
        it: 'Impronta adottata. Salvare le impostazioni.',
        es: 'Huella digital adoptada. Guarde la configuración.',
        pl: 'Odcisk przyjęty. Zapisz ustawienia.',
        uk: 'Відбиток прийнято. Збережіть налаштування.',
        'zh-cn': '已采用指纹。请保存设置。',
    },
    certReset: {
        en: 'Custom fingerprint removed: only certificates of the MARO Root CA are trusted. Please save the settings.',
        de: 'Eigener Fingerprint entfernt: Es wird nur noch Zertifikaten der MARO Root CA vertraut. Bitte die Einstellungen speichern.',
        ru: 'Собственный отпечаток удалён: доверие только сертификатам MARO Root CA. Сохраните настройки.',
        pt: 'Impressão digital própria removida: só os certificados da MARO Root CA são confiáveis. Salve as configurações.',
        nl: 'Eigen vingerafdruk verwijderd: alleen certificaten van de MARO Root CA worden vertrouwd. Sla de instellingen op.',
        fr: 'Empreinte personnalisée supprimée : seuls les certificats de la MARO Root CA sont approuvés. Veuillez enregistrer les paramètres.',
        it: 'Impronta personalizzata rimossa: sono attendibili solo i certificati della MARO Root CA. Salvare le impostazioni.',
        es: 'Huella digital propia eliminada: solo se confía en los certificados de la MARO Root CA. Guarde la configuración.',
        pl: 'Własny odcisk usunięty: zaufane są tylko certyfikaty MARO Root CA. Zapisz ustawienia.',
        uk: 'Власний відбиток видалено: довіряються лише сертифікати MARO Root CA. Збережіть налаштування.',
        'zh-cn': '已删除自定义指纹：仅信任 MARO Root CA 的证书。请保存设置。',
    },
    apiV1: {
        en: 'API v1 with live updates',
        de: 'API v1 mit Live-Updates',
        ru: 'API v1 с обновлениями в реальном времени',
        pt: 'API v1 com atualizações em tempo real',
        nl: 'API v1 met live-updates',
        fr: 'API v1 avec mises à jour en direct',
        it: 'API v1 con aggiornamenti in tempo reale',
        es: 'API v1 con actualizaciones en vivo',
        pl: 'API v1 z aktualizacjami na żywo',
        uk: 'API v1 з оновленнями в реальному часі',
        'zh-cn': 'API v1，实时更新',
    },
    apiLegacy: {
        en: 'API without version, firmware 2.2.0',
        de: 'API ohne Version, Firmware 2.2.0',
        ru: 'API без версии, прошивка 2.2.0',
        pt: 'API sem versão, firmware 2.2.0',
        nl: 'API zonder versie, firmware 2.2.0',
        fr: 'API sans version, micrologiciel 2.2.0',
        it: 'API senza versione, firmware 2.2.0',
        es: 'API sin versión, firmware 2.2.0',
        pl: 'API bez wersji, oprogramowanie 2.2.0',
        uk: 'API без версії, прошивка 2.2.0',
        'zh-cn': '无版本 API，固件 2.2.0',
    },
    certViaRootCa: {
        en: 'issued by the MARO Root CA',
        de: 'ausgestellt von der MARO Root CA',
        ru: 'выдан MARO Root CA',
        pt: 'emitido pela MARO Root CA',
        nl: 'uitgegeven door de MARO Root CA',
        fr: 'émis par la MARO Root CA',
        it: 'emesso dalla MARO Root CA',
        es: 'emitido por la MARO Root CA',
        pl: 'wystawiony przez MARO Root CA',
        uk: 'виданий MARO Root CA',
        'zh-cn': '由 MARO Root CA 签发',
    },
    certViaCustom: {
        en: 'custom fingerprint',
        de: 'eigener Fingerprint',
        ru: 'собственный отпечаток',
        pt: 'impressão digital própria',
        nl: 'eigen vingerafdruk',
        fr: 'empreinte personnalisée',
        it: 'impronta personalizzata',
        es: 'huella digital propia',
        pl: 'własny odcisk',
        uk: 'власний відбиток',
        'zh-cn': '自定义指纹',
    },
    certYes: {
        en: 'yes',
        de: 'ja',
        ru: 'да',
        pt: 'sim',
        nl: 'ja',
        fr: 'oui',
        it: 'sì',
        es: 'sí',
        pl: 'tak',
        uk: 'так',
        'zh-cn': '是',
    },
    certNo: {
        en: 'NO ({reason})',
        de: 'NEIN ({reason})',
        ru: 'НЕТ ({reason})',
        pt: 'NÃO ({reason})',
        nl: 'NEE ({reason})',
        fr: 'NON ({reason})',
        it: 'NO ({reason})',
        es: 'NO ({reason})',
        pl: 'NIE ({reason})',
        uk: 'НІ ({reason})',
        'zh-cn': '否（{reason}）',
    },
    certNoCustom: {
        en: 'none',
        de: 'keiner',
        ru: 'нет',
        pt: 'nenhuma',
        nl: 'geen',
        fr: 'aucune',
        it: 'nessuna',
        es: 'ninguna',
        pl: 'brak',
        uk: 'немає',
        'zh-cn': '无',
    },
};

/**
 * Replaces {name} placeholders
 *
 * @param {string} txt - Text with placeholders
 * @param {Record<string, unknown>} [vars] - Values
 * @returns {string} Text
 */
function fill(txt, vars) {
    return txt.replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] !== undefined ? String(vars[k]) : m));
}

/**
 * Clamps a configuration value into its allowed range.
 *
 * @param {unknown} val - Configured value
 * @param {{min: number, max: number, def: number}} lim - Limits
 * @returns {number} Valid value
 */
function clamp(val, lim) {
    const n = Number(val);
    if (!Number.isFinite(n)) {
        return lim.def;
    }
    return Math.min(lim.max, Math.max(lim.min, n));
}

class Maro extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    constructor(options) {
        super({
            ...options,
            name: 'maro',
        });

        /** Timers of the adapter: js-controller clears them when the adapter stops */
        this.timerFns = {
            setTimeout: (/** @type {() => void} */ cb, /** @type {number} */ ms) => this.setTimeout(cb, ms),
            clearTimeout: (/** @type {unknown} */ handle) =>
                this.clearTimeout(/** @type {ioBroker.Timeout | undefined} */ (handle)),
            delay: (/** @type {number} */ ms) => this.delay(ms),
        };
        this.queue = new RequestQueue({
            minGapMs: C.FIXED.minGapMs,
            coolDownMs: C.FIXED.coolDownMs,
            maxLength: C.FIXED.maxQueueLength,
            timers: this.timerFns,
        });
        /** a profile request is waiting or running (avoids duplicate requests) */
        this.profilesPending = false;
        this.lastProfilesAt = 0;
        /** @type {MaroClient | null} */
        this.client = null;
        /** @type {Set<MaroClient>} short-lived clients of the configuration dialog */
        this.tempClients = new Set();
        this.uiLang = 'en';
        this.stopping = false;
        /** Effective settings (validated in onReady) */
        this.settings = {
            host: '',
            port: 443,
            token: '',
            fingerprint: '',
            pollBrewMs: C.LIMITS.pollBrewSec.def * 1000,
            pollAwakeMs: C.LIMITS.pollAwakeSec.def * 1000,
            pollSleepMs: C.LIMITS.pollSleepSec.def * 1000,
            pollFaultMs: C.LIMITS.pollFaultSec.def * 1000,
            minBrewMs: C.LIMITS.minBrewSec.def * 1000,
        };

        /** @type {'unconfigured'|'ok'|'offline'|'error'} */
        this.mode = 'ok';
        /** @type {string | null} last real status of the machine, null = unknown */
        this.lastStatus = null;
        /** @type {string | null} last real status before an outage */
        this.lastKnownStatus = null;
        this.failCount = 0;
        this.offlineSince = 0;
        /** reason of the current outage (error text of the last failed request) */
        this.offlineReason = '';
        /** @type {boolean | null} last value written to status.awake */
        this.awakeValue = null;
        /** polling is slowed down by this factor after slow answers or single failures (1 = normal) */
        this.slowFactor = 1;
        /** @type {Record<string, string>} last warned message per area */
        this.lastWarn = {};
        this.certNotified = false;

        /** @type {{active: string | null, profiles: Profile[]}} */
        this.profileCache = { active: null, profiles: [] };
        this.profileStatesJson = '';

        /** partial = start not observed (adapter start or return from a fault while brewing): not counted */
        this.brew = { active: false, start: 0, partial: false };
        this.brewCount = 0;

        /** @type {ioBroker.Timeout | undefined} */
        this.statusTimer = undefined;
        /** @type {ioBroker.Timeout | undefined} */
        this.profilesTimer = undefined;
        /** @type {ScheduleRunner | null} */
        this.schedule = null;
        /** @type {ioBroker.Interval | undefined} */
        this.scheduleTimer = undefined;

        /** @type {'events'|'v1-polling'|'legacy'|null} how the adapter talks to the machine (state info.api) */
        this.apiMode = null;
        /** status and profiles are polled (firmware 2.2.0, or live updates not available) */
        this.polling = false;
        /** @type {EventStreamRunner | null} live updates (API v1) */
        this.stream = null;
        /** the API of the machine is being determined */
        this.detecting = false;
        this.connectFailures = 0;
        /** @type {ioBroker.Timeout | undefined} next attempt to determine the API */
        this.connectTimer = undefined;
        /** @type {ioBroker.Timeout | undefined} next attempt to use live updates while polling */
        this.streamRetryTimer = undefined;
        /** events are processed one after another */
        this.eventChain = Promise.resolve();
        /** @type {Set<string>} names of unknown events already logged */
        this.unknownEvents = new Set();
        /** @type {string | null} last value of status.update */
        this.updateValue = null;
        /** @type {string} app version of the machine, '' if unknown */
        this.appVersion = '';

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    // ------------------------------------------------------------------ start / stop

    async onReady() {
        await this.setStateAsync('info.connection', false, true);
        try {
            const sys = await this.getForeignObjectAsync('system.config');
            const lang = sys && sys.common && sys.common.language;
            this.uiLang = typeof lang === 'string' && UI_LANGS.includes(lang) ? lang : 'en';
        } catch {
            this.uiLang = 'en';
        }

        const cfg = /** @type {Record<string, unknown>} */ (this.config);
        this.settings = {
            host: String(cfg.host || '').trim(),
            port: Number(cfg.port) > 0 && Number(cfg.port) < 65536 ? Number(cfg.port) : 443,
            token: String(cfg.token || '').trim(),
            fingerprint: normalizeFingerprint(cfg.certFingerprint),
            pollBrewMs: clamp(cfg.pollBrewSec, C.LIMITS.pollBrewSec) * 1000,
            pollAwakeMs: clamp(cfg.pollAwakeSec, C.LIMITS.pollAwakeSec) * 1000,
            pollSleepMs: clamp(cfg.pollSleepSec, C.LIMITS.pollSleepSec) * 1000,
            pollFaultMs: clamp(cfg.pollFaultSec, C.LIMITS.pollFaultSec) * 1000,
            minBrewMs: clamp(cfg.minBrewSec, C.LIMITS.minBrewSec) * 1000,
        };

        await this.createObjects();
        this.subscribeStates('status.awake');
        this.subscribeStates('profile.active');
        this.subscribeStates('brew.countReset');
        this.subscribeStates('schedule.enabled');
        this.subscribeStates('schedule.skipNext');

        const countState = await this.getStateAsync('brew.count');
        this.brewCount = countState && Number.isFinite(Number(countState.val)) ? Number(countState.val) : 0;
        const awakeState = await this.getStateAsync('status.awake');
        this.awakeValue = awakeState ? !!awakeState.val : null;
        await this.setChanged('brew.running', false);

        // Up to 0.3.x the certificate of firmware 2.2 was pinned by default. It is issued by the MARO Root CA,
        // which is verified now, so this value no longer counts as a custom fingerprint.
        if (this.settings.fingerprint === normalizeFingerprint(C.DEFAULT_FINGERPRINT)) {
            this.settings.fingerprint = '';
            // remove it from the settings once, so the dialog does not show it as custom fingerprint;
            // js-controller restarts the instance after the change
            try {
                await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
                    native: { certFingerprint: '', certCustomSince: '' },
                });
                this.log.info(
                    'Settings migrated: the certificate is verified via the MARO Root CA now, the pinned standard fingerprint was removed. The instance restarts.',
                );
                return;
            } catch (err) {
                this.log.warn(
                    `Could not remove the standard fingerprint from the settings: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        }
        if (
            !this.settings.fingerprint &&
            String(cfg.certFingerprint || '').trim() &&
            !normalizeFingerprint(cfg.certFingerprint)
        ) {
            this.log.warn('Custom certificate fingerprint invalid (64 hex characters expected), ignored.');
        }
        const custom = !!this.settings.fingerprint;

        if (!this.settings.host || !this.settings.token) {
            this.mode = 'unconfigured';
            const missing = [!this.settings.host && 'address', !this.settings.token && 'API token']
                .filter(Boolean)
                .join(' and ');
            const msg = `Not configured: ${missing} required. Please open the instance settings.`;
            this.log.error(msg);
            await this.setStateAsync('info.lastError', msg, true);
            await this.setChanged('status.state', C.STATUS_UNCONFIGURED);
            return;
        }
        if (custom) {
            this.log.info(
                `Certificates of the MARO Root CA and the custom fingerprint ${formatFingerprint(this.settings.fingerprint)} are trusted.`,
            );
        }

        this.client = this.createClient(
            this.settings.host,
            this.settings.port,
            this.settings.token,
            this.settings.fingerprint,
        );

        await this.connect();
        if (this.stopping) {
            return;
        }
        await this.setupSchedule();
    }

    // ------------------------------------------------------------------ API version and live updates

    /**
     * Determines which API the machine serves and starts the matching way of updating: live updates with
     * API v1 (firmware 2.2.1 or newer), polling with firmware 2.2.0. While the machine cannot be reached,
     * this is repeated with growing delay (1 s to 60 s, as the reconnects of the live updates).
     */
    async connect() {
        if (!this.client || this.stopping || this.detecting) {
            return;
        }
        this.detecting = true;
        this.stopUpdates();
        let det;
        try {
            det = await this.client.detectApi();
        } catch (err) {
            this.detecting = false;
            if (this.stopping) {
                return;
            }
            if (err.kind === 'unreachable') {
                this.failCount = C.FIXED.toleratedFailures;
                await this.goOffline(err);
            } else {
                await this.goError('Connection', err);
            }
            this.scheduleConnect(err.kind !== 'unreachable');
            return;
        }
        this.detecting = false;
        this.connectFailures = 0;
        if (this.stopping) {
            return;
        }
        if (det.api === 'v1') {
            await this.applyInfo(det.info);
            await this.setApiMode('events');
            this.startStream();
        } else {
            await this.applyInfo(null);
            await this.setApiMode('legacy');
            await this.startPolling();
        }
    }

    /**
     * Next attempt to determine the API.
     *
     * @param {boolean} slow - Use the maximum delay (the machine answers, but refuses the requests)
     */
    scheduleConnect(slow) {
        if (this.stopping || this.connectTimer) {
            return;
        }
        const { reconnectMinMs, reconnectMaxMs } = C.FIXED;
        const base = slow ? reconnectMaxMs : Math.min(reconnectMaxMs, reconnectMinMs * 2 ** this.connectFailures);
        this.connectFailures++;
        const delay = Math.round(base * (0.5 + 0.5 * Math.random()));
        this.connectTimer = this.setTimeout(() => {
            this.connectTimer = undefined;
            void this.connect().catch(e => this.logUnexpected('Connection', e));
        }, delay);
    }

    /**
     * Checks the API of the machine again, e.g. after a firmware update.
     *
     * @param {string} reason - Reason for the log
     */
    async reconnect(reason) {
        if (this.stopping || this.detecting) {
            return;
        }
        this.log.info(`${reason}: checking the API of the machine again.`);
        await this.connect();
    }

    /**
     * @param {'events'|'v1-polling'|'legacy'} mode - How the adapter talks to the machine
     */
    async setApiMode(mode) {
        if (mode !== this.apiMode) {
            const txt = {
                events: 'API v1: live updates of the machine are used, no polling.',
                'v1-polling': 'API v1 without live updates: status and profiles are polled.',
                legacy: 'API without version (firmware 2.2.0): status and profiles are polled.',
            };
            this.log.info(txt[mode]);
        }
        this.apiMode = mode;
        await this.setChanged('info.api', mode);
    }

    /** Stops polling, live updates and pending attempts */
    stopUpdates() {
        this.stopPolling();
        if (this.stream) {
            this.stream.stop();
        }
        if (this.streamRetryTimer) {
            this.clearTimeout(this.streamRetryTimer);
            this.streamRetryTimer = undefined;
        }
        if (this.connectTimer) {
            this.clearTimeout(this.connectTimer);
            this.connectTimer = undefined;
        }
    }

    /** Starts polling: first status and profiles at once, then by the configured intervals */
    async startPolling() {
        this.polling = true;
        await this.updateStatus();
        if (this.stopping || !this.polling) {
            return;
        }
        if (this.mode === 'ok') {
            const lines = await this.updateProfiles();
            this.log.info(
                `Connected to ${this.settings.host}, status ${this.lastStatus}${lines ? `, ${lines.length} profiles` : ''}`,
            );
        }
        this.scheduleStatus();
        this.scheduleProfiles();
    }

    stopPolling() {
        this.polling = false;
        if (this.statusTimer) {
            this.clearTimeout(this.statusTimer);
            this.statusTimer = undefined;
        }
        if (this.profilesTimer) {
            this.clearTimeout(this.profilesTimer);
            this.profilesTimer = undefined;
        }
    }

    /** Opens the live updates (API v1) and keeps them open */
    startStream() {
        if (!this.client || this.stopping) {
            return;
        }
        if (!this.stream) {
            this.stream = new EventStreamRunner({
                open: handlers => /** @type {MaroClient} */ (this.client).openEventStream(handlers),
                timers: this.timerFns,
                minDelayMs: C.FIXED.reconnectMinMs,
                maxDelayMs: C.FIXED.reconnectMaxMs,
                onConnected: () => this.queueEvent(() => this.onStreamConnected()),
                onEvent: ev => this.queueEvent(() => this.onStreamEvent(ev)),
                onEnd: (err, wasConnected) => this.onStreamEnd(err, wasConnected),
            });
        }
        this.stream.start();
    }

    /**
     * Events are processed strictly one after another.
     *
     * @param {() => Promise<void>} fn - Work
     */
    queueEvent(fn) {
        this.eventChain = this.eventChain
            .then(() => (this.stopping ? undefined : fn()))
            .catch(e => this.logUnexpected('Events', e));
    }

    async onStreamConnected() {
        if (this.apiMode === 'v1-polling') {
            this.stopPolling();
            if (this.streamRetryTimer) {
                this.clearTimeout(this.streamRetryTimer);
                this.streamRetryTimer = undefined;
            }
            await this.setApiMode('events');
        }
        this.log.debug('Live updates connected');
        // the firmware may have changed (e.g. after an update): read the versions again
        await this.refreshInfo();
    }

    /**
     * @param {import('./lib/sseParser').ServerSentEvent} ev - Event of the machine
     */
    async onStreamEvent(ev) {
        if (ev.event !== 'status' && ev.event !== 'profiles') {
            // the API demands that clients ignore unknown events
            if (!this.unknownEvents.has(ev.event)) {
                this.unknownEvents.add(ev.event);
                this.log.debug(`Unknown event "${ev.event}" ignored`);
            }
            return;
        }
        let data;
        try {
            data = JSON.parse(ev.data);
        } catch {
            await this.warnOnce('Events', `invalid data in event "${ev.event}"`);
            return;
        }
        if (ev.event === 'status') {
            if (!(await this.applyStatus(data && data.status))) {
                await this.warnOnce('Events', 'status event without status value');
                return;
            }
            await this.applyUpdate(data.update);
            await this.markOk();
        } else {
            await this.applyProfiles(data);
            if (this.lastWarn.Profiles) {
                delete this.lastWarn.Profiles;
                this.log.info('Profiles readable again.');
            }
        }
        if (this.lastWarn.Events) {
            delete this.lastWarn.Events;
        }
    }

    /**
     * The live updates ended; decides how to go on (as the MARO python library: reconnect with growing
     * delay; token or certificate rejected: retry slowly; live updates refused: poll meanwhile).
     *
     * @param {import('./lib/maroClient').MaroError} err - Reason
     * @param {boolean} wasConnected - Events had arrived on this stream
     * @returns {'retry'|'slow'|'stop'} How to go on
     */
    onStreamEnd(err, wasConnected) {
        if (this.stopping || err.kind === 'stopped') {
            return 'stop';
        }
        if (err.kind === 'unreachable') {
            if (this.apiMode === 'v1-polling') {
                // a retry while polling failed: keep polling
                this.queueEvent(async () => this.scheduleStreamRetry());
                return 'stop';
            }
            this.queueEvent(async () => {
                this.failCount++;
                if (this.mode !== 'offline') {
                    this.log.debug(
                        `Live updates ${wasConnected ? 'interrupted' : 'not connected'} (${this.failCount}/${C.FIXED.toleratedFailures}): ${err.message}`,
                    );
                }
                // only after several failures, so a single WLAN dropout does not flip the state
                if (this.failCount >= C.FIXED.toleratedFailures) {
                    await this.goOffline(err);
                }
            });
            return 'retry';
        }
        if (err.kind === 'auth' || err.kind === 'certificate') {
            this.queueEvent(() => this.goError('Events', err));
            return 'slow';
        }
        if (err.kind === 'moved') {
            this.queueEvent(() => this.reconnect(`Live updates moved (${err.message})`));
            return 'stop';
        }
        // the machine answers, but refuses the live updates: poll meanwhile
        this.queueEvent(() => this.fallbackToPolling(err));
        return 'stop';
    }

    /**
     * Live updates not available although the machine answers: poll with API v1 and retry every 5 min.
     *
     * @param {Error} err - Reason
     */
    async fallbackToPolling(err) {
        if (this.stopping) {
            return;
        }
        if (this.apiMode !== 'v1-polling') {
            this.log.warn(
                `Live updates not available (${err.message}): polling until they work again (retry every ${C.FIXED.streamRetryMs / 60000} min).`,
            );
            await this.setApiMode('v1-polling');
            await this.startPolling();
        }
        this.scheduleStreamRetry();
    }

    scheduleStreamRetry() {
        if (this.stopping || this.streamRetryTimer || this.apiMode !== 'v1-polling') {
            return;
        }
        this.streamRetryTimer = this.setTimeout(() => {
            this.streamRetryTimer = undefined;
            if (!this.stopping && this.apiMode === 'v1-polling') {
                this.startStream();
            }
        }, C.FIXED.streamRetryMs);
    }

    /** Reads the machine info (API v1) again; failures are only logged */
    async refreshInfo() {
        if (!this.client || this.stopping || this.apiMode === 'legacy') {
            return;
        }
        try {
            const info = await this.client.getInfo();
            if (!this.stopping) {
                await this.applyInfo(info);
            }
        } catch (err) {
            if (!this.stopping) {
                this.log.debug(`Machine info not readable: ${err.message}`);
            }
        }
    }

    /**
     * @param {Record<string, unknown> | null} info - Answer of /api/v1/info, null with firmware 2.2.0
     */
    async applyInfo(info) {
        const txt = v => (typeof v === 'string' ? v.trim() : '');
        const app = txt(info && info.app_version);
        const os = txt(info && info.os_version);
        if (info && app && app !== this.appVersion) {
            this.log.info(`Machine ${txt(info.id) || '?'}: app ${app}, OS ${os || '?'}`);
        }
        this.appVersion = app;
        await this.setChanged('info.machineId', txt(info && info.id));
        await this.setChanged('info.appVersion', app);
        await this.setChanged('info.osVersion', os);
    }

    /**
     * @param {unknown} raw - "update" of the status (API v1): downloading, ready, installing or null
     */
    async applyUpdate(raw) {
        const val = typeof raw === 'string' ? raw.trim() : '';
        if (val !== this.updateValue) {
            if (val === 'ready') {
                this.log.info(
                    'A firmware update is ready on the machine; it is installed once confirmed at the machine.',
                );
            } else if (val === 'installing') {
                this.log.info('A firmware update is being installed on the machine.');
            } else if (val && !C.UPDATE_STATES.includes(val)) {
                this.log.debug(`Unknown update state "${val}"`);
            }
            this.updateValue = val;
        }
        await this.setChanged('status.update', val);
    }

    // ------------------------------------------------------------------ wake-up schedule

    /** Creates the schedule runner from the configuration and starts its timer. */
    async setupSchedule() {
        const cfg = /** @type {Record<string, unknown>} */ (this.config);
        const { entries, problems } = normalizeEntries(cfg.schedule);
        for (const p of problems) {
            this.log.warn(`Wake-up schedule: ${p}, entry ignored.`);
        }

        // schedule.enabled: a change of the switch in the settings wins, otherwise the state keeps its value
        // (so scripts can switch the schedule without restarting the adapter)
        const configEnabled = !!cfg.scheduleEnabled;
        const obj = await this.getObjectAsync('schedule.enabled');
        const st = await this.getStateAsync('schedule.enabled');
        let enabled = configEnabled;
        if (
            obj &&
            obj.native &&
            obj.native.configValue === configEnabled &&
            st &&
            st.val !== null &&
            st.val !== undefined
        ) {
            enabled = !!st.val;
        }
        if (!obj || !obj.native || obj.native.configValue !== configEnabled) {
            await this.extendObjectAsync('schedule.enabled', { native: { configValue: configEnabled } });
        }
        await this.setStateAsync('schedule.enabled', enabled, true);
        const skip = await this.getStateAsync('schedule.skipNext');

        this.schedule = new ScheduleRunner({
            lang: this.uiLang,
            log: {
                info: m => !this.stopping && this.log.info(m),
                warn: m => !this.stopping && this.log.warn(m),
                debug: m => !this.stopping && this.log.debug(m),
            },
            getMachine: () => ({ reachable: this.mode === 'ok', status: this.lastStatus }),
            refresh: () => this.updateStatus(),
            wake: () => this.scheduleAction('preheat'),
            sleep: () => this.scheduleAction('sleep'),
            onSkipConsumed: () =>
                void this.setStateAsync('schedule.skipNext', false, true).catch(e => this.logUnexpected('Schedule', e)),
        });
        this.schedule.setEntries(entries);
        this.schedule.setEnabled(enabled);
        this.schedule.setSkipNext(!!(skip && skip.val));
        if (enabled) {
            this.log.info(`Wake-up schedule active with ${entries.length} entries.`);
        }
        await this.updateScheduleStates();
        this.scheduleTimer = this.setInterval(() => void this.scheduleTick(), SCHEDULE_TICK_MS);
    }

    async scheduleTick() {
        if (!this.schedule || this.stopping) {
            return;
        }
        try {
            await this.schedule.tick();
            await this.updateScheduleStates();
        } catch (e) {
            this.log.error(`Wake-up schedule failed unexpectedly: ${e.message}`);
        }
    }

    async updateScheduleStates() {
        if (!this.schedule || this.stopping) {
            return;
        }
        const v = this.schedule.view();
        await this.setChanged('schedule.active', v.active);
        await this.setChanged('schedule.current', v.current);
        await this.setChanged('schedule.next', v.next);
    }

    /**
     * Action of the schedule; throws on failure.
     *
     * @param {'preheat'|'sleep'} action - Action
     */
    async scheduleAction(action) {
        const blocker = this.commandBlocker();
        if (blocker || !this.client) {
            throw new Error(blocker || 'no client');
        }
        const res = await this.client.setAction(action);
        if (this.stopping) {
            return;
        }
        await this.applyStatus(res.status);
        this.scheduleStatus(); // poll with the interval of the new status
    }

    /**
     * @param {() => void} callback - Callback
     */
    onUnload(callback) {
        try {
            this.stopping = true;
            this.stopUpdates();
            if (this.scheduleTimer) {
                this.clearInterval(this.scheduleTimer);
            }
            if (this.client) {
                this.client.destroy();
            }
            for (const c of this.tempClients) {
                c.destroy();
            }
            this.queue.destroy();
            this.tempClients.clear();
            // the machine is no longer watched: no connection and no brew in progress
            Promise.all([
                this.setStateAsync('info.connection', false, true),
                this.setStateAsync('brew.running', false, true),
            ])
                .catch(() => undefined)
                .finally(() => callback());
        } catch {
            callback();
        }
    }

    /**
     * @param {string} host - Host
     * @param {number} port - Port
     * @param {string} token - Token
     * @param {string} fingerprint - Custom fingerprint ('' = only certificates of the MARO Root CA)
     * @returns {MaroClient} Client sharing the request queue of this instance
     */
    createClient(host, port, token, fingerprint) {
        return new MaroClient({
            host,
            port,
            token,
            fingerprint,
            timeoutMs: C.FIXED.timeoutMs,
            streamReadTimeoutMs: C.FIXED.streamReadTimeoutMs,
            retryDelayMs: C.FIXED.retryDelayMs,
            queue: this.queue,
            timers: this.timerFns,
            onTiming: (method, path, result, ms) => {
                if (!this.stopping) {
                    this.log.debug(`${method} ${path}: ${result} in ${ms} ms`);
                }
            },
        });
    }

    /**
     * Writes an acknowledged value with quality "good" if value, ack or quality differ from the stored state.
     * (A default value created by js-controller has quality 0x20 and is replaced this way, even if the value is equal.)
     *
     * @param {string} id - State id
     * @param {ioBroker.StateValue} val - Value
     */
    async setChanged(id, val) {
        await this.setStateChangedAsync(id, { val, ack: true, q: 0 });
    }

    // ------------------------------------------------------------------ objects

    async createObjects() {
        /** @type {Array<[string, ioBroker.StringOrTranslated]>} */
        const channels = [
            ['info', objectName('info')],
            ['status', objectName('status')],
            ['profile', objectName('profile')],
            ['brew', objectName('brew')],
            ['schedule', objectName('schedule')],
        ];
        for (const [id, name] of channels) {
            await this.extendObjectAsync(id, { type: 'channel', common: { name }, native: {} }, PRESERVE_NAME);
        }

        /** @type {Record<string, string>} */
        const stateLabels = {};
        for (const s of [...C.API_STATUSES, C.STATUS_OFFLINE, C.STATUS_ERROR, C.STATUS_UNCONFIGURED]) {
            stateLabels[s] = C.STATUS_LABELS[s] || s;
        }

        /** @type {Array<[string, Partial<ioBroker.StateCommon>]>} */
        const states = [
            [
                'info.lastError',
                {
                    name: objectName('info.lastError'),
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    def: '',
                },
            ],
            [
                'info.certificate',
                {
                    name: objectName('info.certificate'),
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    def: 'standard',
                    states: { standard: 'MARO Root CA', custom: 'custom fingerprint' },
                },
            ],
            [
                'info.api',
                {
                    name: objectName('info.api'),
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    def: '',
                    states: C.API_MODE_LABELS,
                },
            ],
            [
                'info.machineId',
                {
                    name: objectName('info.machineId'),
                    type: 'string',
                    role: 'info.name',
                    read: true,
                    write: false,
                    def: '',
                },
            ],
            [
                'info.appVersion',
                {
                    name: objectName('info.appVersion'),
                    type: 'string',
                    role: 'info.firmware',
                    read: true,
                    write: false,
                    def: '',
                },
            ],
            [
                'info.osVersion',
                {
                    name: objectName('info.osVersion'),
                    type: 'string',
                    role: 'info.firmware',
                    read: true,
                    write: false,
                    def: '',
                },
            ],
            [
                'status.state',
                {
                    name: objectName('status.state'),
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    def: '',
                    states: stateLabels,
                },
            ],
            [
                'status.awake',
                {
                    name: objectName('status.awake'),
                    type: 'boolean',
                    role: 'switch',
                    read: true,
                    write: true,
                    def: false,
                },
            ],
            [
                'status.update',
                {
                    name: objectName('status.update'),
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    def: '',
                    states: C.UPDATE_LABELS,
                },
            ],
            [
                'status.screenLocked',
                {
                    name: objectName('status.screenLocked'),
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false,
                    def: false,
                },
            ],
            [
                'profile.activeName',
                {
                    name: objectName('profile.activeName'),
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    def: '',
                },
            ],
            [
                'profile.list',
                {
                    name: objectName('profile.list'),
                    type: 'string',
                    role: 'json',
                    read: true,
                    write: false,
                    def: '[]',
                },
            ],
            [
                'brew.running',
                {
                    name: objectName('brew.running'),
                    type: 'boolean',
                    role: 'indicator.working',
                    read: true,
                    write: false,
                    def: false,
                },
            ],
            [
                'brew.lastStart',
                {
                    name: objectName('brew.lastStart'),
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                    def: 0,
                },
            ],
            [
                'brew.lastDuration',
                {
                    name: objectName('brew.lastDuration'),
                    type: 'number',
                    role: 'value',
                    unit: 's',
                    read: true,
                    write: false,
                    def: 0,
                },
            ],
            [
                'brew.count',
                {
                    name: objectName('brew.count'),
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                    def: 0,
                },
            ],
            [
                'brew.countReset',
                {
                    name: objectName('brew.countReset'),
                    type: 'boolean',
                    role: 'button',
                    read: false,
                    write: true,
                    def: false,
                },
            ],
            [
                'schedule.enabled',
                {
                    name: objectName('schedule.enabled'),
                    type: 'boolean',
                    role: 'switch.enable',
                    read: true,
                    write: true,
                    def: false,
                },
            ],
            [
                'schedule.skipNext',
                {
                    name: objectName('schedule.skipNext'),
                    type: 'boolean',
                    role: 'switch',
                    read: true,
                    write: true,
                    def: false,
                },
            ],
            [
                'schedule.active',
                {
                    name: objectName('schedule.active'),
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false,
                    def: false,
                },
            ],
            [
                'schedule.current',
                {
                    name: objectName('schedule.current'),
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    def: '',
                },
            ],
            [
                'schedule.next',
                {
                    name: objectName('schedule.next'),
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                    def: 0,
                },
            ],
        ];
        for (const [id, common] of states) {
            await this.extendObjectAsync(id, { type: 'state', common, native: {} }, PRESERVE_NAME);
        }

        // profile.active is replaced completely whenever the list of profiles changes
        const existing = await this.getObjectAsync('profile.active');
        if (!existing) {
            await this.setObjectAsync('profile.active', this.profileActiveObject({}));
        }
    }

    /**
     * @param {Record<string, string>} statesMap - Profile id -> label
     * @returns {ioBroker.SettableStateObject} Object definition
     */
    profileActiveObject(statesMap) {
        return {
            type: 'state',
            common: {
                name: objectName('profile.active'),
                type: 'string',
                role: 'text',
                read: true,
                write: true,
                def: '',
                states: statesMap,
            },
            native: {},
        };
    }

    // ------------------------------------------------------------------ polling

    scheduleStatus() {
        if (this.stopping || this.mode === 'unconfigured' || !this.polling) {
            return;
        }
        if (this.statusTimer) {
            this.clearTimeout(this.statusTimer);
        }
        this.statusTimer = this.setTimeout(() => {
            this.statusTimer = undefined;
            void this.updateStatus()
                .catch(e => this.logUnexpected('Status', e))
                .finally(() => this.scheduleStatus());
        }, this.nextPollMs());
    }

    scheduleProfiles() {
        if (this.stopping || this.mode === 'unconfigured' || !this.polling) {
            return;
        }
        if (this.profilesTimer) {
            this.clearTimeout(this.profilesTimer);
        }
        this.profilesTimer = this.setTimeout(() => {
            this.profilesTimer = undefined;
            void this.updateProfiles()
                .catch(e => this.logUnexpected('Profiles', e))
                .finally(() => this.scheduleProfiles());
        }, C.FIXED.profilesIntervalMs);
    }

    /** @returns {number} Delay until the next status request */
    nextPollMs() {
        const s = this.settings;
        if (this.mode === 'offline' || this.mode === 'error') {
            return s.pollFaultMs;
        }
        let base;
        if (this.failCount > 0) {
            base = s.pollAwakeMs;
        } else if (this.lastStatus === null || C.ASLEEP_STATUSES.includes(this.lastStatus)) {
            base = s.pollSleepMs;
        } else if (this.lastStatus === C.BREWING_STATUS) {
            base = s.pollBrewMs;
        } else {
            base = s.pollAwakeMs;
        }
        // brake: slow answers or single failures stretch the interval (at most to the fixed maximum)
        return Math.max(base, Math.min(base * this.slowFactor, C.FIXED.maxSlowedPollMs));
    }

    /**
     * Adapts the brake to the duration of the last successful status request.
     *
     * @param {number} ms - Duration of the request
     */
    adaptSlowFactor(ms) {
        if (ms > C.FIXED.slowAnswerMs) {
            const before = this.slowFactor;
            this.slowFactor = Math.min(this.slowFactor * 2, C.FIXED.maxSlowFactor);
            if (this.slowFactor !== before) {
                this.log.debug(`Slow answer (${ms} ms): polling slowed down by factor ${this.slowFactor}`);
            }
        } else if (ms < C.FIXED.fastAnswerMs && this.slowFactor > 1) {
            this.slowFactor = Math.max(1, this.slowFactor / 2);
            this.log.debug(
                this.slowFactor === 1
                    ? 'Answers fast again: polling back to normal'
                    : `Answers faster: polling slowed down by factor ${this.slowFactor}`,
            );
        }
    }

    async updateStatus() {
        if (!this.client || this.stopping) {
            return;
        }
        let res;
        const t0 = Date.now();
        try {
            res = await this.client.getStatus();
        } catch (err) {
            if (this.stopping) {
                return;
            }
            if (this.polling && (err.kind === 'moved' || (err.kind === 'request' && err.status === 404))) {
                // firmware updated (old paths moved) or changed: determine the API again
                void this.reconnect(`Status request answered ${err.status}`).catch(e =>
                    this.logUnexpected('Connection', e),
                );
                return;
            }
            if (err.kind !== 'unreachable') {
                await this.goError('Status', err);
                return;
            }
            this.failCount++;
            // no extra slow-down here: the request queue already pauses 5 s after such a failure
            if (this.mode !== 'offline') {
                this.log.debug(`Status not reachable (${this.failCount}/${C.FIXED.toleratedFailures}): ${err.message}`);
            }
            // Only after several failures, so a single WLAN dropout does not flip the state
            if (this.failCount >= C.FIXED.toleratedFailures) {
                await this.goOffline(err);
            }
            return;
        }
        if (this.stopping) {
            return;
        }
        this.adaptSlowFactor(Date.now() - t0);
        if (!(await this.applyStatus(res.status))) {
            await this.goError('Status', new Error('Answer without status value'));
            return;
        }
        if (this.apiMode !== 'legacy') {
            await this.applyUpdate(res.update);
        }
        await this.markOk();
    }

    async markOk() {
        if (this.failCount > 0 && this.mode === 'ok') {
            this.log.debug(`Status reachable again after ${this.failCount} failed request(s)`);
        }
        this.failCount = 0;
        this.lastKnownStatus = this.lastStatus;
        await this.setChanged('info.connection', true);
        await this.setChanged(
            'info.certificate',
            this.client && this.client.lastTrustVia === 'custom' ? 'custom' : 'standard',
        );
        let back = false;
        if (this.mode === 'offline') {
            const min = Math.round((Date.now() - this.offlineSince) / 60000);
            this.log.info(
                `Machine reachable again after ${min} min (was: ${this.offlineReason}), status ${this.lastStatus}`,
            );
            back = true;
        } else if (this.mode === 'error') {
            this.log.info(`Requests successful again, status ${this.lastStatus}`);
            back = true;
        }
        this.mode = 'ok';
        delete this.lastWarn.Status;
        if (back && this.polling) {
            // profiles may have changed meanwhile (live updates send them at connect)
            void this.updateProfiles().catch(e => this.logUnexpected('Profiles', e));
        }
    }

    /**
     * Machine regarded as switched off: report once, then check every pollFault seconds.
     *
     * @param {Error} err - Last error
     */
    async goOffline(err) {
        if (this.mode === 'offline') {
            return;
        }
        this.mode = 'offline';
        this.offlineSince = Date.now();
        this.offlineReason = err.message;
        this.lastStatus = null;
        this.lastWarn = {};
        await this.abortBrew('machine not reachable');
        const how =
            this.lastKnownStatus === 'shutting_down'
                ? 'Machine switched off'
                : 'Machine unreachable (switched off or network problem)';
        const s = this.settings;
        const retry = this.polling ? `retry every ${s.pollFaultMs / 1000} s` : 'reconnecting automatically';
        this.log.info(`${how}, ${retry} (${err.message})`);
        await this.setChanged('info.connection', false);
        await this.setChanged('status.state', C.STATUS_OFFLINE);
        await this.writeAwake(false);
        await this.setChanged('status.screenLocked', false);
        await this.setChanged('info.lastError', `Status: ${err.message}`);
    }

    /**
     * Machine answers, but the request fails (token, certificate, unexpected answer).
     * Warn once per kind of error; status.awake and status.screenLocked stay unchanged.
     *
     * @param {string} area - Area for throttled logging
     * @param {Error & {kind?: string}} err - Error
     */
    async goError(area, err) {
        this.failCount = 0; // an answer came, so the machine is switched on
        if (this.mode === 'offline') {
            this.log.info('Machine answers again, but the requests fail.');
        }
        if (this.mode !== 'error') {
            this.lastStatus = null;
            await this.abortBrew('request failed');
        }
        this.mode = 'error';
        await this.warnOnce(area, err.message);
        await this.setChanged('info.connection', false);
        await this.setChanged('status.state', C.STATUS_ERROR);
        if (err.kind === 'certificate') {
            await this.notifyCertificate(err.message);
        }
    }

    /**
     * Logs an unexpected error of a call that is not awaited (e.g. the object database is not reachable),
     * so it does not become an unhandled promise rejection. Nothing is logged while the adapter stops.
     *
     * @param {string} area - Area (Status, Profiles, Schedule)
     * @param {unknown} err - Error
     */
    logUnexpected(area, err) {
        if (!this.stopping) {
            this.log.error(`${area} update failed unexpectedly: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /**
     * @param {string} area - Area (Status, Profiles)
     * @param {string} message - Message
     */
    async warnOnce(area, message) {
        await this.setChanged('info.lastError', `${area}: ${message}`);
        if (this.lastWarn[area] !== message) {
            this.log.warn(`${area}: ${message}`);
            this.lastWarn[area] = message;
        }
    }

    /**
     * Sends a notification of the ioBroker notification system once per adapter start.
     *
     * @param {string} message - Message
     */
    async notifyCertificate(message) {
        if (this.certNotified) {
            return;
        }
        this.certNotified = true;
        try {
            // registerNotification may be missing in older js-controller versions, so it is checked at runtime
            const register =
                /** @type {{registerNotification?: (scope: string, category: string, message: string) => Promise<void>}} */ (
                    /** @type {unknown} */ (this)
                ).registerNotification;
            if (typeof register === 'function') {
                await register.call(this, 'maro', 'certificateMismatch', message);
            }
        } catch (e) {
            this.log.debug(`Could not register notification: ${e.message}`);
        }
    }

    /**
     * Writes the status and derived values. Detects brews.
     *
     * @param {unknown} raw - Status value of the API
     * @returns {Promise<boolean>} false if the value is empty
     */
    async applyStatus(raw) {
        const s = raw === undefined || raw === null ? '' : String(raw).trim();
        if (!s) {
            return false;
        }
        const prev = this.lastStatus;
        const startObserved = prev !== null;
        if (prev !== s) {
            this.log.debug(`Status ${prev === null ? '(unknown)' : prev} -> ${s}`);
        }
        this.lastStatus = s;
        await this.setChanged('status.state', s);
        await this.writeAwake(!C.ASLEEP_STATUSES.includes(s));
        await this.setChanged('status.screenLocked', C.LOCKED_STATUSES.includes(s));
        await this.trackBrew(s, startObserved);
        return true;
    }

    /**
     * @param {boolean} val - Value
     * @param {boolean} [force] - Write even if unchanged (acknowledge a command)
     */
    async writeAwake(val, force) {
        this.awakeValue = val;
        if (force) {
            await this.setStateAsync('status.awake', val, true);
        } else {
            await this.setChanged('status.awake', val);
        }
    }

    // ------------------------------------------------------------------ brew detection

    /**
     * @param {string} next - New status
     * @param {boolean} startObserved - false if the previous status is unknown (adapter start, after a fault)
     */
    async trackBrew(next, startObserved) {
        const isBrewing = next === C.BREWING_STATUS;
        if (isBrewing && !this.brew.active) {
            this.brew = { active: true, start: Date.now(), partial: !startObserved };
            await this.setChanged('brew.running', true);
            this.log.debug(startObserved ? 'Brew started' : 'Brew already running, start unknown: will not be counted');
            // from now on nextPollMs() returns the brew interval
            return;
        }
        if (!isBrewing && this.brew.active) {
            const durationMs = Date.now() - this.brew.start;
            const start = this.brew.start;
            const partial = this.brew.partial;
            this.brew = { active: false, start: 0, partial: false };
            await this.setChanged('brew.running', false);
            const s = this.settings;
            const seconds = Math.round(durationMs / 100) / 10;
            if (partial) {
                this.log.debug(`Brew not counted, its start was not observed (${seconds} s seen)`);
                return;
            }
            if (durationMs < s.minBrewMs) {
                this.log.debug(`Short brewing phase not counted: ${seconds} s`);
                return;
            }
            this.brewCount++;
            await this.setStateAsync('brew.lastStart', start, true);
            await this.setStateAsync('brew.lastDuration', seconds, true);
            await this.setStateAsync('brew.count', this.brewCount, true);
            this.log.info(`Brew finished: ${seconds} s (count ${this.brewCount})`);
        }
    }

    /**
     * Running brew is not counted (machine unreachable, error).
     *
     * @param {string} reason - Reason for the log
     */
    async abortBrew(reason) {
        if (!this.brew.active) {
            return;
        }
        this.brew = { active: false, start: 0, partial: false };
        await this.setChanged('brew.running', false);
        this.log.debug(`Brew not counted: ${reason}`);
    }

    // ------------------------------------------------------------------ profiles

    /** @returns {Promise<string[] | null>} Lines for the log or null */
    async updateProfiles() {
        if (!this.client || this.stopping || this.mode !== 'ok' || this.failCount > 0) {
            return null;
        }
        // no second request while one is waiting/running or shortly after a successful one
        if (this.profilesPending || Date.now() - this.lastProfilesAt < C.FIXED.profilesMinDistanceMs) {
            return null;
        }
        this.profilesPending = true;
        let data;
        try {
            data = await this.client.getProfiles();
            this.lastProfilesAt = Date.now();
        } catch (err) {
            if (this.stopping) {
                return null;
            }
            // Reachability is decided by the status requests only
            if (err.kind !== 'unreachable' && err.kind !== 'stopped') {
                await this.warnOnce('Profiles', err.message);
            }
            return null;
        } finally {
            this.profilesPending = false;
        }
        if (this.stopping) {
            return null;
        }
        const lines = await this.applyProfiles(data);
        if (this.lastWarn.Profiles) {
            delete this.lastWarn.Profiles;
            this.log.info('Profiles readable again.');
        }
        return lines;
    }

    /**
     * @param {unknown} data - Answer of /api/profiles
     * @param {boolean} [forceActive] - Acknowledge profile.active even if unchanged
     * @returns {Promise<string[]>} Lines for the log
     */
    async applyProfiles(data, forceActive) {
        const answer = /** @type {{active?: unknown, profiles?: unknown}} */ (
            data && typeof data === 'object' ? data : {}
        );
        /** @type {Profile[]} */
        const profiles = Array.isArray(answer.profiles)
            ? answer.profiles.filter(p => p && p.id !== undefined && p.id !== null)
            : [];
        const active = typeof answer.active === 'string' && answer.active.trim() ? answer.active.trim() : null;
        this.profileCache = { active, profiles };

        const txt = v => (v === undefined || v === null ? '' : String(v));
        /** @type {Record<string, string>} */
        const statesMap = {};
        for (const p of profiles) {
            statesMap[String(p.id)] = `${txt(p.roaster)} · ${txt(p.coffee)}: ${txt(p.name)}`;
        }
        const json = JSON.stringify(statesMap);
        if (json !== this.profileStatesJson) {
            this.profileStatesJson = json;
            // replaced completely so that removed profiles disappear; a name set by the user is kept
            const obj = this.profileActiveObject(statesMap);
            const existing = await this.getObjectAsync('profile.active');
            if (existing && existing.common && existing.common.name) {
                obj.common.name = existing.common.name;
            }
            await this.setObjectAsync('profile.active', obj);
        }
        const activeProfile = profiles.find(p => String(p.id) === active);
        await this.setChanged('profile.list', JSON.stringify(profiles));
        if (forceActive) {
            await this.setStateAsync('profile.active', active || '', true);
        } else {
            await this.setChanged('profile.active', active || '');
        }
        await this.setChanged('profile.activeName', activeProfile ? txt(activeProfile.name) : '');
        return profiles.map(
            p =>
                `${String(p.id) === active ? '* ' : '  '}${p.id} | ${txt(p.name)} | ${txt(p.roaster)} / ${txt(p.coffee)} | ${txt(p.mode)}`,
        );
    }

    // ------------------------------------------------------------------ commands

    /**
     * @param {string} id - State id
     * @param {ioBroker.State | null | undefined} state - State
     */
    async onStateChange(id, state) {
        if (!state || state.ack || this.stopping) {
            return;
        }
        const local = id.substring(this.namespace.length + 1);
        try {
            if (local === 'status.awake') {
                await this.commandAwake(!!state.val);
            } else if (local === 'profile.active') {
                await this.commandProfile(state.val);
            } else if (local === 'brew.countReset') {
                if (state.val) {
                    await this.commandCountReset();
                } else {
                    // a button only reacts to true; acknowledge other values without resetting
                    await this.setStateAsync('brew.countReset', state.val, true);
                }
            } else if (local === 'schedule.enabled') {
                await this.commandScheduleEnabled(!!state.val);
            } else if (local === 'schedule.skipNext') {
                await this.commandScheduleSkip(!!state.val);
            }
        } catch (e) {
            this.log.error(`Command ${local} failed unexpectedly: ${e.message}`);
        }
    }

    /** @returns {string | null} Reason why commands are impossible, or null */
    commandBlocker() {
        if (this.mode === 'unconfigured') {
            return 'adapter not configured';
        }
        if (this.mode === 'offline') {
            return 'machine not reachable (switched off?)';
        }
        if (this.mode === 'error') {
            return 'requests to the machine fail, see info.lastError';
        }
        return null;
    }

    /**
     * @param {boolean} wanted - true = preheat, false = sleep
     */
    async commandAwake(wanted) {
        const action = wanted ? 'preheat' : 'sleep';
        const blocker = this.commandBlocker();
        if (blocker || !this.client) {
            this.log.warn(`Command ${action} not sent: ${blocker}`);
            await this.writeAwake(this.mode === 'offline' ? false : !!this.awakeValue, true);
            return;
        }
        try {
            const res = await this.client.setAction(action);
            if (this.stopping) {
                return;
            }
            if (await this.applyStatus(res.status)) {
                await this.writeAwake(!C.ASLEEP_STATUSES.includes(String(this.lastStatus)), true);
            } else {
                await this.writeAwake(wanted, true);
            }
            // the status changes now: poll with the interval of the new status instead of the old one
            this.scheduleStatus();
            this.log.info(`Command ${action} executed, status ${res.status || '?'}`);
            if (!wanted && this.schedule) {
                this.schedule.userSlept();
            }
        } catch (err) {
            if (this.stopping) {
                return;
            }
            if (err.kind === 'superseded') {
                this.log.debug(`Command ${action} replaced by a newer command before it was sent`);
                return; // the newer command acknowledges the state
            }
            const msg = `Command ${action} failed: ${err.kind === 'busy' ? 'machine busy (409)' : err.message}`;
            this.log.warn(msg);
            await this.setStateAsync('info.lastError', msg, true);
            await this.updateStatus(); // write back the real state
            await this.writeAwake(this.mode === 'offline' ? false : !!this.awakeValue, true);
        }
    }

    /**
     * @param {ioBroker.StateValue} val - Wanted profile id
     */
    async commandProfile(val) {
        const id = String(val === null || val === undefined ? '' : val).trim();
        const reject = async msg => {
            this.log.warn(`Profile selection: ${msg}`);
            await this.setStateAsync('info.lastError', `Profile selection: ${msg}`, true);
            await this.setStateAsync('profile.active', this.profileCache.active || '', true);
        };
        const blocker = this.commandBlocker();
        if (blocker || !this.client) {
            return reject(`not sent, ${blocker}`);
        }
        if (!C.PROFILE_ID_RE.test(id)) {
            return reject(`invalid profile id "${id}", expected e.g. "0/0/1"`);
        }
        if (this.profileCache.profiles.length && !this.profileCache.profiles.some(p => String(p.id) === id)) {
            return reject(`unknown profile id ${id}`);
        }
        try {
            const res = await this.client.setProfile(id);
            if (this.stopping) {
                return;
            }
            await this.applyProfiles(res, true);
            this.log.info(`Profile ${id} active.`);
        } catch (err) {
            if (this.stopping) {
                return;
            }
            if (err.kind === 'superseded') {
                this.log.debug(`Profile ${id} replaced by a newer selection before it was sent`);
                return; // the newer selection acknowledges the state
            }
            await reject(err.kind === 'busy' ? 'machine busy (409)' : err.message);
        }
    }

    /**
     * @param {boolean} on - Schedule on/off
     */
    async commandScheduleEnabled(on) {
        if (this.schedule) {
            this.schedule.setEnabled(on);
        }
        await this.setStateAsync('schedule.enabled', on, true);
        this.log.info(`Wake-up schedule ${on ? 'switched on' : 'switched off'}.`);
        await this.updateScheduleStates();
    }

    /**
     * @param {boolean} on - Skip the next start once
     */
    async commandScheduleSkip(on) {
        if (this.schedule) {
            this.schedule.setSkipNext(on);
        }
        await this.setStateAsync('schedule.skipNext', on, true);
        if (on) {
            this.log.info('The next wake-up will be skipped once.');
        }
    }

    async commandCountReset() {
        this.brewCount = 0;
        await this.setStateAsync('brew.count', 0, true);
        await this.setStateAsync('brew.countReset', true, true);
        this.log.info('Brew counter reset.');
    }

    // ------------------------------------------------------------------ messages of the configuration dialog

    /**
     * @param {string} key - Text key
     * @param {Record<string, unknown>} [vars] - Values
     * @returns {string} Text in the system language
     */
    t(key, vars) {
        const entry = TEXTS[key];
        return fill((entry && (entry[this.uiLang] || entry.en)) || key, vars);
    }

    /**
     * @param {ioBroker.Message} obj - Message
     */
    async onMessage(obj) {
        if (!obj || !obj.command || !obj.callback) {
            return;
        }
        const msg = obj.message && typeof obj.message === 'object' ? obj.message : {};
        let answer;
        try {
            switch (obj.command) {
                case 'testConnection':
                    answer = await this.msgTestConnection(msg);
                    break;
                case 'fetchCertificate':
                    answer = await this.msgFetchCertificate(msg);
                    break;
                case 'adoptCertificate':
                    answer = this.msgAdoptCertificate(msg);
                    break;
                case 'resetCertificate':
                    answer = {
                        native: { certFingerprint: '', certCustomSince: '' },
                        result: this.t('certReset'),
                    };
                    break;
                default:
                    answer = { error: `Unknown command ${obj.command}` };
            }
        } catch (e) {
            answer = { error: e.message };
        }
        if (!this.stopping) {
            this.sendTo(obj.from, obj.command, answer, obj.callback);
        }
    }

    /**
     * @param {Record<string, unknown>} msg - Values from the dialog
     * @returns {{host: string, port: number}} Host and port
     */
    dialogTarget(msg) {
        const host = String(msg.host || '').trim();
        const port = Number(msg.port) > 0 && Number(msg.port) < 65536 ? Number(msg.port) : this.settings.port;
        return { host, port };
    }

    /**
     * @param {Record<string, unknown>} msg - Values from the dialog
     * @returns {Promise<DialogAnswer>} Answer
     */
    async msgTestConnection(msg) {
        const { host, port } = this.dialogTarget(msg);
        const token = String(msg.token || '').trim();
        const rawFp = String(msg.fingerprint || '').trim();
        const fingerprint = normalizeFingerprint(rawFp);
        if (!host) {
            return { error: this.t('missingHost') };
        }
        if (!token) {
            return { error: this.t('missingToken') };
        }
        if (rawFp && !fingerprint) {
            return { error: this.t('invalidFingerprint') };
        }
        const client = this.createClient(host, port, token, fingerprint);
        this.tempClients.add(client);
        try {
            const det = await client.detectApi();
            const st = await client.getStatus();
            const pr = await client.getProfiles();
            const count = Array.isArray(pr.profiles) ? pr.profiles.length : 0;
            return {
                result: this.t('testOk', {
                    api: this.t(det.api === 'v1' ? 'apiV1' : 'apiLegacy'),
                    status: st.status,
                    count,
                    cert: this.t(client.lastTrustVia === 'custom' ? 'certViaCustom' : 'certViaRootCa'),
                }),
            };
        } catch (err) {
            if (err.kind === 'unreachable') {
                return { error: this.t('unreachable', { error: err.message }) };
            }
            return { error: this.t('testFailed', { error: err.message }) };
        } finally {
            client.destroy();
            this.tempClients.delete(client);
        }
    }

    /**
     * @param {Record<string, unknown>} msg - Values from the dialog
     * @returns {Promise<DialogAnswer>} Answer
     */
    async msgFetchCertificate(msg) {
        const { host, port } = this.dialogTarget(msg);
        if (!host) {
            return { error: this.t('missingHost') };
        }
        const client = this.createClient(host, port, '', String(msg.fingerprint || ''));
        this.tempClients.add(client);
        try {
            const c = await client.fetchCertificate();
            const info = this.t('certInfo', {
                ...c,
                rootCa: c.rootCa ? this.t('certYes') : this.t('certNo', { reason: c.reason }),
                compare: !client.fingerprint
                    ? this.t('certNoCustom')
                    : c.matches
                      ? this.t('certMatches')
                      : this.t('certDiffers'),
            });
            return {
                native: { _certInfo: info, _certFp: c.fingerprint, _certRootCa: c.rootCa, _certConfirm: false },
            };
        } catch (err) {
            return { error: this.t('certReadFailed', { error: err.message }) };
        } finally {
            client.destroy();
            this.tempClients.delete(client);
        }
    }

    /**
     * @param {Record<string, unknown>} msg - Values from the dialog
     * @returns {DialogAnswer} Answer
     */
    msgAdoptCertificate(msg) {
        if (msg.confirmed !== true && msg.confirmed !== 'true') {
            return { error: this.t('certNothingToAdopt') };
        }
        const fp = formatFingerprint(msg.fingerprint);
        if (!fp) {
            return { error: this.t('certNothingToAdopt') };
        }
        if (
            msg.rootCa === true ||
            msg.rootCa === 'true' ||
            normalizeFingerprint(fp) === normalizeFingerprint(C.DEFAULT_FINGERPRINT)
        ) {
            return { error: this.t('certIsStandard') };
        }
        return {
            native: {
                certFingerprint: fp,
                certCustomSince: new Date().toISOString().substring(0, 10),
                _certConfirm: false,
            },
            result: this.t('certAdopted'),
        };
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    module.exports = options => new Maro(options);
} else {
    // otherwise start the instance directly
    new Maro();
}
