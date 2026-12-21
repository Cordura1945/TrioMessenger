import ObjectiveC
import XCTest

/// Bedient die App im Simulator. Holt sich Befehle bei Trio und schickt nach jedem Schritt zurück,
/// was auf dem Bildschirm steht: Elemente mit Beschriftung und Lage, dazu ein Bild.
///
/// Ein Aufruf erledigt beides: Er liefert das letzte Ergebnis ab und wartet auf den nächsten Befehl.
final class Fahrer: XCTestCase {
    private let env = ProcessInfo.processInfo.environment
    private lazy var app = XCUIApplication(bundleIdentifier: env["LABOR_APP"] ?? "")
    private let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    /// Home-Taste gedrückt. XCTest meldet die App danach noch eine Weile als vorne und liefert ihre alte Ansicht.
    private var verlassen = false

    func testFahren() {
        continueAfterFailure = true
        nichtAufRuheWarten()
        app.launch()
        var bericht = ruhigeAnsicht(nr: 0)
        var stoerungen = 0
        while stoerungen < 8 {
            guard let befehl = senden(bericht) else {
                stoerungen += 1
                pause(2)
                continue
            }
            stoerungen = 0
            bericht = [:]
            let aktion = befehl["aktion"] as? String ?? "warte"
            if aktion == "ende" { return }
            if aktion == "warte" { continue }
            let hinweis = ausfuehren(aktion, befehl)
            bericht = ansicht(nr: befehl["nr"] as? Int ?? 0)
            if let hinweis { bericht["hinweis"] = hinweis }
        }
    }

    /// Warten, ohne den Haupt-Thread anzuhalten: Nur so erfährt XCTest, dass die App abgestürzt oder im Hintergrund ist.
    private func pause(_ sekunden: Double) {
        RunLoop.current.run(until: Date(timeIntervalSinceNow: sekunden))
    }

    // MARK: Befehle

    private func ausfuehren(_ aktion: String, _ b: [String: Any]) -> String? {
        let zahl = { (name: String) -> Double? in (b[name] as? NSNumber)?.doubleValue }
        let punkt = { (x: String, y: String) -> XCUICoordinate? in
            guard let px = zahl(x), let py = zahl(y) else { return nil }
            return self.system.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: px, dy: py))
        }
        let danach = zahl("sekunden") ?? 0.8
        switch aktion {
        case "tippen": punkt("x", "y")?.tap()
        case "doppelt": punkt("x", "y")?.doubleTap()
        case "lang": punkt("x", "y")?.press(forDuration: 1.2)
        case "ziehen":
            if let von = punkt("x", "y"), let nach = punkt("x2", "y2") { von.press(forDuration: 0.05, thenDragTo: nach) }
        case "schreiben":
            if let feld = punkt("x", "y") {
                feld.tap()
                pause(0.7)
            }
            guard app.keyboards.firstMatch.waitForExistence(timeout: 2) else { return "Es ist kein Textfeld aktiv, nichts wurde geschrieben." }
            let loeschen = Int(zahl("loeschen") ?? 0)
            if loeschen > 0 { app.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: min(loeschen, 400))) }
            app.typeText(b["text"] as? String ?? "")
        case "start":
            XCUIDevice.shared.press(.home)
            verlassen = true
            let schluss = Date(timeIntervalSinceNow: 4)
            while app.state == .runningForeground, Date() < schluss { pause(0.2) }
        case "zurueck":
            app.activate()
            verlassen = false
        case "neustart":
            app.terminate()
            app.launch()
            verlassen = false
            _ = ruhigeAnsicht(nr: 0)
        case "drehen": XCUIDevice.shared.orientation = XCUIDevice.shared.orientation.isLandscape ? .portrait : .landscapeLeft
        default: break
        }
        pause(min(max(danach, 0.2), 30))
        // Vom Home-Bildschirm aus über das Symbol wieder geöffnet?
        if verlassen, aktion == "tippen", app.wait(for: .runningForeground, timeout: 2) { verlassen = false }
        return nil
    }

    // MARK: Ansicht

    /// Nach dem Start: warten, bis sich nichts mehr ändert, höchstens etwa 15 Sekunden.
    private func ruhigeAnsicht(nr: Int) -> [String: Any] {
        var vorher = -1
        for _ in 0..<7 {
            pause(2)
            let jetzt = ansicht(nr: nr)
            let anzahl = (jetzt["elemente"] as? [[String: Any]])?.count ?? 0
            if anzahl > 1 && anzahl == vorher || jetzt["zustand"] as? String == "beendet" { return jetzt }
            vorher = anzahl
        }
        return ansicht(nr: nr)
    }

    private func ansicht(nr: Int) -> [String: Any] {
        var laeuft = app.state == .runningForeground && !verlassen
        let schirm = XCUIScreen.main.screenshot().image
        var out: [String: Any] = [
            "nr": nr,
            "breite": schirm.size.width,
            "hoehe": schirm.size.height,
            "bild": verkleinert(schirm).base64EncodedString(),
        ]
        var liste: [[String: Any]] = []
        let flaeche = CGRect(origin: .zero, size: schirm.size)
        // Meldungen des Systems („Trio möchte dir Mitteilungen senden“) liegen über der App.
        if system.alerts.firstMatch.exists, let meldung = try? system.alerts.firstMatch.snapshot() {
            sammeln(meldung, in: flaeche, nach: &liste)
            out["systemmeldung"] = true
        } else if laeuft {
            let baum = try? app.snapshot()
            if let baum { sammeln(baum, in: flaeche, nach: &liste) }
            if liste.isEmpty {
                // XCTest merkt oft erst jetzt, dass die App weg ist. Ist sie noch vorne, antwortet sie nicht mehr.
                pause(0.5)
                laeuft = app.state == .runningForeground
                if laeuft, baum == nil { out["haengt"] = true }
            }
        }
        out["zustand"] = laeuft ? (out["haengt"] == nil ? "vorne" : "haengt") : app.state == .notRunning ? "beendet" : "hinten"
        out["elemente"] = liste
        return out
    }

    private static let bedienbar: [XCUIElement.ElementType: String] = [
        .button: "Knopf", .link: "Link", .textField: "Feld", .secureTextField: "Passwortfeld", .searchField: "Suchfeld", .textView: "Textfeld",
        .switch: "Schalter", .toggle: "Schalter", .slider: "Regler", .stepper: "Stepper", .segmentedControl: "Auswahl", .picker: "Auswahl",
        .pickerWheel: "Auswahlrad", .datePicker: "Datum", .checkBox: "Kästchen", .radioButton: "Auswahlpunkt", .menuItem: "Menüpunkt", .cell: "Zeile", .tab: "Reiter",
    ]

    private func sammeln(_ e: XCUIElementSnapshot, in flaeche: CGRect, nach liste: inout [[String: Any]]) {
        if liste.count >= 300 { return }
        if e.elementType == .keyboard {
            liste.append(["art": "Tastatur"])
            return
        }
        if e.elementType == .statusBar || e.label.range(of: "rollbalken|scroll bar", options: [.regularExpression, .caseInsensitive]) != nil { return }
        let art = Self.bedienbar[e.elementType]
        let text = e.label.isEmpty ? (e.title.isEmpty ? e.identifier : e.title) : e.label
        let sichtbar = e.frame.width > 1 && e.frame.height > 1 && e.frame.intersects(flaeche)
        let wert = (e.value as? String) ?? (e.value as? NSNumber)?.stringValue ?? ""
        let nurText = [.staticText, .image, .alert, .navigationBar, .activityIndicator, .progressIndicator].contains(e.elementType)
        if sichtbar, art != nil || (nurText && !text.isEmpty) || (e.children.isEmpty && !text.isEmpty) {
            var zeile: [String: Any] = ["text": String(text.prefix(300)), "x": e.frame.midX.rounded(), "y": e.frame.midY.rounded(), "b": e.frame.width.rounded(), "h": e.frame.height.rounded()]
            if let art { zeile["art"] = art }
            else if e.elementType == .image { zeile["bild"] = true }
            else if e.elementType == .activityIndicator { zeile["laedt"] = true }
            if !wert.isEmpty, wert != text { zeile["wert"] = String(wert.prefix(300)) }
            if let hinweis = e.placeholderValue, !hinweis.isEmpty { zeile["platzhalter"] = hinweis }
            if !e.isEnabled { zeile["gesperrt"] = true }
            if e.isSelected { zeile["gewaehlt"] = true }
            liste.append(zeile)
        }
        // In Knöpfen und Links steht dieselbe Beschriftung noch einmal.
        if [.button, .link, .switch, .toggle].contains(e.elementType) { return }
        for kind in e.children { sammeln(kind, in: flaeche, nach: &liste) }
    }

    /// Doppelte Punktgröße: lesbar und klein genug.
    private func verkleinert(_ bild: UIImage) -> Data {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let groesse = CGSize(width: bild.size.width * 2, height: bild.size.height * 2)
        return UIGraphicsImageRenderer(size: groesse, format: format).jpegData(withCompressionQuality: 0.6) { _ in bild.draw(in: CGRect(origin: .zero, size: groesse)) }
    }

    // MARK: Verbindung

    private func senden(_ bericht: [String: Any]) -> [String: Any]? {
        guard let url = URL(string: (env["LABOR_SERVER"] ?? "") + "/labor/schritt"), let body = try? JSONSerialization.data(withJSONObject: bericht) else { return nil }
        var anfrage = URLRequest(url: url, timeoutInterval: 60)
        anfrage.httpMethod = "POST"
        anfrage.httpBody = body
        anfrage.setValue("Bearer \(env["LABOR_SCHEIN"] ?? "")", forHTTPHeaderField: "authorization")
        anfrage.setValue("application/json", forHTTPHeaderField: "content-type")
        var antwort: [String: Any]?
        var fertig = false
        URLSession.shared.dataTask(with: anfrage) { data, response, _ in
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            DispatchQueue.main.async {
                if code == 200, let data { antwort = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] }
                if code == 401 || code == 410 { antwort = ["aktion": "ende"] }
                fertig = true
            }
        }.resume()
        let schluss = Date(timeIntervalSinceNow: 65)
        while !fertig, Date() < schluss { RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.1)) }
        return antwort
    }

    /// XCTest wartet vor jedem Schritt, bis keine Animation mehr läuft. Apps mit dauernder Bewegung stünden dann minutenlang still.
    private func nichtAufRuheWarten() {
        guard let klasse = NSClassFromString("XCUIApplicationProcess") else { return }
        let eins: @convention(block) (AnyObject, Bool) -> Void = { _, _ in }
        let zwei: @convention(block) (AnyObject, Bool, Bool) -> Void = { _, _, _ in }
        for (name, ersatz) in [("waitForQuiescenceIncludingAnimationsIdle:", eins as Any), ("waitForQuiescenceIncludingAnimationsIdle:isPreEvent:", zwei as Any)] {
            if let methode = class_getInstanceMethod(klasse, NSSelectorFromString(name)) { method_setImplementation(methode, imp_implementationWithBlock(ersatz)) }
        }
    }
}
