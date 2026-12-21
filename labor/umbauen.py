"""Macht aus einer IPA für das iPhone eine App für den Simulator auf einem Mac mit Apple-Chip.

Beide rechnen mit denselben arm64-Befehlen. Nur eine Kennung in den Programmdateien sagt „iPhone“ statt
„Simulator“. Sie wird umgeschrieben, danach wird die App neu (ad hoc) signiert.
Geht nicht mit Apps aus dem App Store: Die sind verschlüsselt.
"""
import pathlib
import plistlib
import re
import shutil
import subprocess
import zipfile

MACHO = {b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"}


class Unmoeglich(Exception):
    """Mit dieser Datei geht es nicht. Der Text geht an die KI."""


def lauf(*befehl):
    ergebnis = subprocess.run(befehl, capture_output=True, text=True)
    if ergebnis.returncode:
        raise RuntimeError(f"{pathlib.Path(befehl[0]).name} {befehl[1]}: {(ergebnis.stderr or ergebnis.stdout).strip()[:400]}")
    return ergebnis.stdout


def auspacken(datei, ziel):
    """IPA auspacken; auch eine ZIP, in der eine IPA oder eine fertige .app liegt (Artefakt von GitHub)."""
    shutil.rmtree(ziel, ignore_errors=True)
    if not zipfile.is_zipfile(datei):
        raise Unmoeglich("Das ist keine IPA.")
    lauf("ditto", "-x", "-k", str(datei), str(ziel))
    apps = [p for p in ziel.rglob("*.app") if p.is_dir() and not any(q.suffix == ".app" for q in p.relative_to(ziel).parents)]
    if apps:
        return apps[0]
    innen = sorted([*ziel.rglob("*.ipa"), *ziel.rglob("*.zip")])
    if not innen:
        raise Unmoeglich("In der Datei steckt keine App.")
    return auspacken(innen[0], ziel.with_name(ziel.name + "-innen"))


def programme(app):
    for datei in app.rglob("*"):
        if datei.is_file() and not datei.is_symlink():
            with datei.open("rb") as f:
                if f.read(4) in MACHO:
                    yield datei


def umbauen(datei, ziel):
    """→ (Pfad der App, Bundle-ID, Name der Programmdatei, Angaben zur App)"""
    app = auspacken(pathlib.Path(datei), pathlib.Path(ziel))
    plist = app / "Info.plist"
    info = plistlib.loads(plist.read_bytes())
    angaben = {
        "name": info.get("CFBundleDisplayName") or info.get("CFBundleName") or app.stem,
        "id": info["CFBundleIdentifier"],
        "version": f"{info.get('CFBundleShortVersionString', '?')} ({info.get('CFBundleVersion', '?')})",
        "ab": info.get("MinimumOSVersion", "?"),
        "hinweise": [],
    }
    if "iPhoneSimulator" in info.get("CFBundleSupportedPlatforms", []):
        return app, info["CFBundleIdentifier"], info["CFBundleExecutable"], angaben

    for weg in ("PlugIns", "Extensions", "Watch", "AppClips"):
        if (app / weg).exists():
            shutil.rmtree(app / weg)
            angaben["hinweise"].append(f"Ohne {weg} (Widgets, Erweiterungen laufen hier nicht).")
    for weg in ("_CodeSignature", "SC_Info"):
        shutil.rmtree(app / weg, ignore_errors=True)
    (app / "embedded.mobileprovision").unlink(missing_ok=True)

    for programm in programme(app):
        if "arm64" not in lauf("lipo", "-archs", str(programm)).split():
            raise Unmoeglich(f"{programm.name} enthält kein arm64.")
        neu = programm.with_name(programm.name + ".neu")
        if programm.read_bytes()[:4] != b"\xcf\xfa\xed\xfe":
            lauf("lipo", str(programm), "-thin", "arm64", "-output", str(neu))
            shutil.move(neu, programm)
        kopf = lauf("otool", "-l", str(programm))
        if re.search(r"cryptid 1\b", kopf):
            raise Unmoeglich("Die App ist verschlüsselt, sie stammt aus dem App Store. Es geht nur mit selbst gebauten IPAs.")
        stand = re.search(r"LC_BUILD_VERSION.*?minos (\S+)\s+sdk (\S+)", kopf, re.S)
        alt = re.search(r"LC_VERSION_MIN_IPHONEOS.*?version (\S+)\s+sdk (\S+)", kopf, re.S)
        ab, sdk = (stand or alt).groups() if stand or alt else ("17.0", "17.0")
        lauf("vtool", "-arch", "arm64", "-set-build-version", "iossim", ab, sdk if sdk != "n/a" else ab, "-replace", "-output", str(neu), str(programm))
        neu.chmod(0o755)
        shutil.move(neu, programm)

    info["CFBundleSupportedPlatforms"] = ["iPhoneSimulator"]
    info["DTPlatformName"] = "iphonesimulator"
    info.pop("UIRequiredDeviceCapabilities", None)
    plist.write_bytes(plistlib.dumps(info))
    teile = sorted([*app.rglob("*.framework"), *app.rglob("*.dylib")], key=lambda p: -len(p.parts))
    for teil in [*teile, app]:
        lauf("codesign", "-f", "-s", "-", "--timestamp=none", str(teil))
    return app, info["CFBundleIdentifier"], info["CFBundleExecutable"], angaben
