![Logo](../../admin/maro.png)

# ioBroker.maro

## MARO Model 1 Adapter für ioBroker

> Dies ist mein allererster ioBroker-Adapter. Rückmeldungen und Fehlerberichte sind sehr willkommen.

Bindet die Espressomaschine [**MARO Model 1**](https://maro.coffee/en/products/maro-model-1) über ihre **lokale REST-API** (Firmware 2.2.0 oder neuer) an ioBroker an.

**Die Kommunikation läuft nur lokal.** Der Adapter spricht direkt in deinem Netzwerk mit der Maschine. Ein Konto bei
der MARO-Cloud und eine Internetverbindung werden (vorerst) nicht genutzt.

> **Haftungsausschluss:** Dies ist ein inoffizielles Community-Projekt. Es steht in keiner Verbindung zur
> MARO Coffee Engineering GmbH und wird von ihr weder unterstützt noch empfohlen. „MARO“ und „Model 1“ sind Namen
> ihres jeweiligen Inhabers und werden nur verwendet, um zu beschreiben, mit welchem Gerät dieser Adapter arbeitet.

### Was der Adapter kann

- Den Status der Maschine lesen (Abfragezyklus ist schneller während eines Bezugs)
- Die Maschine aufwecken (vorheizen) und schlafen legen
- Das Bezugsprofil für den nächsten Bezug auswählen
- Bezüge erkennen: Anzeige „Bezug läuft“, Beginn, Dauer und ein Zähler
- Weckzeiten: heizt die Maschine zu festen Zeiten aus dem Standby vor, hält sie auf Wunsch 10–60 Minuten warm und legt
  sie danach wieder schlafen
- „Ausgeschaltet“, „Fehler“ und „nicht konfiguriert“ erkennen
- Das TLS-Zertifikat der Maschine anhand eines hinterlegten SHA-256-Fingerprints prüfen, **bevor** der API-Token
  (dein Zugangsschlüssel) gesendet wird

Was die lokale API **nicht** bietet: die Maschine einschalten, einen Bezug starten, Rezepte oder Temperaturen ändern
oder Shot-Daten lesen.

### Voraussetzungen

- MARO Model 1 mit Firmware 2.2.0 oder neuer
- Der API-Token der Maschine. Hostname bzw. IPv4-Adresse und deinen persönlichen API-Token zeigt die Maschine unter
  „System Einstellungen/System Info/API-Token“ an.
- Die Maschine muss **am Gerät eingeschaltet** sein. Der Adapter kann sie zwar aus dem Schlaf wecken, aber nicht
  einschalten.
- Eine Adapterinstanz pro Maschine.
- Eine feste IP-Adresse für die Maschine im Router wird empfohlen.
  Dazu den Hostnamen der MARO unter „Einstellungen/WIFI/Details/Hostname“ ablesen, er beginnt mit „MM1-EG…“. Diesen
  kannst du z. B. in deiner FRITZ!Box unter „Netzwerk/Netzwerkverbindungen“ suchen und den Eintrag dort bearbeiten
  (Stift). In den „Details zum Gerät“ unter „Heimnetz/IPv4-Adresse“ dann die Option „IPv4-Adresse dauerhaft zuweisen“
  aktivieren (Menünamen von FRITZ!OS 8.51, bei anderen Versionen können sie abweichen).

### Getestet mit

| Komponente | Version |
|---|---|
| MARO Model 1 Firmware | 2.2.0 |
| js-controller | 7.2.5 |
| Admin | 8.3.15 |
| Node.js | 24.24.0 |

### Einstellungen

| Reiter | Einstellung | Vorgabe |
|---|---|---|
| Verbindung | Adresse der Maschine (IP oder Hostname), Pflichtfeld | – |
| Verbindung | Port (HTTPS) | 443 |
| Verbindung | API-Token, Pflichtfeld (verschlüsselt gespeichert) | – |
| Verbindung | Knopf „Verbindung testen“ (liest Status und Profile) | |
| Zertifikat | Zertifikat-Fingerprint (SHA-256) | bekannter Wert der Firmware 2.2.0 |
| Zertifikat | Knöpfe „Zertifikat der Maschine anzeigen“, „Fingerprint übernehmen“ (nach ausdrücklicher Bestätigung), „Auf MARO-Standard zurücksetzen“ | |
| Abfrage und Bezug | Abfragetakt während eines Bezugs | 1 s (1–5) |
| Abfrage und Bezug | Abfragetakt, wenn die Maschine wach ist | 2 s (2–20) |
| Abfrage und Bezug | Abfragetakt, wenn die Maschine schläft (Heizung aus) | 30 s (10–300) |
| Abfrage und Bezug | Nachprüfung bei Störung (ausgeschaltet oder Fehler) | 30 s (10–60) |
| Abfrage und Bezug | Mindestdauer für einen gezählten Bezug | 5 s (3–60) |

Je größer der Abfragetakt im wachen Zustand, desto später wird ein Bezug erkannt und desto kürzer fällt die gemessene
Dauer aus.

Hinweise zum Verhalten der Maschine (Firmware 2.2.0):

- Sie meldet `sleeping`, sobald ihre Heizung aus ist, zum Beispiel durch ihr Energiemanagement, auch wenn das Display
  noch an ist.
- Etwa 30 s nach der letzten Benutzung wechselt sie von selbst von `idle` zu `preheated` (Heizung an, Display gesperrt).
  Einige Minuten später schaltet ihr Energiemanagement die Heizung ab (`sleeping`).

Ist die WLAN-Verbindung der Maschine schwach, können einzelne Anfragen in eine Zeitüberschreitung laufen. Der Adapter
toleriert bis zu zwei fehlgeschlagene Anfragen in Folge und fragt langsamer ab, solange die Maschine langsam antwortet.
Die Antwortzeiten stehen im Debug-Log.

### Weckzeiten

**So sind Weckzeiten gedacht:** Aktiviere an der MARO den Energiesparmodus und lass die Maschine dauerhaft
eingeschaltet. Sie schaltet dann die Brühgruppenheizung nach einiger Zeit von selbst ab, wenn sie nicht benutzt wird
(Einstellungen dazu findest du in deiner MARO). Die Weckzeiten dieses Adapters sorgen nun dafür, dass sie zu
gewünschten Zeiten vorgeheizt ist. Auf Wunsch hält der Adapter sie danach eine Weile warm (weckt sie also wieder, wenn
der in der MARO eingestellte Energiesparmodus greift) und legt sie anschließend wieder schlafen.

Im Reiter „Weckzeiten“ schaltest du die Weckzeiten ein und legst mit „+“ Einträge an:

| Spalte | Bedeutung |
|---|---|
| aktiv | Eintrag ein/aus |
| Tage | täglich, Mo–Fr, Sa+So oder ein einzelner Wochentag |
| Startzeit | Uhrzeit des Weckens |
| warm halten | schläft die Maschine in dieser Zeit ein, wird sie kurz darauf wieder geweckt |
| Dauer | 10–60 Min. (nur mit „warm halten“) |
| danach schlafen legen | die Maschine am Ende gezielt schlafen legen (nur mit „warm halten“) |

Regeln:

- Die Maschine wird nur geweckt, wenn sie erreichbar ist und schläft (Heizung aus). Ist sie zur Startzeit
  ausgeschaltet, wird dieser Weckvorgang ausgelassen. Andere Einträge und die folgenden Tage sind davon nicht betroffen.
- Ein fehlgeschlagenes Wecken (zum Beispiel weil die Maschine beschäftigt ist) wird nach 1 Minute wiederholt,
  höchstens 3-mal.
- „warm halten“ weckt die Maschine höchstens alle 30 s. Legst du die Maschine während des Zeitraums über
  `status.awake` schlafen, pausiert das Warmhalten bis zum Ende des Zeitraums. Der Adapter kann nicht unterscheiden,
  ob die Maschine am Gerät oder von ihrem Energiemanagement schlafen gelegt wurde.
- „danach schlafen legen“ wartet, bis eine laufende Tätigkeit (Bezug, Dampf …) beendet ist, höchstens 15 Minuten.
- Es gilt die Uhrzeit des ioBroker-Hosts. Der Tag bezieht sich auf die Startzeit, ein Eintrag kann also über
  Mitternacht hinaus laufen.
- Ein Start, der erst mehr als 5 Minuten zu spät bemerkt wird (zum Beispiel nach einem Sprung der Systemuhr oder einem
  pausierten System), wird ausgelassen. Ein Warmhalte-Zeitraum, der in diesem Moment noch läuft, wird fortgesetzt.
- **Jedes Wecken über die API sperrt das Display der Maschine** (so ist die API MARO-seitig gebaut). Es muss am Gerät
  entsperrt werden. Mit „warm halten“ kann das mehrfach passieren.

Der Datenpunkt `schedule.enabled` (siehe unten) lässt sich mit eigenem Skript schalten (zum Beispiel für Urlaub oder
Anwesenheit), ohne den Adapter neu zu starten. Der Schalter in den Einstellungen legt nur den Anfangswert fest. Wird er
in den Einstellungen geändert, überschreibt er den Datenpunkt.

### Datenpunkte

| Datenpunkt | Typ | Zugriff | Beschreibung |
|---|---|---|---|
| `info.connection` | boolean | R | Maschine erreichbar und Anfragen erfolgreich |
| `info.lastError` | string | R | letzte Fehlermeldung |
| `info.certificate` | string | R | verwendeter Fingerprint: `standard` oder `custom` |
| `status.state` | string | R | Status der Maschine, dazu `offline`, `error` und `unconfigured` vom Adapter |
| `status.awake` | boolean | R/W | `true` = wecken/vorheizen, `false` = schlafen (auch `false`, solange die Heizung aus ist) |
| `status.screenLocked` | boolean | R | Display gesperrt (`preheating`/`preheated`): nach einem Wecken aus der Ferne und von der Maschine selbst einige Zeit nach der letzten Benutzung; Entsperren an der Maschine |
| `profile.active` | string | R/W | ID des aktiven Profils, mit einer Liste aller Profile |
| `profile.activeName` | string | R | Name des aktiven Profils |
| `profile.list` | string | R | alle Profile als JSON |
| `brew.running` | boolean | R | ein Bezug läuft |
| `brew.lastStart` | number | R | Beginn des letzten gezählten Bezugs (Zeitstempel) |
| `brew.lastDuration` | number | R | Dauer des letzten gezählten Bezugs in Sekunden |
| `brew.count` | number | R | Anzahl gezählter Bezüge (bleibt über Neustarts erhalten) |
| `brew.countReset` | boolean | W | `true` schreiben setzt `brew.count` zurück (andere Werte werden ignoriert) |
| `schedule.enabled` | boolean | R/W | Weckzeiten ein/aus (ohne Neustart) |
| `schedule.skipNext` | boolean | R/W | die nächste Weckzeit einmalig auslassen; setzt sich selbst zurück |
| `schedule.active` | boolean | R | ein Warmhalte-Zeitraum läuft |
| `schedule.current` | string | R | laufender Eintrag als Text, z. B. `Mo–Fr 06:30, warm halten 30 min`, sonst `keiner`; in der Sprache des Systems. In Skripten besser `schedule.active` verwenden. |
| `schedule.next` | number | R | Beginn der nächsten Weckzeit (Zeitstempel), 0 wenn keine |

### Verbindungsanzeige

| Situation | Mit Gerät verbunden | `status.state` |
|---|---|---|
| alles in Ordnung | ja (grün) | z. B. `idle` |
| Adresse oder Token fehlt | nein (gelb) | `unconfigured` |
| Maschine ausgeschaltet oder im Netzwerk nicht erreichbar | nein (gelb) | `offline` |
| Token abgelehnt, unerwartete Antwort, abweichendes Zertifikat | nein (gelb) | `error` |

Ein abweichendes Zertifikat erzeugt zusätzlich eine ioBroker-Benachrichtigung. Der API-Token wird in diesem Fall nie
gesendet.

### Hinweise zur Sicherheit

- Die Maschine bietet nur HTTPS (TLS 1.3) mit einem Zertifikat der nicht öffentlichen „MARO Root CA“. Der Adapter
  prüft das Zertifikat deshalb anhand seines SHA-256-Fingerprints und sendet erst danach den API-Token.
- Alle Maschinen mit Firmware 2.2.0 verwenden dasselbe Zertifikat. Die Prüfung schützt davor, dass sich andere Geräte in
  deinem Netzwerk als die Maschine ausgeben. Sie schützt nicht vor jemandem, der den Schlüssel einer Maschine
  ausgelesen hat.
- Empfehlung: Bring die Maschine in ein eigenes IoT- oder Gastnetz und erlaube nur ioBroker den Zugriff auf Port 443.

### Bekannte Probleme

**Erreichbarkeit der Maschine im Standby (Firmware 2.2.0):** Im Standby verliert die Maschine regelmäßig ihre
Netzwerkverbindung. In einem Test über Nacht **ohne den Adapter** (Ping jede Sekunde) war die Maschine 8-mal für
jeweils 20–27 Minuten nicht erreichbar, ab 03:00 Uhr fast genau alle 56 Minuten. Dazu kamen etwa alle 5 Minuten kurze
Phasen mit 1–3 s Verzögerung. Der Adapter hat darauf keinen Einfluss. Während einer solchen Phase

- wechselt `status.state` zu `offline` und die Verbindungsanzeige wird gelb,
- können Weckzeiten nicht ausgeführt werden (sie werden ausgelassen und protokolliert),
- werden keine Befehle gesendet.

Der Adapter erkennt die Rückkehr der Maschine automatisch. Beobachtest du dasselbe Verhalten, sieh bitte in den
Ereignissen deines Routers zur Maschine nach. Die Ursache liegt vermutlich bei der Maschine.

### Anfragen an die Maschine

Alle Anfragen einer Instanz laufen streng nacheinander, nie gleichzeitig. Zwischen zwei Anfragen liegen mindestens
0,5 s, nach einer Anfrage, die an einer nicht erreichbaren Maschine gescheitert ist, 5 s Pause. Befehle derselben Art
(wecken/schlafen, Profil) ersetzen sich gegenseitig, solange sie warten: Nur der neueste wird gesendet, und ein Befehl,
der länger als 30 s gewartet hat, wird mit einer Warnung verworfen. Verbindungen werden nach jeder Anfrage sauber
geschlossen.

### Danksagung

Dieser Adapter wurde von Grund auf für ioBroker geschrieben, es wurde kein Code übernommen. Das Wissen über die lokale
API stammt aus der OpenAPI-Beschreibung, die die Maschine selbst bereitstellt. Vielen Dank an die Autoren zweier
Home-Assistant-Integrationen, deren Arbeit sehr geholfen hat:

- [ressl/maro-model-1](https://github.com/ressl/maro-model-1): das Zertifikat der Firmware 2.2.0 als hinterlegter
  Standard-Fingerprint, Erfahrungen mit dem Wiederholen von Anfragen nach kurzen Verbindungsabbrüchen sowie Ideen zur
  Bezugserkennung und zum morgendlichen Vorheizen, aus denen der Bezugszähler und die Weckzeiten entstanden sind.
- [Zaunei/hass_integration_maro_community](https://github.com/Zaunei/hass_integration_maro_community): der rein lokale
  Ansatz und die Idee, ein unbekanntes Zertifikat vom Benutzer bestätigen zu lassen.

Änderungsprotokoll und Lizenz stehen im englischen [README](../../README.md).
