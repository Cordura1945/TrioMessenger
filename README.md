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
  room.js                   Chatraum: Verlauf, Aufgaben, Einstellungen, Abfolge der Antworten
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
    github.js               Repo lesen, PR-Diffs, Änderungen als Pull Request

  ui/index.html             Die App-Oberfläche (eine Datei)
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

- Ohne `@` antworten alle (oder wen du in den Einstellungen wählst), in der Reihenfolge
  ChatGPT → Grok → Claude. Mit `@Claude`, `@ChatGPT`, `@Grok` oder `@alle` gezielt.
- Schreibt eine KI `@Name` oder weist eine Aufgabe zu, ist das Mitglied als Nächstes dran.
- Höchstens *n* KI-Antworten am Stück (Einstellungen), danach bist du wieder dran.
- „Stopp“ bricht sofort ab. Antwortet eine KI mit `[PASS]`, erscheint nichts.

## Entwickeln

```sh
bun test                  # Tests
node build.mjs            # baut src/ui.generated.js und dist/worker.js
bun test/serve.js 8787    # lokale Vorschau mit simulierten KI-Antworten
```

Veröffentlichen: `dist/worker.js` als Modul-Worker hochladen, mit Durable-Object-Binding
`ROOM` → Klasse `Room` und Migration `new_sqlite_classes: ["Room"]` (siehe `wrangler.toml`).
