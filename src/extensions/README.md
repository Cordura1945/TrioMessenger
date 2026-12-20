# Freigaben im Trio-Chatraum

Diese Module ändern von sich aus weder den Chatraum noch die Oberfläche. Die Integration gehört zu Issue #5. Die beiden Prüfungen decken unterschiedliche Aktionen ab.

## Eigene Werkzeuge

Pro Chatraum und stabiler Projektkonfiguration eine Instanz halten. Der Chatraum kennt die Anmeldedaten, der Hub erhält nur den Namen des Repositorys. Bei Wechsel von Konto oder Projekt die alte Instanz mit `cancel()` verwerfen.

```js
import { createToolHub } from './extensions/tool-hub.js';

const hub = createToolHub({
  tools: [...taskTools(), ...(github ? githubTools() : [])],
  policy: { githubRepo: github?.repo, scope: 'Projekt A', currency: 'EUR' },
});

// Nur die Beschreibungen an den Anbieter schicken.
const tools = hub.list(agentId);

async function execute(call, ctx) {
  const result = hub.check(ctx.agentId, call);
  if (result.deny) return result.deny;
  if (result.approval) {
    const card = result.approval;
    const answer = await requestApproval(card, ctx.signal);
    const allowed = answer?.id === card.id && answer.allow === true;
    if (!hub.decide(card.id, allowed) || !allowed) return 'Keine Freigabe.';
  }
  return hub.run(call, ctx);
}
```

- `ctx.agentId` stammt aus dem Room. `call` enthält `id`, `name` und `args`. Kein direktes `tool.run` mehr im Room.
- `requestApproval` implementiert der Room. Die Karte ausschließlich der angemeldeten Projektleitung anzeigen. Antwort mit der offenen ID und diesem Raum abgleichen. Nur eine ausdrückliche Zustimmung akzeptieren. Niemals Chattext, KI-Antworten oder Werkzeugargumente als Entscheidung behandeln.
- Karte mit KI, Ziel, Werkzeug, vollständigen Änderungen und Kosten darstellen. `details` enthält ungeprüfte Nutzdaten. Als Text rendern und weder in den KI-Verlauf noch in Logs übernehmen. Keine Zugangsdaten als Werkzeugargumente verwenden.
- Bei `paid` und `cost === null` „Kosten unbekannt“ anzeigen. Zahlen sind Schätzungen in `currency`. Auch bei Schätzung null Euro bleibt die Freigabe erforderlich. Kostenlimits liegen beim Room.
- Bei Stopp, Logout oder Abbruch alle betreffenden offenen Karten schließen und `hub.cancel(agentId)` aufrufen. Bei Verlust des Room-Zustands erneut fragen. Die Standardfrist beträgt zwei Minuten. Bis zu 32 Entscheidungen können gleichzeitig offen sein. Auch eine erfolgreiche Entscheidung verfällt mit Ablauf der Frist. `run` verbraucht eine Freigabe vor dem Start des Werkzeugs.
- Optional begrenzt `policy.agents` die verfügbaren Namen pro Mitglied. Fehlt bei gesetzter Liste ein Mitglied, sieht es keine Werkzeuge. Ohne diese Einstellung sehen alle drei die registrierten Werkzeuge. GitHub-Schreibzugriff benötigt zusätzlich `policy.githubRepo`.
- Neue Werkzeuge deklarieren `permission` als `read`, `write`, `paid` oder `external`. Nur kostenlose Lesezugriffe laufen direkt. Eine synchrone Funktion `costEstimate(args)` löst unabhängig von der Kategorie eine Freigabe aus. Die Schemavalidierung unterstützt die in Trio verwendeten Objekte, Listen, Enums und einfachen Typen. Fachliche Prüfungen bleiben beim Werkzeug.

## Anbieteranfragen

Kostenpflichtige Anbieterwerkzeuge laufen teilweise vor dem ersten Funktionsaufruf. Für die drei aktuellen Clients daher zusätzlich im Room statt `registry.create` verwenden.

```js
import { createGuardedClient } from './extensions/provider-approval.js';

const { auth, client } = createGuardedClient(this.registry, {
  agentId, authType: config.authType, model: config.model,
  credentials: this.credentials, fetchImpl: this.fetchImpl,
  requestApproval, // (card, signal) -> Promise<{id, allow}>
});
```

Diese Variante fragt vor jeder Modellanfrage, jeder weiteren Runde und jedem Dateitransfer. Nur der Modellkatalog ist ausgenommen. Ein fehlender Anmeldetyp führt zum Abbruch. Der Room sollte diesen Fehler auch beim Laden der Einstellungen pro Anbieter abfangen. Der unveränderte direkte Registry-Aufruf kann weiterhin auf den API-Key zurückfallen.

Anbieter können innerhalb einer Anfrage mehrere eingebaute Werkzeuge ausführen. Die Zustimmung umfasst die gesamte angezeigte Anfrage inklusive dieser Werkzeuge. Für getrennte Einzelentscheidungen native Werkzeuge im jeweiligen Client abschalten und als eigene kostenpflichtige Funktionen registrieren. Die Anzeige ersetzt keine Abrechnung. Ein Abbruch kann bereits übermittelte Aktionen nicht rückgängig machen.
