"""Prüft auf dem Mac, ob alles zusammenspielt: spielt Trio nach und bedient die veröffentlichte Trio.ipa.

Aufruf: python3 selbsttest.py <Adresse der IPA>
"""
import base64
import http.server
import json
import os
import pathlib
import subprocess
import sys
import threading
import time

ZIEL = pathlib.Path(os.environ.get("RUNNER_TEMP", "/tmp")) / "selbsttest"
ZIEL.mkdir(exist_ok=True)
berichte, stand, protokoll, schluss, zeiten = [], [], [], [], []
begonnen = time.time()
suche = 0


def element(bericht, art, text=""):
    return next((e for e in bericht["elemente"] if e.get("art") == art and text in e.get("text", "") + e.get("platzhalter", "")), None)


def naechster(nr, bericht):
    """Der Ablauf: ins Passwortfeld schreiben, löschen und neu schreiben, wischen, neu starten, beenden.

    Die App zeigt das echte Trio. Deshalb wird hier nie auf „Anmelden“ getippt.
    """
    global suche
    nr -= suche
    if nr == 1:
        feld = element(bericht, "Passwortfeld")
        if feld or suche > 8:
            return {"aktion": "schreiben", "text": "nur ein Test", "x": feld["x"], "y": feld["y"]}
        suche += 1  # Die Seite lädt noch.
        return {"aktion": "ansehen", "sekunden": 3}
    if nr == 2:
        return {"aktion": "schreiben", "text": "kurz", "loeschen": 12}
    return [{"aktion": "ziehen", "x": 200, "y": 600, "x2": 200, "y2": 200}, {"aktion": "neustart"}, {"aktion": "ende"}][nr - 3]


class Trio(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        daten = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
        antwort = {}
        if self.path == "/labor/anmelden":
            antwort = {"schein": "nur-ein-test", "ipa": sys.argv[1], "geraet": "iPhone", "sekunden": 600}
        elif self.headers.get("authorization") != "Bearer nur-ein-test":
            self.send_response(401)
            self.end_headers()
            return
        elif self.path == "/labor/stand":
            stand.append(daten)
            print(f"[{time.time() - begonnen:4.0f} s] {daten['text']}", flush=True)
        elif self.path == "/labor/protokoll":
            protokoll.append(daten)
        elif self.path == "/labor/ende":
            schluss.append(daten)
        elif self.path == "/labor/schritt":
            zeiten.append(time.time())
            nr = len(berichte)
            (ZIEL / f"{nr}.jpg").write_bytes(base64.b64decode(daten.pop("bild")))
            berichte.append(daten)
            print(f"[{time.time() - begonnen:4.0f} s] Schritt {nr}: {daten['zustand']}, {len(daten['elemente'])} Elemente", flush=True)
            antwort = {"nr": nr + 1, **naechster(nr + 1, daten)}
        inhalt = json.dumps(antwort).encode()
        self.send_response(200)
        self.send_header("content-length", str(len(inhalt)))
        self.end_headers()
        self.wfile.write(inhalt)

    def log_message(self, *_):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Trio)
threading.Thread(target=server.serve_forever, daemon=True).start()
umgebung = {**os.environ, "LABOR_SERVER": f"http://127.0.0.1:{server.server_port}", "LABOR_AUFTRAG": "selbsttest", "LABOR_LAUT": "1"}
code = subprocess.run([sys.executable, str(pathlib.Path(__file__).with_name("labor.py"))], env=umgebung).returncode
(ZIEL / "berichte.json").write_text(json.dumps({"stand": stand, "berichte": berichte, "protokoll": protokoll, "schluss": schluss, "zeiten": [round(b - a, 1) for a, b in zip(zeiten, zeiten[1:])]}, ensure_ascii=False, indent=1))
print((ZIEL / "berichte.json").read_text()[:20000])
assert code == 0 and len(berichte) == 5 + suche, f"{len(berichte)} Schritte"
assert all(b["zustand"] == "vorne" for b in berichte), "App nicht im Vordergrund"
geschrieben = [element(b, "Passwortfeld").get("wert", "") for b in berichte[suche + 1:suche + 3]]
assert [len(w) for w in geschrieben] == [12, 4], f"Schreiben: {geschrieben}"
print("Selbsttest bestanden")
