# Trio – Gruppenchat für Mensch + Claude + ChatGPT + Grok

![Vorschau](docs/vorschau.png)

Ein Messenger, in dem du mit drei KIs gleichzeitig an einem Projekt arbeitest.
Alle sehen denselben Verlauf, holen sich per `@Name` gegenseitig dazu und verteilen
Aufgaben auf ein gemeinsames Board. Optional lesen sie ein GitHub-Repo und schlagen
Änderungen als Pull Request vor.

Läuft als Cloudflare Worker mit einem Durable Object (Chatraum mit SQLite-Speicher).

Live: https://trio-chat.iphone5-florian.workers.dev · Statuscheck: `/health`

## Aufbau

```
src/
  worker.js                 Einstieg: liefert die App aus, leitet /ws an den Chatraum
  room.js                   Chatraum: Speicher, Verbindung, Ausführen der Antworten
  team.js                   Wer ist wann dran und warum (reine Ablauflogik)
  projects.js               Projekte: Name, Beschreibung, Repository (ein Chat hat höchstens eins)
  jobs.js                   Aufträge, die von Anfang bis Ende durchlaufen
  connections.js            Zugänge zu Diensten per Karte (GitHub, Cloudflare, GitLab …)
  browser.js                Gemeinsames Browserfenster (Chrome bei Cloudflare, ein Tab je Chat)
  routines.js               Was Trio von selbst beginnt: Zeitplan und Test-Wächter
  applab.js                 App-Labor: iPhone-Apps im Simulator auf einem Mac von GitHub
  preview.js                Abgeschotteter Rahmen für die HTML-Vorschau
  mcp.js                    Anmeldung und Werkzeuge von Diensten über MCP
  settings.js               Standardwerte, Grenzen, Prüfung, Umstellung alter Stände
  office.js                 Text aus Word, Excel und PowerPoint
  agents.js                 Die drei KI-Mitglieder (Name, Anbieter, Standardmodell, Rolle)
  prompt.js                 Systemanweisung + Chatverlauf für ein Mitglied
  security.js               Passwort (PBKDF2) und Sitzungen

  ai/                       KI-Clients – alle hinter derselben Schnittstelle
    client.js               AIClient: sendMessage · streamMessage · getModels
    http.js                 schlanker HTTP-/SSE-Client (kein Anbieter-SDK)
    anthropic.js            Claude (Messages API)
    openai-compatible.js    ChatGPT (OpenAI) und Grok (api.x.ai)
    grok.js                 alles Grok-Spezifische an einer Stelle
    registry.js             ClientRegistry: Factory nach Anbieter + Anmeldeart

  auth/                     Anmeldung – getrennt von den Clients
    credentials.js          CredentialStore: einziger Ort für Zugangsdaten
    providers.js            AuthProvider: ApiKeyAuthProvider, SessionAuthProvider

  tools/                    Werkzeuge, die die KIs aufrufen können
    tasks.js                Aufgaben-Board
    github.js               Repo lesen, Tests, Pull Requests öffnen, zusammenführen, live stellen
    repo-search.js          Textsuche im ganzen Repo
    files.js                Anhänge öffnen (auch ältere Bilder), Dateien schicken
    projects.js             Aus einem Chat ein Projekt machen
    app.js                  IPA starten, bedienen, ansehen
    browser.js              Webseiten öffnen, bedienen, ansehen, um Hilfe bitten
    services.js             Zugang anfordern, verbundene Dienste benutzen
    memory.js               Gedächtnis des Teams, Suche im Verlauf
    web.js                  Webseiten lesen (nur Links, die ein Mensch geschickt hat)

  ui/index.html             Die App-Oberfläche (eine Datei)
labor/                      Läuft auf dem Mac: IPA umbauen, Simulator, Fahrer (UI-Test)
test/                       Tests mit Bun (Cloudflare-Laufzeit nachgebildet)
```

### Wie die Teile zusammenhängen

```
room.js ──► registry.create({ provider, authType, model, credentials })
              │
              ├─► AuthProvider  (liest nur aus dem CredentialStore)
              └─► AIClient      (bekommt den AuthProvider injiziert)

room.js spricht danach nur noch mit AIClient.streamMessage(...)
```

- **AIClient** (`ai/client.js`): `sendMessage(request)`, `streamMessage(request)`, `getModels()`.
  Nachrichten und Werkzeuge kommen in einem neutralen Format; jeder Client übersetzt selbst.
- **AuthProvider** (`auth/providers.js`): liefert pro Anfrage `{ headers, baseUrl? }`.
  Die Clients kennen weder Keys noch Sessions.
- **CredentialStore** (`auth/credentials.js`): Zugangsdaten aus den App-Einstellungen,
  sonst aus Cloudflare-Secrets (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`,
  `GITHUB_TOKEN`, `GROK_AUTH_JSON`). Nach außen nur gekürzt (`…ab12`).
- **ClientRegistry** (`ai/registry.js`): `register(provider, authType, { createAuth, createClient })`.

### Einen Client austauschen oder anpassen

Nur der Eintrag in der Registry ändert sich, sonst nichts:

```js
registry.register('openai', 'apiKey', {
  createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'openai' }),
  createClient: ({ model, auth, fetchImpl }) => new MeinNeuerOpenAIClient({ model, auth, fetchImpl }),
});
```

Ein neuer Client erbt von `AIClient` und implementiert `streamMessage` (und am besten
`sendMessage` und `getModels`). Vorlage: `ai/anthropic.js`.

### Grok: andere Anmeldung statt API-Key

Vorbereitet, aber noch nicht aktiv (`ai/grok.js`):

1. `GrokSessionClient` fertigbauen (Endpunkt und Antwortformat der Session).
2. Session-JSON in den Einstellungen unter Grok eintragen oder als Secret `GROK_AUTH_JSON`.
3. In den Einstellungen bei Grok „Anmeldung: Session“ wählen.

Vorher klären, ob der Anbieter diese Nutzung erlaubt.

## Ablauf im Chat

- Eine KI leitet (Standard: Claude). Ohne `@` antwortet nur sie; ist sie aus, das nächste aktive
  Mitglied. Mit `@Claude`, `@ChatGPT`, `@Grok` oder `@alle` sprichst du gezielt an.
- Ist die angesprochene KI ausgeschaltet, kommt ein Hinweis. Niemand springt ungefragt ein.
- `@alle`: Die anderen antworten gleichzeitig und unabhängig, danach fasst die Leitung zu einer Empfehlung zusammen.
- Nur die Leitung verteilt Arbeit (`@Name` oder Aufgabe). Alle Gerufenen arbeiten gleichzeitig, danach schließt die
  Leitung selbst ab. Rufen andere jemanden, landet das bei der Leitung.
- Neuer Pull Request: Eine zweite KI prüft ihn einmal, dann arbeitet der Autor nach und berichtet (abschaltbar).
- Arbeitsschritte („liest …“, „sucht …“) stehen zugeklappt an der Antwort.
- Code ändern darf nur, wer „Darf Code ändern“ hat (Standard: nur Claude). Den anderen fehlt das Werkzeug.
- Neue Chats sind frei: kein Projekt, kein Repo, keine alten Themen. Ein Projekt verbindest du im Chat oder sagst
  „Mach daraus ein Projekt“ (mit vorhandenem, neuem oder ohne Repo). Mehrere Chats können ein Projekt teilen.
- GitHub kann aus sein, nur verbunden (Repos auflisten und lesen) oder über das Projekt mit einem Repo verknüpft
  (dann auch Pull Requests). `AGENTS.md` aus dem Repo des Projekts bekommen alle KIs mit.
- Jeder Chat hat ein eigenes Aufgaben-Board. Das Gedächtnis gilt überall oder nur im Projekt.
- „Was sieht Claude?“ in den Einstellungen zeigt genau den Text, den eine KI bekommt.
- Höchstens *n* KI-Antworten am Stück (Einstellungen), danach bist du wieder dran. Für Aufträge gelten eigene Grenzen.
- „Stopp“ bricht sofort ab. Antwortet eine KI mit `[PASS]`, erscheint nichts.

## Aufträge: von Anfang bis Ende

- Was mehr als eine Antwort braucht, läuft als Auftrag (🎯 über dem Eingabefeld): umsetzen, von einer zweiten KI
  prüfen lassen, Tests abwarten, zusammenführen, nachsehen. Beim Warten auf Tests sieht der Server selbst nach.
- Ein Auftrag übersteht Neustarts und Störungen. Er hält an, wenn er fertig ist, eine Frage an dich hat, nicht
  vorankommt oder eine Grenze erreicht (Antworten, Dollar). Deine nächste Nachricht setzt ihn fort.
- Zusammengeführt wird nur mit grünen Tests und nach der Prüfung, und nur genau der geprüfte Stand.
- Rechte (Einstellungen → Ablauf): „Volle Rechte“ (Standard) geht bis live. Eine Karte gibt es dann nur noch bei neuen
  Zugängen, Kaufen, Löschen und Kündigen, dem ersten Absenden von Angaben je Website, Live-Stellen ohne Tests,
  Änderungen an `.github/` oder `AGENTS.md` und kostenpflichtigen Extras. Hat eine KI fremde Webseiten gelesen, fragt
  sie vor der ersten Änderung bei einem Dienst einmal nach.
- „Fertig“ gilt erst, wenn auch die Aufgaben erledigt sind, die im Auftrag angelegt wurden.

## Routinen

- „Prüf jeden Morgen um 8, ob die App läuft“: Trio beginnt den Auftrag dann von selbst.
- „Beobachte die Tests“: Trio sieht alle 20 Minuten nach (kostet nichts) und weckt erst bei Rot eine KI.
- Eine Tagesgrenze in Dollar verhindert, dass Routinen unbemerkt Geld ausgeben.

## HTML-Vorschau

- HTML-Dateien zeigen im Chat eine kleine Vorschau. Antippen öffnet sie groß zum Ausprobieren, mit Handy- und
  Desktop-Breite, Code und Teilen. HTML-Codeblöcke haben dafür einen Knopf „Vorschau“.
- Die KIs schicken Seiten mit `file_create`. Dateien derselben Nachricht (`style.css`, `app.js`) werden mitgeladen.
- Die Vorschau ist abgeschottet: kein Zugriff auf Chat oder Anmeldung. Gespeichertes (`localStorage`) gilt nur, solange
  sie offen ist. Die kleine Vorschau führt keine Skripte aus und lädt nichts von fremden Servern.

## App-Labor: iPhone-Apps testen

- Du oder eine KI startet eine IPA im iPhone-Simulator (✦ → „iPhone-Simulator“ oder eine IPA im Chat antippen). Bis zum
  ersten Bild dauert es meist 5 bis 8 Minuten, danach braucht jeder Schritt wenige Sekunden.
- Die KIs tippen, schreiben, wischen, sehen Bild, Beschriftungen, Fehlermeldungen und Absturzberichte und können danach
  den Code verbessern. Tippst du ins Bild, steuerst du, und sie warten.
- Quellen: IPA als Anhang, neueste IPA einer Veröffentlichung oder ein Bau-Ergebnis mit „ipa“ im Namen. Auch unsigniert.
  Nicht aus dem App Store (verschlüsselt).
- Wie: Eine iPhone-App enthält dieselben arm64-Befehle wie eine Simulator-App. `labor/umbauen.py` schreibt die Kennung
  um und signiert neu, `labor/Fahrer` bedient sie als UI-Test und holt sich die Befehle bei Trio.
- Der Mac läuft über GitHub Actions im Repository der App (`.github/workflows/app-labor.yml`). Andere Repos brauchen eine
  kleine Datei, die diese aufruft; die KIs richten sie ein. In öffentlichen Repos kostenlos, in privaten zählt eine
  Mac-Minute zehnfach.
- Sicherheit: Der Mac weist sich mit einem Ausweis von GitHub aus (OIDC), sonst antwortet Trio nicht. Im öffentlichen
  Protokoll stehen keine Bilder, Texte oder Zugänge.
- Grenzen des Simulators: keine Kamera, keine Push-Nachrichten, keine Widgets und Erweiterungen; der Schlüsselbund kann
  fehlen. Geschwindigkeit und Haptik zeigt nur ein echtes iPhone.

## Gemeinsames Browserfenster

- Ein echter Chrome bei Cloudflare (Browser Run, Bindung `BROWSER` in `wrangler.toml`). Öffnen: ✦ neben dem Eingabefeld.
- Die KIs suchen, lesen, klicken und füllen aus; du siehst live zu. Tippst du ins Bild, steuerst du, und sie warten.
- Für Anmeldungen, Codes und Bezahlen bittet die KI mit einer Karte um dich und macht danach weiter.
- Jeder Chat hat seinen eigenen, getrennten Tab. Nach 3 Minuten ohne Bedienung schließt er sich, Anmeldungen darin enden damit.
- Zeit bei Cloudflare: kostenlos 10 Minuten am Tag, mit Workers Paid 10 Stunden im Monat, dann 0,09 $ je Stunde.

## Zugänge zu Diensten

- Fehlt einer KI ein Zugang, erscheint eine Karte: „Annehmen“ öffnet die Bestätigung beim Dienst, danach arbeitet sie
  von selbst weiter. Schlüssel kopiert niemand, und keine KI bekommt sie zu sehen.
- GitHub: Beim ersten Mal legt Trio in deinem Konto eine eigene, private GitHub-App an, dann wählst du die Repositorys.
  Ein eigenes Token geht weiterhin.
- Cloudflare, GitLab, Notion, Linear, Sentry, Supabase oder jeder andere MCP-Server: Anmeldung per OAuth mit PKCE.

## Entwickeln

```sh
bun test                  # Tests (das Browserfenster nur mit Chromium, siehe test/chrome.js)
node build.mjs            # baut src/ui.generated.js und dist/worker.js
bun test/serve.js 8787    # lokale Vorschau mit simulierten KI-Antworten
```

Veröffentlichen: `dist/worker.js` als Modul-Worker hochladen, mit Durable-Object-Binding
`ROOM` → Klasse `Room` und Migration `new_sqlite_classes: ["Room"]` (siehe `wrangler.toml`).
