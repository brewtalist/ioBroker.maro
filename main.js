'use strict';

/*
 * ioBroker adapter for MARO Model 1 espresso machines (local REST API, firmware 2.2+; cup tray from 2.2.2).
 * Unofficial, not affiliated with MARO Coffee Engineering GmbH.
 */

const utils = require('@iobroker/adapter-core');
const { MaroClient, RequestQueue, normalizeFingerprint, formatFingerprint } = require('./lib/maroClient');
const C = require('./lib/constants');
const { ScheduleRunner, normalizeEntries } = require('./lib/schedule');
const { objectName } = require('./lib/objectNames');
const { EventStreamRunner } = require('./lib/eventStream');
const PS = require('./lib/powerSwitch');
const CT = require('./lib/cupTray');
const { ProgressLog, describeCupTray } = require('./lib/changeLog');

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
    psNoOid: {
        en: 'Choose the data point that switches the machine on.',
        de: 'Wähle den Datenpunkt, der die Maschine einschaltet.',
        ru: 'Выберите точку данных, которая включает кофемашину.',
        pt: 'Escolha o ponto de dados que liga a máquina.',
        nl: 'Kies het datapunt dat de machine inschakelt.',
        fr: 'Choisissez le point de données qui allume la machine.',
        it: 'Scegli il punto dati che accende la macchina.',
        es: 'Elija el punto de datos que enciende la máquina.',
        pl: 'Wybierz punkt danych, który włącza ekspres.',
        uk: 'Виберіть точку даних, яка вмикає кавомашину.',
        'zh-cn': '选择用于打开咖啡机的数据点。',
    },
    psNotFound: {
        en: 'Data point not found.',
        de: 'Datenpunkt nicht gefunden.',
        ru: 'Точка данных не найдена.',
        pt: 'Ponto de dados não encontrado.',
        nl: 'Datapunt niet gevonden.',
        fr: 'Point de données introuvable.',
        it: 'Punto dati non trovato.',
        es: 'Punto de datos no encontrado.',
        pl: 'Nie znaleziono punktu danych.',
        uk: 'Точку даних не знайдено.',
        'zh-cn': '未找到数据点。',
    },
    psNotState: {
        en: 'This is not a data point (state).',
        de: 'Das ist kein Datenpunkt (State).',
        ru: 'Это не точка данных (state).',
        pt: 'Isto não é um ponto de dados (state).',
        nl: 'Dit is geen datapunt (state).',
        fr: "Ce n'est pas un point de données (state).",
        it: 'Questo non è un punto dati (state).',
        es: 'Esto no es un punto de datos (state).',
        pl: 'To nie jest punkt danych (state).',
        uk: 'Це не точка даних (state).',
        'zh-cn': '这不是数据点（state）。',
    },
    psReadOnly: {
        en: 'This data point is read-only.',
        de: 'Dieser Datenpunkt ist nur lesbar.',
        ru: 'Эта точка данных доступна только для чтения.',
        pt: 'Este ponto de dados é somente leitura.',
        nl: 'Dit datapunt is alleen-lezen.',
        fr: 'Ce point de données est en lecture seule.',
        it: 'Questo punto dati è di sola lettura.',
        es: 'Este punto de datos es de solo lectura.',
        pl: 'Ten punkt danych jest tylko do odczytu.',
        uk: 'Ця точка даних лише для читання.',
        'zh-cn': '此数据点为只读。',
    },
    psUnsupported: {
        en: 'Type {type} is not supported (boolean, number or string expected).',
        de: 'Typ {type} wird nicht unterstützt (boolean, number oder string erwartet).',
        ru: 'Тип {type} не поддерживается (ожидается boolean, number или string).',
        pt: 'O tipo {type} não é suportado (esperado boolean, number ou string).',
        nl: 'Type {type} wordt niet ondersteund (boolean, number of string verwacht).',
        fr: "Le type {type} n'est pas pris en charge (boolean, number ou string attendu).",
        it: 'Il tipo {type} non è supportato (previsto boolean, number o string).',
        es: 'El tipo {type} no es compatible (se espera boolean, number o string).',
        pl: 'Typ {type} nie jest obsługiwany (oczekiwano boolean, number lub string).',
        uk: 'Тип {type} не підтримується (очікується boolean, number або string).',
        'zh-cn': '不支持类型 {type}（应为 boolean、number 或 string）。',
    },
    psOwn: {
        en: 'A data point of this instance cannot be used.',
        de: 'Ein Datenpunkt dieser Instanz kann nicht verwendet werden.',
        ru: 'Нельзя использовать точку данных этого экземпляра.',
        pt: 'Não é possível usar um ponto de dados desta instância.',
        nl: 'Een datapunt van deze instantie kan niet worden gebruikt.',
        fr: 'Un point de données de cette instance ne peut pas être utilisé.',
        it: 'Non è possibile usare un punto dati di questa istanza.',
        es: 'No se puede usar un punto de datos de esta instancia.',
        pl: 'Nie można użyć punktu danych tej instancji.',
        uk: 'Не можна використовувати точку даних цього екземпляра.',
        'zh-cn': '不能使用此实例的数据点。',
    },
    psInfo: {
        en: 'Type: {type}, role: {role}.',
        de: 'Typ: {type}, Rolle: {role}.',
        ru: 'Тип: {type}, роль: {role}.',
        pt: 'Tipo: {type}, função: {role}.',
        nl: 'Type: {type}, rol: {role}.',
        fr: 'Type : {type}, rôle : {role}.',
        it: 'Tipo: {type}, ruolo: {role}.',
        es: 'Tipo: {type}, rol: {role}.',
        pl: 'Typ: {type}, rola: {role}.',
        uk: 'Тип: {type}, роль: {role}.',
        'zh-cn': '类型：{type}，角色：{role}。',
    },
    psRange: {
        en: 'Allowed: {min} to {max}.',
        de: 'Erlaubt: {min} bis {max}.',
        ru: 'Допустимо: от {min} до {max}.',
        pt: 'Permitido: {min} a {max}.',
        nl: 'Toegestaan: {min} tot {max}.',
        fr: 'Autorisé : de {min} à {max}.',
        it: 'Consentito: da {min} a {max}.',
        es: 'Permitido: de {min} a {max}.',
        pl: 'Dozwolone: od {min} do {max}.',
        uk: 'Дозволено: від {min} до {max}.',
        'zh-cn': '允许范围：{min} 至 {max}。',
    },
    psValueMissing: {
        en: 'Please choose or enter the value that switches the machine on.',
        de: 'Bitte den Wert wählen oder eingeben, der die Maschine einschaltet.',
        ru: 'Выберите или введите значение, которое включает кофемашину.',
        pt: 'Escolha ou insira o valor que liga a máquina.',
        nl: 'Kies of voer de waarde in die de machine inschakelt.',
        fr: 'Choisissez ou saisissez la valeur qui allume la machine.',
        it: 'Scegli o inserisci il valore che accende la macchina.',
        es: 'Elija o introduzca el valor que enciende la máquina.',
        pl: 'Wybierz lub wpisz wartość, która włącza ekspres.',
        uk: 'Виберіть або введіть значення, яке вмикає кавомашину.',
        'zh-cn': '请选择或输入用于打开咖啡机的值。',
    },
    psValueNotListed: {
        en: 'The value is not in the value list of the data point.',
        de: 'Der Wert steht nicht in der Werteliste des Datenpunkts.',
        ru: 'Значения нет в списке значений точки данных.',
        pt: 'O valor não está na lista de valores do ponto de dados.',
        nl: 'De waarde staat niet in de waardelijst van het datapunt.',
        fr: 'La valeur ne figure pas dans la liste de valeurs du point de données.',
        it: "Il valore non è nell'elenco dei valori del punto dati.",
        es: 'El valor no está en la lista de valores del punto de datos.',
        pl: 'Wartości nie ma na liście wartości punktu danych.',
        uk: 'Значення немає у списку значень точки даних.',
        'zh-cn': '该值不在数据点的值列表中。',
    },
    psValueBoolean: {
        en: 'Value invalid: true or false expected.',
        de: 'Wert ungültig: true oder false erwartet.',
        ru: 'Недопустимое значение: ожидается true или false.',
        pt: 'Valor inválido: esperado true ou false.',
        nl: 'Waarde ongeldig: true of false verwacht.',
        fr: 'Valeur invalide : true ou false attendu.',
        it: 'Valore non valido: previsto true o false.',
        es: 'Valor no válido: se espera true o false.',
        pl: 'Nieprawidłowa wartość: oczekiwano true lub false.',
        uk: 'Недійсне значення: очікується true або false.',
        'zh-cn': '值无效：应为 true 或 false。',
    },
    psValueNumber: {
        en: 'Value invalid: a number is expected.',
        de: 'Wert ungültig: Eine Zahl wird erwartet.',
        ru: 'Недопустимое значение: ожидается число.',
        pt: 'Valor inválido: é esperado um número.',
        nl: 'Waarde ongeldig: een getal wordt verwacht.',
        fr: 'Valeur invalide : un nombre est attendu.',
        it: 'Valore non valido: è previsto un numero.',
        es: 'Valor no válido: se espera un número.',
        pl: 'Nieprawidłowa wartość: oczekiwano liczby.',
        uk: 'Недійсне значення: очікується число.',
        'zh-cn': '值无效：应为数字。',
    },
    psValueMin: {
        en: 'Value invalid: smaller than the minimum {min}.',
        de: 'Wert ungültig: kleiner als das Minimum {min}.',
        ru: 'Недопустимое значение: меньше минимума {min}.',
        pt: 'Valor inválido: menor que o mínimo {min}.',
        nl: 'Waarde ongeldig: kleiner dan het minimum {min}.',
        fr: 'Valeur invalide : inférieure au minimum {min}.',
        it: 'Valore non valido: inferiore al minimo {min}.',
        es: 'Valor no válido: menor que el mínimo {min}.',
        pl: 'Nieprawidłowa wartość: mniejsza niż minimum {min}.',
        uk: 'Недійсне значення: менше за мінімум {min}.',
        'zh-cn': '值无效：小于最小值 {min}。',
    },
    psValueMax: {
        en: 'Value invalid: larger than the maximum {max}.',
        de: 'Wert ungültig: größer als das Maximum {max}.',
        ru: 'Недопустимое значение: больше максимума {max}.',
        pt: 'Valor inválido: maior que o máximo {max}.',
        nl: 'Waarde ongeldig: groter dan het maximum {max}.',
        fr: 'Valeur invalide : supérieure au maximum {max}.',
        it: 'Valore non valido: superiore al massimo {max}.',
        es: 'Valor no válido: mayor que el máximo {max}.',
        pl: 'Nieprawidłowa wartość: większa niż maksimum {max}.',
        uk: 'Недійсне значення: більше за максимум {max}.',
        'zh-cn': '值无效：大于最大值 {max}。',
    },
    psValueOk: {
        en: 'To switch the machine on, {value} is written.',
        de: 'Zum Einschalten wird {value} geschrieben.',
        ru: 'Для включения кофемашины записывается {value}.',
        pt: 'Para ligar a máquina, é escrito {value}.',
        nl: 'Om de machine in te schakelen wordt {value} geschreven.',
        fr: 'Pour allumer la machine, {value} est écrit.',
        it: 'Per accendere la macchina viene scritto {value}.',
        es: 'Para encender la máquina se escribe {value}.',
        pl: 'Aby włączyć ekspres, zapisywana jest wartość {value}.',
        uk: 'Для ввімкнення кавомашини записується {value}.',
        'zh-cn': '打开咖啡机时写入 {value}。',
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
        /** @type {string | null} last value of status.update; kept while the machine is unreachable (it restarts during an installation) */
        this.updateValue = null;
        /** @type {Record<string, string>} last raw data per event name and of the last status answer (log level silly) */
        this.lastRaw = {};
        /** preheating progress for the debug log, see lib/changeLog.js */
        this.progressLog = new ProgressLog();
        /** @type {string} app version of the machine, '' if unknown */
        this.appVersion = '';

        // switching on via the power switch (see lib/powerSwitch.js)
        this.switchOff = new PS.SwitchOffDetector();
        /** @type {string} value of info.powerSwitch */
        this.powerCode = '';
        /** the machine was switched off at its power switch (state info.switchedOff) */
        this.switchedOff = false;
        /** time the power switch was pressed, 0 = not waiting for the machine */
        this.powerOnAt = 0;
        /** @type {ioBroker.Timeout | undefined} */
        this.powerOnTimer = undefined;
        /** a manual wake-up (status.awake) waits for the machine switched on via its power switch, until this time */
        this.manualWakeUntil = 0;
        /** @type {{valid: boolean, oid: string, value: ioBroker.StateValue, schedule: boolean, manual: boolean}} */
        this.powerCfg = { valid: false, oid: '', value: null, schedule: false, manual: false };

        // cup tray heating, firmware 2.2.2 or newer (see lib/cupTray.js)
        /** @type {{temperature: number, wake: string}} settings: temperature for switching it on, wake mode */
        this.cupTrayCfg = { temperature: CT.CUP_TRAY_LIMITS.def, wake: CT.WAKE_MODES.next };
        /** @type {boolean | null} the firmware reports the heaters (state info.cupTraySupported), null = unknown */
        this.cupTraySupported = null;
        /** @type {number | null} cup tray target of the last status, null = the machine cannot heat it now */
        this.cupTrayCurrent = null;
        /** @type {number | null} last known cup tray target (kept while the machine sleeps), null = unknown */
        this.cupTrayKnown = null;
        /** @type {number | null} last known temperature while switched on (cupTray.targetTemperature), null = unknown */
        this.cupTrayLastTemp = null;
        /** @type {{temperature: number, wake: boolean, source: string} | null} waits until the machine is reachable */
        this.cupTrayPending = null;
        /** requests to the cup tray in progress (the status does not overwrite the states meanwhile) */
        this.cupTraySending = 0;
        /** a pending request is being sent */
        this.cupTrayFlushing = false;
        /** value of cupTray.request */
        this.cupTrayRequest = CT.REQUEST.none;
        /** schedule entries with "cup tray: activate" */
        this.cupTrayTerm = new CT.CupTrayTerm();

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

        this.cupTrayCfg = {
            temperature: CT.configTemperature(cfg.cupTrayTemperature),
            wake: cfg.cupTrayWake === CT.WAKE_MODES.now ? CT.WAKE_MODES.now : CT.WAKE_MODES.next,
        };

        await this.createObjects();
        this.subscribeStates('status.awake');
        this.subscribeStates('cupTray.enabled');
        this.subscribeStates('cupTray.targetTemperature');
        this.subscribeStates('profile.active');
        this.subscribeStates('brew.countReset');
        this.subscribeStates('schedule.enabled');
        this.subscribeStates('schedule.skipNext');

        const countState = await this.getStateAsync('brew.count');
        this.brewCount = countState && Number.isFinite(Number(countState.val)) ? Number(countState.val) : 0;
        const awakeState = await this.getStateAsync('status.awake');
        this.awakeValue = awakeState ? !!awakeState.val : null;
        await this.setChanged('brew.running', false);
        const powerState = await this.getStateAsync('info.powerSwitch');
        this.powerCode = powerState && typeof powerState.val === 'string' ? powerState.val : '';
        await this.restoreCupTrayRequest();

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
        await this.setupPowerSwitch();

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
                await this.noteFailure(err);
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
        const fixed = slow ? null : this.retryOverride();
        const delay = fixed !== null ? fixed : Math.round(base * (0.5 + 0.5 * Math.random()));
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
                delayOverride: () => this.retryOverride(),
            });
        }
        this.stream.start();
    }

    /**
     * Events are processed strictly one after another.
     *
     * @param {() => Promise<void>} fn - Work
     */
    /**
     * Log level "silly": raw data of the machine, whenever it differs from the last one of the same kind.
     *
     * @param {string} kind - "event status", "event profiles", "status answer"
     * @param {string} raw - Data as received
     */
    logRaw(kind, raw) {
        if (this.log.level !== 'silly' || this.lastRaw[kind] === raw) {
            return;
        }
        this.lastRaw[kind] = raw;
        this.log.silly(`Raw ${kind}: ${raw}`);
    }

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
        this.logRaw(`event ${ev.event}`, ev.data);
        let data;
        try {
            data = JSON.parse(ev.data);
        } catch {
            await this.warnOnce('Events', `invalid data in event "${ev.event}"`);
            return;
        }
        if (ev.event === 'status') {
            if (!(await this.applyFullStatus(data))) {
                await this.warnOnce('Events', 'status event without status value');
                return;
            }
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
                await this.noteFailure(err);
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
            const wasBlocking = this.updateBlocker() !== null;
            const prev = this.updateValue;
            this.updateValue = val;
            if (val === 'downloading') {
                this.log.info(
                    'A firmware update is being downloaded by the machine; no commands are sent to it meanwhile.',
                );
            } else if (val === 'ready') {
                this.log.info(
                    'A firmware update is ready on the machine; it is installed once confirmed at the machine.',
                );
            } else if (val === 'installing') {
                this.log.info(
                    'A firmware update is being installed on the machine; no commands are sent to it meanwhile.',
                );
            } else if (val && !C.UPDATE_STATES.includes(val)) {
                this.log.debug(`Unknown update state "${val}"`);
            } else if (prev !== null) {
                this.log.debug(`Firmware update state ${prev || 'none'} -> none`);
            }
            if (wasBlocking && this.updateBlocker() === null) {
                this.log.info(
                    `Firmware update: ${prev} finished${val ? ` (now ${val})` : ''}, commands are sent to the machine again.`,
                );
                if (this.cupTrayPending) {
                    void this.flushCupTray().catch(e => this.logUnexpected('Cup tray', e));
                }
            }
        }
        await this.setChanged('status.update', val);
    }

    /** @returns {string | null} Why no command may be sent because of a firmware update, or null */
    updateBlocker() {
        return this.updateValue && C.UPDATE_BLOCKING_STATES.includes(this.updateValue)
            ? `firmware update in progress (${this.updateValue})`
            : null;
    }

    // ------------------------------------------------------------------ power switch

    /** Reads and checks the settings of the power switch (a data point that switches the machine on) */
    async setupPowerSwitch() {
        const cfg = /** @type {Record<string, unknown>} */ (this.config);
        const oid = String(cfg.powerSwitchOid || '').trim();
        const schedule = !!cfg.powerSwitchSchedule;
        const manual = !!cfg.powerSwitchManual;
        this.powerCfg = { valid: false, oid, value: null, schedule: false, manual: false };
        const switchedOff = await this.getStateAsync('info.switchedOff');
        this.switchedOff = !!(switchedOff && switchedOff.val);
        if (!oid) {
            if (schedule || manual) {
                this.log.warn('Power switch: no data point chosen, the machine is not switched on.');
            }
            return;
        }
        const parsed = PS.parseValue(await this.powerTarget(oid), cfg.powerSwitchValue);
        if ('error' in parsed) {
            if (schedule || manual) {
                this.log.warn(
                    `Power switch ${oid}: ${this.tEn(parsed.error, parsed.vars)} The machine is not switched on.`,
                );
            }
            return;
        }
        this.powerCfg = { valid: true, oid, value: parsed.value, schedule, manual };
        if (schedule || manual) {
            const uses = [schedule && 'the wake-up schedule', manual && 'manual wake-ups']
                .filter(Boolean)
                .join(' and ');
            this.log.info(`Power switch ${oid} = ${JSON.stringify(parsed.value)} is used for ${uses}.`);
        }
    }

    /**
     * @param {string} oid - Id of the data point that switches the machine on
     * @returns {Promise<ReturnType<typeof PS.describeTarget>>} Description or error key
     */
    async powerTarget(oid) {
        if (oid === this.namespace || oid.startsWith(`${this.namespace}.`)) {
            return { error: 'psOwn' };
        }
        let obj = null;
        try {
            obj = await this.getForeignObjectAsync(oid);
        } catch {
            obj = null;
        }
        return PS.describeTarget(obj);
    }

    /**
     * Delay of the next attempt to reach the machine while it is switched off at its power switch or being
     * switched on; null = the normal delays (as the MARO python library).
     *
     * @returns {number | null} Delay in ms
     */
    retryOverride() {
        const T = PS.POWER_TIMING;
        if (this.powerOnAt) {
            const t = Date.now() - this.powerOnAt;
            return t < T.bootWaitMs ? T.bootWaitMs - t : T.fastRetryMs;
        }
        if (this.switchedOff || this.switchOff.pending) {
            return T.offRetryMs;
        }
        return null;
    }

    /** Plans waiting attempts to reach the machine again, after the delay override changed */
    kickRetries() {
        if (this.stopping) {
            return;
        }
        if (this.stream) {
            this.stream.reschedule();
        }
        if (this.connectTimer) {
            this.clearTimeout(this.connectTimer);
            this.connectTimer = undefined;
            this.scheduleConnect(false);
        }
        if (this.polling && this.statusTimer) {
            this.scheduleStatus();
        }
    }

    /**
     * A request or the live updates failed because the machine is not reachable: recognises whether it was
     * switched off at its power switch (see lib/powerSwitch.js).
     *
     * @param {import('./lib/maroClient').MaroError} err - Error
     */
    async noteFailure(err) {
        if (this.switchedOff || this.stopping) {
            return;
        }
        const pendingBefore = this.switchOff.pending;
        const before = this.switchOff.failure(err, {
            status: this.lastStatus !== null ? this.lastStatus : this.lastKnownStatus,
            update: this.updateValue,
        });
        if (!before) {
            if (!pendingBefore && this.switchOff.pending) {
                this.kickRetries(); // the API stopped: check more often whether the machine disappears
            }
            return;
        }
        const code = PS.decide(before);
        this.switchedOff = true;
        await this.setChanged('info.switchedOff', true);
        await this.setPowerCode(code);
        this.log.info(
            `Machine switched off at its power switch (last status ${before.status || 'unknown'}${before.update ? `, firmware update ${before.update}` : ''}).`,
        );
        if (code !== 'ready' && this.powerCfg.valid && (this.powerCfg.schedule || this.powerCfg.manual)) {
            this.log.info(`The power switch will not be used: ${PS.POWER_SWITCH_LABELS[code]}.`);
        }
        this.kickRetries();
    }

    /**
     * @param {string} code - Value of info.powerSwitch
     */
    async setPowerCode(code) {
        this.powerCode = code;
        await this.setChanged('info.powerSwitch', code);
    }

    /** The machine answered: it is switched on (again) */
    async machineBack() {
        this.switchOff.reset();
        if (this.powerOnAt) {
            this.log.info(
                `Machine reachable ${Math.round((Date.now() - this.powerOnAt) / 1000)} s after pressing its power switch.`,
            );
            this.powerOnAt = 0;
        }
        if (this.powerOnTimer) {
            this.clearTimeout(this.powerOnTimer);
            this.powerOnTimer = undefined;
        }
        if (this.switchedOff) {
            this.switchedOff = false;
            await this.setChanged('info.switchedOff', false);
        }
        if (this.powerCode) {
            await this.setPowerCode('');
        }
        if (this.manualWakeUntil) {
            const until = this.manualWakeUntil;
            this.manualWakeUntil = 0;
            if (Date.now() <= until) {
                void this.wakeAfterPowerOn().catch(e => this.logUnexpected('Power switch', e));
            }
        }
        if (this.cupTrayPending) {
            void this.flushCupTray().catch(e => this.logUnexpected('Cup tray', e));
        }
    }

    /**
     * Presses the power switch if the machine is unreachable and was switched off at its power switch while at
     * rest. Never presses it otherwise: pressing it on a machine that is switched on starts its switch-off.
     *
     * @param {string} reason - Reason for the log
     * @returns {Promise<boolean>} true if the machine is being switched on
     */
    async powerOn(reason) {
        if (this.stopping || !this.powerCfg.valid || this.mode !== 'offline') {
            return false;
        }
        if (this.powerOnAt) {
            return true; // already being switched on
        }
        if (this.powerCode !== 'ready') {
            if (!this.switchedOff) {
                await this.setPowerCode('notSwitchedOff');
            }
            this.log.warn(
                `Power switch not pressed (${reason}): ${PS.POWER_SWITCH_LABELS[this.powerCode] || this.powerCode}.`,
            );
            return false;
        }
        try {
            await this.setForeignStateAsync(this.powerCfg.oid, this.powerCfg.value, false);
        } catch (e) {
            this.log.warn(`Power switch ${this.powerCfg.oid} could not be set (${reason}): ${e.message}`);
            return false;
        }
        const T = PS.POWER_TIMING;
        this.powerOnAt = Date.now();
        await this.setPowerCode('triggered');
        this.log.info(
            `Power switch pressed (${reason}): ${this.powerCfg.oid} = ${JSON.stringify(this.powerCfg.value)}, waiting for the machine.`,
        );
        this.powerOnTimer = this.setTimeout(() => {
            this.powerOnTimer = undefined;
            void this.powerOnTimeout().catch(e => this.logUnexpected('Power switch', e));
        }, T.bootWaitMs + T.fastWindowMs);
        this.kickRetries();
        return true;
    }

    /** The machine did not become reachable after pressing its power switch */
    async powerOnTimeout() {
        if (!this.powerOnAt || this.stopping) {
            return;
        }
        const T = PS.POWER_TIMING;
        this.powerOnAt = 0;
        this.manualWakeUntil = 0;
        await this.setPowerCode('failed');
        if (this.cupTrayRequest === CT.REQUEST.poweringOn) {
            await this.setCupTrayRequest(CT.REQUEST.pending);
        }
        this.log.warn(
            `Machine not reachable ${(T.bootWaitMs + T.fastWindowMs) / 1000} s after pressing its power switch. It is not pressed again before the machine was reachable.`,
        );
    }

    /** A manual wake-up waited for the machine switched on via its power switch: preheat now (busy: retry) */
    async wakeAfterPowerOn() {
        for (let attempt = 1; attempt <= 3; attempt++) {
            if (this.stopping || this.mode !== 'ok' || !this.client) {
                return;
            }
            if (this.lastStatus !== 'sleeping') {
                this.log.info(`Machine switched on, status ${this.lastStatus}: no wake-up needed.`);
                return;
            }
            try {
                const res = await this.client.setAction('preheat');
                if (this.stopping) {
                    return;
                }
                await this.applyFullStatus(res);
                await this.writeAwake(!C.ASLEEP_STATUSES.includes(String(this.lastStatus)), true);
                this.scheduleStatus();
                this.log.info(`Command preheat executed after switching on, status ${res.status || '?'}`);
                return;
            } catch (err) {
                if (this.stopping) {
                    return;
                }
                if (err.kind !== 'busy' || attempt === 3) {
                    this.log.warn(
                        `Command preheat after switching on failed: ${err.kind === 'busy' ? 'machine busy (409)' : err.message}`,
                    );
                    return;
                }
                await this.delay(60000);
            }
        }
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
            getMachine: () => ({
                reachable: this.mode === 'ok',
                status: this.lastStatus,
                update: this.updateBlocker() ? this.updateValue : null,
            }),
            refresh: () => this.updateStatus(),
            wake: () => this.scheduleAction('preheat'),
            sleep: () => this.scheduleAction('sleep'),
            onSkipConsumed: () =>
                void this.setStateAsync('schedule.skipNext', false, true).catch(e => this.logUnexpected('Schedule', e)),
            powerOn: this.powerCfg.schedule ? () => this.powerOn('wake-up schedule') : undefined,
            powerOnWaitMs: PS.POWER_TIMING.bootWaitMs + PS.POWER_TIMING.fastWindowMs,
            cupTrayStart: (entry, label) => this.cupTrayScheduleStart(entry, label),
            cupTrayEnd: async () => this.endCupTrayTermWindow(),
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
            const dropped = this.cupTrayTerm.expire();
            if (dropped) {
                this.log.info(
                    `Schedule ${dropped}: cup tray heating not set, the machine did not report it within ${CT.TERM_WAIT_MS / 60000} min.`,
                );
            }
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
        await this.applyFullStatus(res);
        this.scheduleStatus(); // poll with the interval of the new status
    }

    /**
     * @param {() => void} callback - Callback
     */
    onUnload(callback) {
        try {
            this.stopping = true;
            this.stopUpdates();
            if (this.powerOnTimer) {
                this.clearTimeout(this.powerOnTimer);
                this.powerOnTimer = undefined;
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
            commandGate: () => this.updateBlocker(),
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
            ['cupTray', objectName('cupTray')],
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
                'info.switchedOff',
                {
                    name: objectName('info.switchedOff'),
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false,
                    def: false,
                },
            ],
            [
                'info.powerSwitch',
                {
                    name: objectName('info.powerSwitch'),
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    def: '',
                    states: PS.POWER_SWITCH_LABELS,
                },
            ],
            [
                'info.cupTraySupported',
                {
                    name: objectName('info.cupTraySupported'),
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false,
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
                'status.waterEmpty',
                {
                    name: objectName('status.waterEmpty'),
                    type: 'boolean',
                    role: 'indicator.maintenance.water',
                    read: true,
                    write: false,
                },
            ],
            [
                'status.fault',
                {
                    name: objectName('status.fault'),
                    type: 'boolean',
                    role: 'indicator.error',
                    read: true,
                    write: false,
                },
            ],
            [
                'status.preheatProgress',
                {
                    name: objectName('status.preheatProgress'),
                    type: 'number',
                    role: 'value',
                    unit: '%',
                    min: 0,
                    max: 100,
                    read: true,
                    write: false,
                },
            ],
            [
                'cupTray.enabled',
                {
                    name: objectName('cupTray.enabled'),
                    type: 'boolean',
                    role: 'switch.enable',
                    read: true,
                    write: true,
                },
            ],
            [
                'cupTray.targetTemperature',
                {
                    name: objectName('cupTray.targetTemperature'),
                    type: 'number',
                    role: 'level.temperature',
                    unit: '°C',
                    min: CT.CUP_TRAY_LIMITS.min,
                    max: CT.CUP_TRAY_LIMITS.max,
                    step: 1,
                    read: true,
                    write: true,
                },
            ],
            [
                'cupTray.heatingPossible',
                {
                    name: objectName('cupTray.heatingPossible'),
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false,
                    def: false,
                },
            ],
            [
                'cupTray.request',
                {
                    name: objectName('cupTray.request'),
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                    def: CT.REQUEST.none,
                    states: CT.REQUEST_LABELS,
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
            const fixed = this.mode === 'offline' ? this.retryOverride() : null;
            return fixed !== null ? Math.min(fixed, s.pollFaultMs) : s.pollFaultMs;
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
            await this.noteFailure(err);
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
        this.logRaw('status answer', JSON.stringify(res));
        if (!(await this.applyFullStatus(res))) {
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
        await this.machineBack();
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
        const how = this.switchedOff
            ? 'Machine switched off at its power switch'
            : this.lastKnownStatus === 'shutting_down'
              ? 'Machine switched off'
              : 'Machine unreachable (switched off or network problem)';
        const s = this.settings;
        const retry = this.polling ? `retry every ${s.pollFaultMs / 1000} s` : 'reconnecting automatically';
        this.log.info(`${how}, ${retry} (${err.message})`);
        await this.setChanged('info.connection', false);
        await this.setChanged('status.state', C.STATUS_OFFLINE);
        await this.writeAwake(false);
        await this.setChanged('status.screenLocked', false);
        await this.setChanged('status.waterEmpty', null);
        await this.setChanged('status.fault', null);
        await this.setChanged('info.lastError', `Status: ${err.message}`);
        this.cupTrayCurrent = null;
        this.progressLog.reset();
        if (this.cupTraySupported) {
            await this.setChanged('status.preheatProgress', null);
            await this.setChanged('cupTray.heatingPossible', false);
        }
        this.endCupTrayTermAsleep();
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
        await this.applyAlerts(prev, s);
        await this.trackBrew(s, startObserved);
        if (prev !== null && !C.ASLEEP_STATUSES.includes(prev) && C.ASLEEP_STATUSES.includes(s)) {
            this.endCupTrayTermAsleep();
        }
        return true;
    }

    /**
     * Water tank empty and fault: status.waterEmpty and status.fault, with a line in the log when they begin and end
     * (so an empty tank is also recorded without the debug log).
     *
     * @param {string | null} prev - Previous status, null = unknown
     * @param {string} next - New status
     */
    async applyAlerts(prev, next) {
        const empty = next === C.WATER_EMPTY_STATUS;
        const fault = next === C.FAULT_STATUS;
        if (empty && prev !== C.WATER_EMPTY_STATUS) {
            this.log.info('Water tank empty (reported by the machine).');
        } else if (!empty && prev === C.WATER_EMPTY_STATUS) {
            this.log.info(`Water tank no longer reported empty (status ${next}).`);
        }
        if (fault && prev !== C.FAULT_STATUS) {
            this.log.warn('The machine reports a fault (panic): it was stopped and needs a restart.');
        } else if (!fault && prev === C.FAULT_STATUS) {
            this.log.info(`The machine no longer reports a fault (status ${next}).`);
        }
        await this.setChanged('status.waterEmpty', empty);
        await this.setChanged('status.fault', fault);
    }

    /**
     * Writes a status answer or status event: the firmware update phase (API v1), the status and, from firmware
     * 2.2.2, the heaters and the active profile.
     *
     * @param {unknown} data - Status object of the API ({status, update, machine})
     * @returns {Promise<boolean>} false if it has no status value
     */
    async applyFullStatus(data) {
        const d = /** @type {Record<string, unknown>} */ (data && typeof data === 'object' ? data : {});
        if (this.apiMode !== 'legacy' && 'update' in d) {
            // first: the update phase decides whether commands following from this status may be sent
            await this.applyUpdate(d.update);
        }
        if (!(await this.applyStatus(d.status))) {
            return false;
        }
        await this.applyMachine(d);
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

    // ------------------------------------------------------------------ cup tray heating (firmware 2.2.2)

    /**
     * Writes the heaters and the active profile of a status (firmware 2.2.2 or newer). Without them the firmware
     * is older: the cup tray is not available.
     *
     * @param {Record<string, unknown>} data - Status object of the API
     */
    async applyMachine(data) {
        const h = CT.parseMachine(data);
        const supported = this.apiMode !== 'legacy' && h.supported;
        if (supported !== this.cupTraySupported) {
            if (supported) {
                this.log.info('Cup tray heating available (firmware 2.2.2 or newer).');
            } else {
                this.log.info('Cup tray heating not available: MARO firmware 2.2.2 or newer required.');
            }
            this.cupTraySupported = supported;
        }
        await this.setChanged('info.cupTraySupported', supported);
        if (!supported) {
            this.cupTrayCurrent = null;
            await this.setChanged('status.preheatProgress', null);
            await this.setChanged('cupTray.heatingPossible', false);
            const term = this.cupTrayTerm.cancel();
            if (term) {
                this.log.info(`Schedule ${term}: cup tray heating dropped, the firmware does not support it.`);
            }
            if (this.cupTrayPending) {
                this.cupTrayPending = null;
                await this.rejectCupTray('not sent, MARO firmware 2.2.2 or newer required');
            }
            return;
        }
        const progress = this.progressLog.next(h.preheat);
        if (progress) {
            this.log.debug(progress);
        }
        await this.setChanged('status.preheatProgress', h.preheat);
        if (h.target !== this.cupTrayCurrent) {
            this.log.debug(
                `Cup tray target ${describeCupTray(this.cupTrayCurrent)} -> ${describeCupTray(h.target)}${h.target === null ? ' (asleep: the stored setting is not reported)' : ''}`,
            );
        }
        this.cupTrayCurrent = h.target;
        await this.setChanged('cupTray.heatingPossible', h.target !== null);
        if (h.target !== null) {
            this.cupTrayKnown = h.target;
            if (!this.cupTrayPending && !this.cupTraySending) {
                await this.writeCupTrayStates(h.target, false);
            }
            this.cupTrayTermTarget(h.target);
        }
        if (h.activeProfile !== undefined) {
            await this.applyActiveProfile(h.activeProfile);
        }
    }

    /**
     * Writes cupTray.enabled and cupTray.targetTemperature from a target temperature. Switched off, the
     * temperature keeps its last value.
     *
     * @param {number | null} target - Target temperature in °C, 0 = off, null = unknown
     * @param {boolean} force - Acknowledge even if unchanged (answer to a command)
     */
    async writeCupTrayStates(target, force) {
        const write = (/** @type {string} */ id, /** @type {ioBroker.StateValue} */ val) =>
            force ? this.setStateAsync(id, val, true) : this.setChanged(id, val);
        if (target === null) {
            await write('cupTray.enabled', null);
            return;
        }
        await write('cupTray.enabled', target > 0);
        if (target > 0) {
            this.cupTrayLastTemp = target;
            await write('cupTray.targetTemperature', target);
        } else if (force) {
            // switched off: an unacknowledged temperature gets back its last value
            const st = await this.getStateAsync('cupTray.targetTemperature');
            if (st && !st.ack) {
                await this.setStateAsync('cupTray.targetTemperature', this.cupTrayLastTemp, true);
            }
        }
    }

    /**
     * The active profile of the status (firmware 2.2.2): keeps profile.active up to date between the
     * profile events.
     *
     * @param {string | null} id - Active profile, null = none
     */
    async applyActiveProfile(id) {
        if (id === this.profileCache.active) {
            return;
        }
        this.log.debug(`Active profile ${this.profileCache.active || 'none'} -> ${id || 'none'} (status)`);
        this.profileCache = { ...this.profileCache, active: id };
        const p = this.profileCache.profiles.find(x => String(x.id) === id);
        await this.setChanged('profile.active', id || '');
        await this.setChanged('profile.activeName', p && p.name !== undefined && p.name !== null ? String(p.name) : '');
    }

    /**
     * @param {number} value - Value of cupTray.request
     */
    async setCupTrayRequest(value) {
        this.cupTrayRequest = value;
        await this.setChanged('cupTray.request', value);
    }

    /**
     * A request to the cup tray left over from before the restart (cupTray.enabled or targetTemperature written
     * but not acknowledged): it is sent as soon as the machine is reachable.
     */
    async restoreCupTrayRequest() {
        const req = await this.getStateAsync('cupTray.request');
        const enabled = await this.getStateAsync('cupTray.enabled');
        const temp = await this.getStateAsync('cupTray.targetTemperature');
        const waiting = req && Number(req.val) > CT.REQUEST.none;
        const last = temp && temp.ack ? CT.parseTemperature(temp.val) : null;
        this.cupTrayLastTemp = last && 'value' in last ? last.value : null;
        /** @type {{ts: number, temperature: number} | null} */
        let wanted = null;
        if (waiting && enabled && !enabled.ack && enabled.val !== null) {
            wanted = { ts: enabled.ts, temperature: enabled.val ? this.cupTrayCfg.temperature : 0 };
        }
        if (waiting && temp && !temp.ack) {
            const t = CT.parseTemperature(temp.val);
            if ('value' in t && (!wanted || temp.ts > wanted.ts)) {
                wanted = { ts: temp.ts, temperature: t.value };
            }
        }
        if (wanted) {
            this.cupTrayPending = { temperature: wanted.temperature, wake: false, source: 'request before restart' };
            this.log.info(
                `Cup tray heating ${wanted.temperature > 0 ? `${wanted.temperature} °C` : 'off'}: request from before the restart, sent as soon as the machine is reachable.`,
            );
            await this.setCupTrayRequest(CT.REQUEST.pending);
        } else {
            await this.setCupTrayRequest(CT.REQUEST.none);
        }
    }

    /**
     * cupTray.enabled was written.
     *
     * @param {ioBroker.StateValue} val - Wanted value
     */
    async commandCupTrayEnabled(val) {
        const on = val === true || val === 'true' || val === 1 || val === '1';
        this.cancelCupTrayTerm();
        await this.requestCupTray(on ? this.cupTrayCfg.temperature : 0, {
            wake: on && this.cupTrayCfg.wake === CT.WAKE_MODES.now,
            source: 'manual',
        });
    }

    /**
     * cupTray.targetTemperature was written: sets the temperature and so switches the cup tray heating on.
     *
     * @param {ioBroker.StateValue} val - Wanted temperature
     */
    async commandCupTrayTemperature(val) {
        const t = CT.parseTemperature(val);
        if ('error' in t) {
            await this.rejectCupTray(`invalid temperature, ${t.error}`);
            return;
        }
        this.cancelCupTrayTerm();
        await this.requestCupTray(t.value, { wake: false, source: 'manual' });
    }

    /** A manual change of the cup tray ends a running schedule entry without restoring */
    cancelCupTrayTerm() {
        const term = this.cupTrayTerm.cancel();
        if (term) {
            this.log.info(`Schedule ${term}: cup tray heating changed by command, not restored afterwards.`);
        }
    }

    /**
     * A command to the cup tray was not executed: reports it and writes the known values back.
     *
     * @param {string} msg - Reason
     */
    async rejectCupTray(msg) {
        this.log.warn(`Cup tray heating: ${msg}`);
        await this.setStateAsync('info.lastError', `Cup tray heating: ${msg}`, true);
        await this.setCupTrayRequest(CT.REQUEST.none);
        if (this.cupTrayKnown === null) {
            await this.setStateAsync('cupTray.enabled', null, true);
            const st = await this.getStateAsync('cupTray.targetTemperature');
            if (st && !st.ack) {
                await this.setStateAsync('cupTray.targetTemperature', this.cupTrayLastTemp, true);
            }
        } else {
            await this.writeCupTrayStates(this.cupTrayKnown, true);
        }
    }

    /**
     * Sends a cup tray target to the machine; a value sent while it sleeps is used once it is woken up.
     * Unreachable: kept until it is reachable again (switched on via its power switch first, if wanted and
     * configured). With `wake` a sleeping machine is woken up afterwards.
     *
     * @param {number} temperature - Target temperature in °C, 0 = off
     * @param {{wake: boolean, source: string}} opts - Wake up afterwards; origin for the log
     */
    async requestCupTray(temperature, opts) {
        const what = temperature > 0 ? `${temperature} °C` : 'off';
        if (this.stopping) {
            return;
        }
        if (this.cupTraySupported === false) {
            this.cupTrayPending = null;
            await this.rejectCupTray(`${what} not sent, MARO firmware 2.2.2 or newer required`);
            return;
        }
        if (this.mode === 'unconfigured' || this.mode === 'error' || !this.client) {
            this.cupTrayPending = null;
            await this.rejectCupTray(`${what} not sent, ${this.commandBlocker() || 'no client'}`);
            return;
        }
        const updating = this.updateBlocker();
        if (updating) {
            // also while the machine restarts for the installation
            this.cupTrayPending = { temperature, wake: opts.wake, source: opts.source };
            await this.setCupTrayRequest(CT.REQUEST.pending);
            this.log.info(`Cup tray heating ${what}: ${updating}, sent when it has finished.`);
            return;
        }
        if (this.mode === 'offline') {
            this.cupTrayPending = { temperature, wake: opts.wake, source: opts.source };
            if (opts.wake && this.powerCfg.manual && (await this.powerOn('cup tray heating'))) {
                await this.setCupTrayRequest(CT.REQUEST.poweringOn);
                this.log.info(`Cup tray heating ${what}: machine is switched on via its power switch, sent then.`);
            } else {
                await this.setCupTrayRequest(CT.REQUEST.pending);
                this.log.info(`Cup tray heating ${what}: machine not reachable, sent as soon as it is reachable.`);
            }
            return;
        }
        this.cupTraySending++;
        let res;
        try {
            res = await this.client.setCupTray(temperature);
        } catch (err) {
            if (this.stopping) {
                return;
            }
            if (err.kind === 'superseded') {
                this.log.debug(`Cup tray heating ${what} replaced by a newer command before it was sent`);
                return; // the newer command acknowledges the states
            }
            if (err.kind === 'unreachable') {
                this.cupTrayPending = { temperature, wake: opts.wake, source: opts.source };
                await this.setCupTrayRequest(CT.REQUEST.pending);
                this.log.info(
                    `Cup tray heating ${what}: machine not reachable (${err.message}), sent as soon as it is reachable.`,
                );
                return;
            }
            if (err.kind === 'blocked') {
                // a firmware update started while the command waited in the queue
                this.cupTrayPending = { temperature, wake: opts.wake, source: opts.source };
                await this.setCupTrayRequest(CT.REQUEST.pending);
                this.log.info(`Cup tray heating ${what}: ${err.message}, sent when the update has finished.`);
                return;
            }
            this.cupTrayPending = null;
            await this.rejectCupTray(`${what} failed: ${err.kind === 'busy' ? 'machine busy (409)' : err.message}`);
            return;
        } finally {
            this.cupTraySending--;
        }
        if (this.stopping) {
            return;
        }
        this.cupTrayPending = null;
        this.cupTrayKnown = temperature; // asleep the answer reports null, but the value is stored
        await this.applyFullStatus(res);
        await this.writeCupTrayStates(temperature, true);
        this.log.info(`Cup tray heating ${what} (${opts.source}).`);
        if (opts.wake && this.lastStatus === 'sleeping') {
            await this.setCupTrayRequest(CT.REQUEST.waking);
            try {
                const r = await this.client.setAction('preheat');
                if (this.stopping) {
                    return;
                }
                await this.applyFullStatus(r);
                await this.writeAwake(!C.ASLEEP_STATUSES.includes(String(this.lastStatus)), true);
                this.scheduleStatus();
                this.log.info(`Machine woken up for the cup tray heating, status ${r.status || '?'}`);
            } catch (err) {
                if (!this.stopping && err.kind !== 'superseded') {
                    this.log.warn(
                        `Cup tray heating set, but waking the machine failed: ${err.kind === 'busy' ? 'machine busy (409)' : err.message}`,
                    );
                }
            }
        }
        await this.setCupTrayRequest(CT.REQUEST.none);
    }

    /** The machine is reachable again or a firmware update finished: sends a pending cup tray request */
    async flushCupTray() {
        const p = this.cupTrayPending;
        if (!p || this.cupTrayFlushing || this.stopping || this.mode !== 'ok' || this.updateBlocker()) {
            return;
        }
        this.cupTrayFlushing = true;
        try {
            const after = p.source.endsWith(', sent later') ? p.source : `${p.source}, sent later`;
            await this.requestCupTray(p.temperature, { wake: p.wake, source: after });
        } finally {
            this.cupTrayFlushing = false;
        }
    }

    /**
     * A schedule entry with "cup tray: activate" started (after its wake-up).
     *
     * @param {import('./lib/schedule').ScheduleEntry} entry - Entry
     * @param {string} label - Description of the entry
     */
    async cupTrayScheduleStart(entry, label) {
        if (this.cupTraySupported !== true) {
            this.log.info(`Schedule ${label}: cup tray heating ignored, MARO firmware 2.2.2 or newer required.`);
            return;
        }
        this.cupTrayTerm.begin(label, this.cupTrayCfg.temperature, entry.keepAwake);
        if (this.mode === 'ok' && this.cupTrayCurrent !== null) {
            this.cupTrayTermTarget(this.cupTrayCurrent);
        } else {
            this.log.debug(`Schedule ${label}: cup tray heating waits until the machine reports it.`);
        }
    }

    /**
     * The machine reported its cup tray target: a waiting schedule entry remembers it and sets its temperature.
     *
     * @param {number} target - Target temperature reported by the machine
     */
    cupTrayTermTarget(target) {
        const term = this.cupTrayTerm.term;
        const send = this.cupTrayTerm.onTarget(target);
        if (term && send === null && !term.waiting && term.previous === target && target === term.temperature) {
            this.log.debug(`Schedule ${term.label}: cup tray heating already at ${target} °C.`);
        }
        if (send !== null) {
            void this.requestCupTray(send, { wake: false, source: `schedule ${term ? term.label : ''}`.trim() }).catch(
                e => this.logUnexpected('Cup tray', e),
            );
        }
    }

    /**
     * End of a schedule entry with "cup tray: activate": restores the previous setting unless it was changed by
     * hand meanwhile.
     *
     * @param {{label: string, restore: number | null, changed: boolean} | null} r - Result of the term
     */
    finishCupTrayTerm(r) {
        if (!r) {
            return;
        }
        if (r.changed) {
            this.log.info(`Schedule ${r.label}: cup tray heating was changed meanwhile, not restored.`);
            return;
        }
        if (r.restore === null) {
            this.log.debug(`Schedule ${r.label}: cup tray heating needs no restore.`);
            return;
        }
        void this.requestCupTray(r.restore, { wake: false, source: `restored after schedule ${r.label}` }).catch(e =>
            this.logUnexpected('Cup tray', e),
        );
    }

    /** The machine fell asleep or became unreachable: ends a schedule entry without keep-warm window */
    endCupTrayTermAsleep() {
        this.finishCupTrayTerm(this.cupTrayTerm.machineAsleep(this.cupTrayKnown));
    }

    /** The keep-warm window of a schedule entry with "cup tray: activate" ended */
    endCupTrayTermWindow() {
        this.finishCupTrayTerm(this.cupTrayTerm.windowEnded(this.cupTrayKnown));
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
        if (this.profileCache.profiles.length && active !== this.profileCache.active) {
            this.log.debug(`Active profile ${this.profileCache.active || 'none'} -> ${active || 'none'} (profiles)`);
        }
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
            } else if (local === 'cupTray.enabled') {
                await this.commandCupTrayEnabled(state.val);
            } else if (local === 'cupTray.targetTemperature') {
                await this.commandCupTrayTemperature(state.val);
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
        return this.updateBlocker();
    }

    /**
     * @param {boolean} wanted - true = preheat, false = sleep
     */
    async commandAwake(wanted) {
        const action = wanted ? 'preheat' : 'sleep';
        const blocker = this.commandBlocker();
        if (wanted && this.mode === 'offline' && this.powerCfg.manual && (await this.powerOn('manual wake-up'))) {
            this.manualWakeUntil = Date.now() + PS.POWER_TIMING.bootWaitMs + PS.POWER_TIMING.fastWindowMs;
            this.log.info('Command preheat: machine is switched on via its power switch, wake-up follows.');
            await this.writeAwake(false, true);
            return;
        }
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
            if (await this.applyFullStatus(res)) {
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
        if (this.schedule && this.schedule.setEnabled(on)) {
            this.endCupTrayTermWindow();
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
     * @param {string} key - Text key
     * @param {Record<string, unknown>} [vars] - Values
     * @returns {string} English text (for the log)
     */
    tEn(key, vars) {
        const entry = TEXTS[key];
        return fill((entry && entry.en) || key, vars);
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
                case 'powerSwitchValues':
                    answer = await this.msgPowerSwitchValues(msg);
                    break;
                case 'powerSwitchInfo':
                    answer = await this.msgPowerSwitchInfo(msg);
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
     * Values for the drop-down "value to switch on"; no list (the dialog shows a text field) if the data
     * point has no value list.
     *
     * @param {Record<string, unknown>} msg - Values from the dialog
     * @returns {Promise<Array<{value: string, label: string, noTranslation: boolean}> | Record<string, never>>} Values
     */
    async msgPowerSwitchValues(msg) {
        const oid = String(msg.oid || '').trim();
        if (!oid) {
            return {};
        }
        const target = await this.powerTarget(oid);
        if ('error' in target || !target.options.length) {
            return {};
        }
        return target.options.map(o => ({ value: o.value, label: o.label, noTranslation: true }));
    }

    /**
     * Line below the data point: its type and whether the value fits.
     *
     * @param {Record<string, unknown>} msg - Values from the dialog
     * @returns {Promise<{text: string, style?: Record<string, string>}>} Text
     */
    async msgPowerSwitchInfo(msg) {
        const oid = String(msg.oid || '').trim();
        if (!oid) {
            return { text: this.t('psNoOid') };
        }
        const red = { color: '#d32f2f' };
        const target = await this.powerTarget(oid);
        if ('error' in target) {
            return { text: this.t(target.error, target.vars), style: red };
        }
        let info = this.t('psInfo', { type: target.type, role: target.role || '-' });
        if (target.min !== undefined || target.max !== undefined) {
            info += ` ${this.t('psRange', { min: target.min !== undefined ? target.min : '-', max: target.max !== undefined ? target.max : '-' })}`;
        }
        const parsed = PS.parseValue(target, msg.value);
        if ('error' in parsed) {
            return {
                text: `${info} ${this.t(parsed.error, parsed.vars)}`,
                style: parsed.error === 'psValueMissing' ? { color: '#e65100' } : red,
            };
        }
        return {
            text: `${info} ${this.t('psValueOk', { value: JSON.stringify(parsed.value) })}`,
            style: { color: '#2e7d32' },
        };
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
