"""Ablauf auf dem Mac: bei Trio anmelden, IPA holen, umbauen, im Simulator starten, den Fahrer laufen lassen.

Die Protokolle dieses Repos sind öffentlich. Deshalb gibt das Skript nur seine eigenen Schritte aus und nie,
was in der App passiert. Bilder, Texte und Fehler gehen direkt an Trio.
"""
import glob
import json
import os
import pathlib
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

from umbauen import Unmoeglich, lauf, umbauen

ARBEIT = pathlib.Path(os.environ.get("RUNNER_TEMP", "/tmp")) / "labor"
SERVER = os.environ.get("LABOR_SERVER", "").rstrip("/")


class Beendet(Exception):
    """In Trio wurde der Lauf inzwischen beendet."""


def anfrage(weg, daten=None, schein=None, zeit=60):
    kopf = {"content-type": "application/json", "user-agent": "trio-labor"}
    if schein:
        kopf["authorization"] = f"Bearer {schein}"
    try:
        with urllib.request.urlopen(urllib.request.Request(SERVER + weg, json.dumps(daten or {}).encode(), kopf), timeout=zeit) as antwort:
            return json.loads(antwort.read() or b"{}")
    except urllib.error.HTTPError as fehler:
        if fehler.code == 410:
            raise Beendet from fehler
        raise


def ausweis():
    """Beweist Trio, dass hier wirklich ein Lauf dieses Repos anklopft (OIDC). So steht kein Geheimnis im öffentlichen Protokoll."""
    url = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL")
    if not url:
        return ""
    kopf = {"authorization": f"Bearer {os.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN']}"}
    ziel = f"{url}&audience={urllib.request.quote(SERVER, safe='')}"
    with urllib.request.urlopen(urllib.request.Request(ziel, headers=kopf), timeout=30) as antwort:
        return json.loads(antwort.read())["value"]


def simulator(geraet):
    """Neuester iPhone- oder iPad-Simulator."""
    alle = json.loads(lauf("xcrun", "simctl", "list", "devices", "available", "-j"))["devices"]
    stand = lambda name: tuple(int(n) for n in re.findall(r"\d+", name.rsplit("iOS", 1)[-1]))
    for runtime in sorted((r for r in alle if "iOS" in r), key=stand, reverse=True):
        passend = [d for d in alle[runtime] if d["name"].startswith(geraet)]
        schlicht = [d for d in passend if re.fullmatch(r"iPhone \d+|iPad.*", d["name"])]
        if passend:
            return (schlicht or passend)[0], runtime.rsplit(".", 1)[-1]
    raise RuntimeError(f"Kein Simulator für {geraet}")


def absturz(pfad):
    """Das Wichtigste aus einem Absturzbericht (.ips)."""
    text = pathlib.Path(pfad).read_text(errors="replace")
    try:
        d = json.loads(text.split("\n", 1)[1])
    except (IndexError, ValueError):
        return text[:3000]
    bilder = d.get("usedImages", [])
    faden = next((t for t in d.get("threads", []) if t.get("triggered")), {})
    zeilen = [f"Fehler: {d.get('exception', {}).get('type')} {d.get('exception', {}).get('signal', '')} {d.get('exception', {}).get('subtype', '')}", f"Grund: {json.dumps(d.get('termination', {}), ensure_ascii=False)[:400]}"]
    if d.get("asi"):
        zeilen.append(f"Meldung: {json.dumps(d['asi'], ensure_ascii=False)[:1500]}")
    for f in faden.get("frames", [])[:25]:
        bild = bilder[f["imageIndex"]].get("name", "?") if f.get("imageIndex", 1 << 30) < len(bilder) else "?"
        zeilen.append(f"  {bild}  {f.get('symbol', hex(f.get('imageOffset', 0)))}{' ' + f['sourceFile'] + ':' + str(f.get('sourceLine', '')) if f.get('sourceFile') else ''}")
    return "\n".join(zeilen)


def protokollieren(udid, programm, schein, ende):
    """Schickt neue Protokollzeilen der App und Absturzberichte alle paar Sekunden an Trio."""
    regel = f'process == "{programm}" AND (sender == "{programm}" OR messageType == error OR messageType == fault)'
    strom = subprocess.Popen(["xcrun", "simctl", "spawn", udid, "log", "stream", "--style", "compact", "--predicate", regel], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors="replace")
    neu = []
    threading.Thread(target=lambda: [neu.append(z.rstrip()[:500]) for z in strom.stdout], daemon=True).start()
    gemeldet = set(glob.glob(os.path.expanduser("~/Library/Logs/DiagnosticReports/*.ips")))
    while not ende.wait(3):
        zeilen, neu[:] = neu[-200:], []
        berichte = [p for p in glob.glob(os.path.expanduser(f"~/Library/Logs/DiagnosticReports/{glob.escape(programm)}*.ips")) if p not in gemeldet]
        gemeldet.update(berichte)
        if zeilen or berichte:
            try:
                anfrage("/labor/protokoll", {"zeilen": [z for z in zeilen if not z.startswith("Filtering the log")], "absturz": "\n\n".join(map(absturz, berichte))[:12000]}, schein)
            except (urllib.error.URLError, TimeoutError, Beendet):
                pass
    strom.kill()


def main():
    auftrag = os.environ["LABOR_AUFTRAG"]
    zugang = anfrage("/labor/anmelden", {"auftrag": auftrag, "ausweis": ausweis(), "lauf": os.environ.get("GITHUB_RUN_ID", "")})
    schein = zugang["schein"]
    print(f"::add-mask::{schein}")
    sag = lambda text, **mehr: anfrage("/labor/stand", {"text": text, **mehr}, schein)
    ende = threading.Event()
    try:
        ARBEIT.mkdir(parents=True, exist_ok=True)
        ipa = ARBEIT / "app.ipa"
        print("IPA laden", flush=True)
        sag("lädt die IPA")
        urllib.request.urlretrieve(zugang["ipa"], ipa)
        print("IPA umbauen", flush=True)
        sag("bereitet die App für den Simulator vor")
        app, bundle, programm, angaben = umbauen(ipa, ARBEIT / "app")
        geraet, system = simulator(zugang.get("geraet") or "iPhone")
        udid = geraet["udid"]
        print("Simulator starten", flush=True)
        sag(f"startet den Simulator ({geraet['name']})", app={**angaben, "geraet": geraet["name"], "system": system.replace("-", " ", 1).replace("-", ".")})
        subprocess.run(["xcrun", "simctl", "boot", udid], capture_output=True)
        lauf("xcrun", "simctl", "bootstatus", udid, "-b")
        try:
            lauf("xcrun", "simctl", "install", udid, str(app))
        except RuntimeError as fehler:
            raise Unmoeglich(f"Der Simulator nimmt die App nicht an: {fehler}") from fehler
        threading.Thread(target=protokollieren, args=(udid, programm, schein, ende), daemon=True).start()
        print("App starten", flush=True)
        sag("startet die App")
        bau = os.environ["LABOR_FAHRER"]
        lauf_datei = glob.glob(f"{bau}/Build/Products/*.xctestrun")[0]
        umgebung = {**os.environ, "TEST_RUNNER_LABOR_SERVER": SERVER, "TEST_RUNNER_LABOR_SCHEIN": schein, "TEST_RUNNER_LABOR_APP": bundle}
        with open(ARBEIT / "fahrer.log", "w") as log:
            subprocess.run(["xcodebuild", "test-without-building", "-xctestrun", lauf_datei, "-destination", f"id={udid}", "-parallel-testing-enabled", "NO"], stdout=log, stderr=subprocess.STDOUT, env=umgebung, timeout=int(zugang.get("sekunden", 1800)) + 300)
        time.sleep(4)  # letzter Absturzbericht
        print("Fertig", flush=True)
    except Unmoeglich as fehler:
        anfrage("/labor/ende", {"fehler": str(fehler)}, schein)
        print("Mit dieser IPA geht es nicht.")
        return
    except Beendet:
        raise
    except Exception as fehler:
        anfrage("/labor/ende", {"fehler": f"Der Mac hatte ein Problem ({type(fehler).__name__}: {str(fehler)[:300]})."}, schein)
        raise
    finally:
        ende.set()
    if os.environ.get("LABOR_LAUT"):  # nur im Selbsttest
        print((ARBEIT / "fahrer.log").read_text(errors="replace")[-9000:])
    # Hat der Fahrer nie angefangen, steht der Grund in seinem Protokoll.
    grund = [z for z in (ARBEIT / "fahrer.log").read_text(errors="replace").splitlines() if re.search(r"error:|failed|Failure|cannot", z)][-15:]
    anfrage("/labor/ende", {"fahrer": "\n".join(grund)[:3000]}, schein)


if __name__ == "__main__":
    try:
        main()
    except Beendet:
        print("In Trio beendet.")
    except urllib.error.HTTPError as fehler:
        sys.exit(f"Trio hat abgelehnt ({fehler.code}).")
