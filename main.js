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

/**
 * Profile as delivered by /api/profiles (fields are not validated).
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
        en: 'Connected. Status: {status}, {count} profiles, certificate matches.',
        de: 'Verbunden. Status: {status}, {count} Profile, Zertifikat stimmt.',
        ru: 'Подключено. Статус: {status}, профилей: {count}, сертификат совпадает.',
        pt: 'Conectado. Status: {status}, {count} perfis, o certificado corresponde.',
        nl: 'Verbonden. Status: {status}, {count} profielen, certificaat komt overeen.',
        fr: 'Connecté. État : {status}, {count} profils, le certificat correspond.',
        it: 'Connesso. Stato: {status}, {count} profili, il certificato corrisponde.',
        es: 'Conectado. Estado: {status}, {count} perfiles, el certificado coincide.',
        pl: 'Połączono. Stan: {status}, profile: {count}, certyfikat zgodny.',
        uk: 'Підключено. Стан: {status}, профілів: {count}, сертифікат збігається.',
        'zh-cn': '已连接。状态：{status}，{count} 个配置文件，证书一致。',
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
        en: 'Fingerprint: {fingerprint}\nSubject: {subject}\nIssuer: {issuer}\nValid from: {validFrom}\nValid to: {validTo}\nNames: {altNames}\nCompared with the entered fingerprint: {compare}',
        de: 'Fingerprint: {fingerprint}\nInhaber: {subject}\nAussteller: {issuer}\nGültig ab: {validFrom}\nGültig bis: {validTo}\nNamen: {altNames}\nVergleich mit dem eingetragenen Fingerprint: {compare}',
        ru: 'Отпечаток: {fingerprint}\nВладелец: {subject}\nИздатель: {issuer}\nДействителен с: {validFrom}\nДействителен до: {validTo}\nИмена: {altNames}\nСравнение с введённым отпечатком: {compare}',
        pt: 'Impressão digital: {fingerprint}\nTitular: {subject}\nEmissor: {issuer}\nVálido de: {validFrom}\nVálido até: {validTo}\nNomes: {altNames}\nComparado com a impressão digital inserida: {compare}',
        nl: 'Vingerafdruk: {fingerprint}\nHouder: {subject}\nUitgever: {issuer}\nGeldig vanaf: {validFrom}\nGeldig tot: {validTo}\nNamen: {altNames}\nVergeleken met de ingevoerde vingerafdruk: {compare}',
        fr: "Empreinte : {fingerprint}\nTitulaire : {subject}\nÉmetteur : {issuer}\nValide du : {validFrom}\nValide jusqu'au : {validTo}\nNoms : {altNames}\nComparaison avec l'empreinte saisie : {compare}",
        it: "Impronta: {fingerprint}\nTitolare: {subject}\nEmittente: {issuer}\nValido dal: {validFrom}\nValido fino al: {validTo}\nNomi: {altNames}\nConfronto con l'impronta inserita: {compare}",
        es: 'Huella digital: {fingerprint}\nTitular: {subject}\nEmisor: {issuer}\nVálido desde: {validFrom}\nVálido hasta: {validTo}\nNombres: {altNames}\nComparación con la huella digital introducida: {compare}',
        pl: 'Odcisk: {fingerprint}\nWłaściciel: {subject}\nWystawca: {issuer}\nWażny od: {validFrom}\nWażny do: {validTo}\nNazwy: {altNames}\nPorównanie z wprowadzonym odciskiem: {compare}',
        uk: 'Відбиток: {fingerprint}\nВласник: {subject}\nВидавець: {issuer}\nДійсний з: {validFrom}\nДійсний до: {validTo}\nІмена: {altNames}\nПорівняння з введеним відбитком: {compare}',
        'zh-cn':
            '指纹：{fingerprint}\n持有者：{subject}\n颁发者：{issuer}\n有效期自：{validFrom}\n有效期至：{validTo}\n名称：{altNames}\n与输入的指纹比较：{compare}',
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
        en: 'This certificate matches the MARO standard. Use "Reset to MARO standard" instead.',
        de: 'Dieses Zertifikat entspricht dem MARO-Standard. Bitte stattdessen "Auf MARO-Standard zurücksetzen" verwenden.',
        ru: 'Этот сертификат соответствует стандарту MARO. Используйте вместо этого «Сбросить на стандарт MARO».',
        pt: 'Este certificado corresponde ao padrão MARO. Use "Redefinir para o padrão MARO".',
        nl: 'Dit certificaat komt overeen met de MARO-standaard. Gebruik in plaats daarvan "Terugzetten naar MARO-standaard".',
        fr: 'Ce certificat correspond au standard MARO. Utilisez plutôt « Rétablir le standard MARO ».',
        it: 'Questo certificato corrisponde allo standard MARO. Usare invece "Ripristina lo standard MARO".',
        es: 'Este certificado coincide con el estándar de MARO. Utilice en su lugar "Restablecer al estándar de MARO".',
        pl: 'Ten certyfikat odpowiada standardowi MARO. Zamiast tego użyj „Przywróć standard MARO”.',
        uk: 'Цей сертифікат відповідає стандарту MARO. Натомість використайте «Скинути до стандарту MARO».',
        'zh-cn': '此证书与 MARO 标准一致。请改用“恢复为 MARO 标准”。',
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
        en: 'MARO standard fingerprint entered. Please save the settings.',
        de: 'MARO-Standard-Fingerprint eingetragen. Bitte die Einstellungen speichern.',
        ru: 'Введён стандартный отпечаток MARO. Сохраните настройки.',
        pt: 'Impressão digital padrão da MARO inserida. Salve as configurações.',
        nl: 'MARO-standaardvingerafdruk ingevuld. Sla de instellingen op.',
        fr: 'Empreinte standard MARO saisie. Veuillez enregistrer les paramètres.',
        it: "Inserita l'impronta standard MARO. Salvare le impostazioni.",
        es: 'Huella digital estándar de MARO introducida. Guarde la configuración.',
        pl: 'Wprowadzono standardowy odcisk MARO. Zapisz ustawienia.',
        uk: 'Введено стандартний відбиток MARO. Збережіть налаштування.',
        'zh-cn': '已填入 MARO 标准指纹。请保存设置。',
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

        const custom = this.settings.fingerprint !== normalizeFingerprint(C.DEFAULT_FINGERPRINT);
        await this.setChanged('info.certificate', custom ? 'custom' : 'standard');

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
        if (!this.settings.fingerprint) {
            this.log.warn('Certificate fingerprint invalid or empty, using the MARO standard fingerprint.');
            this.settings.fingerprint = normalizeFingerprint(C.DEFAULT_FINGERPRINT);
            await this.setChanged('info.certificate', 'standard');
        } else if (custom) {
            this.log.info(`Using a custom certificate fingerprint: ${formatFingerprint(this.settings.fingerprint)}`);
        }

        this.client = this.createClient(
            this.settings.host,
            this.settings.port,
            this.settings.token,
            this.settings.fingerprint,
        );

        // First contact
        try {
            const res = await this.client.getStatus();
            if (this.stopping) {
                return;
            }
            if (!(await this.applyStatus(res.status))) {
                throw Object.assign(new Error('Answer without status value'), { kind: 'protocol' });
            }
            this.lastKnownStatus = this.lastStatus;
            await this.setChanged('info.connection', true);
            await this.setStateAsync('info.lastError', '', true);
            const lines = await this.updateProfiles();
            this.log.info(
                `Connected to ${this.settings.host}, status ${this.lastStatus}${lines ? `, ${lines.length} profiles` : ''}`,
            );
        } catch (err) {
            if (this.stopping) {
                return;
            }
            if (err.kind === 'unreachable') {
                this.failCount = C.FIXED.toleratedFailures;
                await this.goOffline(err);
            } else {
                await this.goError('Status', err);
            }
        }
        if (this.stopping) {
            return;
        }
        this.scheduleStatus();
        this.scheduleProfiles();
        await this.setupSchedule();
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
            if (this.statusTimer) {
                this.clearTimeout(this.statusTimer);
            }
            if (this.profilesTimer) {
                this.clearTimeout(this.profilesTimer);
            }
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
     * @param {string} fingerprint - Fingerprint
     * @returns {MaroClient} Client sharing the request queue of this instance
     */
    createClient(host, port, token, fingerprint) {
        return new MaroClient({
            host,
            port,
            token,
            fingerprint,
            timeoutMs: C.FIXED.timeoutMs,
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
                    states: { standard: 'standard', custom: 'custom' },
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
        if (this.stopping || this.mode === 'unconfigured') {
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
        if (this.stopping || this.mode === 'unconfigured') {
            return;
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
        await this.markOk();
    }

    async markOk() {
        if (this.failCount > 0 && this.mode === 'ok') {
            this.log.debug(`Status reachable again after ${this.failCount} failed request(s)`);
        }
        this.failCount = 0;
        this.lastKnownStatus = this.lastStatus;
        await this.setChanged('info.connection', true);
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
        if (back) {
            // profiles may have changed meanwhile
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
        this.log.info(`${how}, retry every ${s.pollFaultMs / 1000} s (${err.message})`);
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
                        native: { certFingerprint: C.DEFAULT_FINGERPRINT, certCustomSince: '' },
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
        const fingerprint = normalizeFingerprint(msg.fingerprint);
        if (!host) {
            return { error: this.t('missingHost') };
        }
        if (!token) {
            return { error: this.t('missingToken') };
        }
        if (!fingerprint) {
            return { error: this.t('invalidFingerprint') };
        }
        const client = this.createClient(host, port, token, fingerprint);
        this.tempClients.add(client);
        try {
            const st = await client.getStatus();
            const pr = await client.getProfiles();
            const count = Array.isArray(pr.profiles) ? pr.profiles.length : 0;
            return { result: this.t('testOk', { status: st.status, count }) };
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
                compare: c.matches ? this.t('certMatches') : this.t('certDiffers'),
            });
            const isDefault = normalizeFingerprint(c.fingerprint) === normalizeFingerprint(C.DEFAULT_FINGERPRINT);
            return {
                native: { _certInfo: info, _certFp: c.fingerprint, _certIsDefault: isDefault, _certConfirm: false },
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
        if (normalizeFingerprint(fp) === normalizeFingerprint(C.DEFAULT_FINGERPRINT)) {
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
