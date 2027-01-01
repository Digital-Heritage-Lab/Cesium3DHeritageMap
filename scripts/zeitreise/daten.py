"""Erzeugt die Daten fuer das Panel "Zeitreise" (Apps/Zeitreise/).

Aufruf: python scripts/zeitreise/daten.py <Ordner heumarkt-1850> [--neu]
Braucht Pillow und numpy. Abrufe (WMS-Capabilities, Overpass) werden im Ordner .cache abgelegt, --neu laedt sie neu.
Das 1850er-Modell selbst schreibt modell-1850.mjs; es legt auch haeuser_roh.json in .cache ab und muss zuerst laufen.

Lokale Koordinaten wie im Heumarkt-Projekt: x Osten, z Sueden (Gitter EPSG:25832), y Hoehe ueber Gelaende.
"""
import io
import json
import math
import shutil
import struct
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date
from pathlib import Path

import numpy as np
from PIL import Image

HIER = Path(__file__).resolve().parent
ZIEL = HIER.parents[1] / "Apps" / "Zeitreise"
CACHE = HIER / ".cache"
CACHE.mkdir(exist_ok=True)
QUELLE = Path(sys.argv[1]) / "public"
WMS = "https://geoportal.stadt-koeln.de/wss/service/historische_stadtkarten/guest"
E0, N0 = json.loads((QUELLE / "data/georef.json").read_text("utf8"))["heumarkt"]["origin"]


# ---------- EPSG:25832 <-> Laenge/Breite (Krueger-Reihe, GRS80) ----------
_f = 1 / 298.257222101
_n = _f / (2 - _f)
_A = 6378137.0 / (1 + _n) * (1 + _n**2 / 4 + _n**4 / 64)
_al = (_n / 2 - 2 * _n**2 / 3 + 5 * _n**3 / 16, 13 * _n**2 / 48 - 3 * _n**3 / 5, 61 * _n**3 / 240)
_be = (_n / 2 - 2 * _n**2 / 3 + 37 * _n**3 / 96, _n**2 / 48 + _n**3 / 15, 17 * _n**3 / 480)
_de = (2 * _n - 2 * _n**2 / 3 - 2 * _n**3, 7 * _n**2 / 3 - 8 * _n**3 / 5, 56 * _n**3 / 15)
_k0A = 0.9996 * _A


def nach_utm(lon, lat):
    p, l = np.radians(lat), np.radians(np.asarray(lon) - 9)
    s = 2 * math.sqrt(_n) / (1 + _n)
    t = np.sinh(np.arctanh(np.sin(p)) - s * np.arctanh(s * np.sin(p)))
    xi, eta = np.arctan2(t, np.cos(l)), np.arctanh(np.sin(l) / np.sqrt(1 + t * t))
    e = eta + sum(a * np.cos(2 * j * xi) * np.sinh(2 * j * eta) for j, a in enumerate(_al, 1))
    n = xi + sum(a * np.sin(2 * j * xi) * np.cosh(2 * j * eta) for j, a in enumerate(_al, 1))
    return 500000 + _k0A * e, _k0A * n


def nach_lonlat(E, N):
    xi, eta = np.asarray(N) / _k0A, (np.asarray(E) - 500000) / _k0A
    x = xi - sum(b * np.sin(2 * j * xi) * np.cosh(2 * j * eta) for j, b in enumerate(_be, 1))
    e = eta - sum(b * np.cos(2 * j * xi) * np.sinh(2 * j * eta) for j, b in enumerate(_be, 1))
    c = np.arcsin(np.sin(x) / np.cosh(e))
    return 9 + np.degrees(np.arctan2(np.sinh(e), np.cos(x))), np.degrees(c + sum(d * np.sin(2 * j * c) for j, d in enumerate(_de, 1)))


def lokal(lon, lat):
    e, n = nach_utm(lon, lat)
    return np.array([e - E0, N0 - n])


def lonlat(x, z):
    return nach_lonlat(E0 + np.asarray(x), N0 - np.asarray(z))


assert np.allclose(nach_lonlat(*nach_utm(6.96, 50.94)), (6.96, 50.94), atol=1e-9)


def holen(datei, url, daten=None):
    f = CACHE / datei
    if not f.exists() or "--neu" in sys.argv:
        req = urllib.request.Request(url, data=daten, headers={"User-Agent": "map-client"})
        with urllib.request.urlopen(req, timeout=180) as r:
            f.write_bytes(r.read())
    return f.read_bytes()


def schreiben(name, obj):
    (ZIEL / name).write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), "utf8")
    print(name, round((ZIEL / name).stat().st_size / 1024), "KB")


# ---------- Historische Karten der Stadt Koeln ----------
def karten():
    ns = {"w": "http://www.opengis.net/wms"}
    root = ET.fromstring(holen("capabilities.xml", WMS + "?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetCapabilities"))
    out, titel = [], {}
    for gruppe in root.findall("w:Capability/w:Layer/w:Layer", ns):
        for l in gruppe.findall("w:Layer", ns):
            t, b = l.findtext("w:Title", "", ns).strip(), l.find("w:EX_GeographicBoundingBox", ns)
            titel[t] = titel.get(t, 0) + 1
            box = [float(b.findtext("w:" + k, "", ns)) for k in ("westBoundLongitude", "southBoundLatitude", "eastBoundLongitude", "northBoundLatitude")]
            out.append(dict(id=l.findtext("w:Name", "", ns), jahr=int(t[:4]), name=t + (f" (Blatt {titel[t]})" if titel[t] > 1 else ""),
                            gruppe=gruppe.findtext("w:Title", "", ns), box=[round(v, 6) for v in box]))
    print(len(out), "historische Karten")
    return sorted(out, key=lambda k: k["jahr"])


# ---------- Kreuters Blaetter genordet entzerren ----------
def blatt(bild, name, nx, ny, gitter, pixel):
    """gitter: (ny+1, nx+1, 2) lokale Koordinaten der Blattpunkte, zeilenweise von oben links"""
    src = np.asarray(Image.open(QUELLE / "data" / bild).convert("RGB"))
    lon, lat = lonlat(gitter[..., 0], gitter[..., 1])
    w, e, s, n = lon.min(), lon.max(), lat.min(), lat.max()
    breite = (e - w) * 111320 * math.cos(math.radians(50.94))
    W, H = round(breite / pixel), round((n - s) * 111230 / pixel)
    X, Y = (lon - w) / (e - w) * W, (n - lat) / (n - s) * H
    ziel = np.zeros((H, W, 4), np.uint8)
    for j in range(ny):
        for i in range(nx):
            for tri in (((j, i), (j, i + 1), (j + 1, i)), ((j + 1, i + 1), (j + 1, i), (j, i + 1))):
                P = np.array([[X[q], Y[q]] for q in tri])
                S = np.array([[q[1] / nx * (src.shape[1] - 1), q[0] / ny * (src.shape[0] - 1)] for q in tri])
                x0, y0 = np.maximum(np.floor(P.min(0)), 0).astype(int)
                x1, y1 = np.minimum(np.ceil(P.max(0)), (W - 1, H - 1)).astype(int)
                gx, gy = np.meshgrid(np.arange(x0, x1 + 1), np.arange(y0, y1 + 1))
                M = np.linalg.inv(np.array([P[1] - P[0], P[2] - P[0]]).T)
                d = np.stack([gx + 0.5 - P[0][0], gy + 0.5 - P[0][1]], -1) @ M.T
                ok = (d[..., 0] >= -1e-6) & (d[..., 1] >= -1e-6) & (d.sum(-1) <= 1 + 1e-6)
                q = S[0] + d[ok][:, :1] * (S[1] - S[0]) + d[ok][:, 1:] * (S[2] - S[0])
                xi, yi = np.clip(q.round().astype(int), 0, (src.shape[1] - 1, src.shape[0] - 1)).T
                ziel[gy[ok], gx[ok], :3] = src[yi, xi]
                ziel[gy[ok], gx[ok], 3] = 255
    Image.fromarray(ziel).save(ZIEL / name, quality=80, method=6)
    print(name, ziel.shape, round((ZIEL / name).stat().st_size / 1024), "KB")
    return [round(float(v), 8) for v in (w, s, e, n)]


def kreuter():
    k, a = (json.loads((QUELLE / "data" / f).read_text("utf8")) for f in ("karte.json", "umgebungskarte.json"))
    c = np.array(k["ecken"])
    u, v = np.meshgrid(np.linspace(0, 1, 9), np.linspace(0, 1, 5))
    g30 = c[0] * ((1 - u) * (1 - v))[..., None] + c[1] * (u * (1 - v))[..., None] + c[2] * (u * v)[..., None] + c[3] * ((1 - u) * v)[..., None]
    g102 = np.array(a["gitter"]).reshape(a["ny"] + 1, a["nx"] + 1, 2)
    q = "© Historisches Archiv der Stadt Köln, "
    return [dict(id="kreuter-30", jahr=1850, name="um 1850 Kreuter, Heumarkt (Blatt 30)", bild="kreuter-30.webp", box=blatt(k["bild"], "kreuter-30.webp", 8, 4, g30, 0.15), quelle=q + "P 337-30"),
            dict(id="kreuter-102", jahr=1850, name="um 1850 Kreuter, Rathaus und Umgebung (Blatt 102)", bild="kreuter-102.webp", box=blatt(a["bild"], "kreuter-102.webp", a["nx"], a["ny"], g102, 0.25), quelle=q + "P 337-102")]


# ---------- Haeuser 1850 ----------
def haeuser():
    d = json.loads((CACHE / "haeuser_roh.json").read_text("utf8"))
    out = []
    (ZIEL / "fassaden").mkdir(exist_ok=True)
    for h in d["houses"]:
        bild = QUELLE / "data/fassaden" / f"{h['id']}.webp"
        hat = h.get("bild") is not False and bild.exists()
        if hat:
            shutil.copyfile(bild, ZIEL / "fassaden" / bild.name)
        out.append(dict(id=h["id"], strasse=h["street"], nr=h["nr"], name=h["name"], pfarrei=h["pfarrei"], notiz=h["notiz"], bewohner=h["bewohner"], jahr=h["giebeldatum"],
                        p=[round(h["p"][0], 2), round(h["p"][2], 2)], d=h["d"], w=round(h["w"], 2), t=h["depth"], h=h["h"], beleg=h["beleg"], bild=hat, geschichte=d["stories"].get(h["id"], [])))
    return out


# ---------- Roemische Stadtmauer ----------
# Wege der OSM-Relation 13262151 in Mauerrichtung (Nordostecke, gegen den Uhrzeigersinn). Nummern nach Doppelfeld.
MAUER = [1208587193, 1225664460, 1209766502, 1208603182, 1208134793, "nordtor", 1225523324, 459379022, 135786922, 663225885, 111265516, 122628380, 1208844024,
         159227044, 386702531, 1221749877, 1226703227, 1208620664, "westtor", 1208620663, 1207807046, 1207807045, 1207804393, 1207803141, 1225417662, 1226429007, 986977671,
         986977672, 821622061, 907499634, 870881985, 870881988, 187212437, 187212428, 187212441, 187213005, 187214254, 332017306, 1225847952, 1225988625, 1220332213,
         1220332212, 1226201710, 1225948605, 1209208119, 1209128048, 1209118297, "ecke"]
TUERME = {1209766502: "Turm 59", 1225523324: "Turm 3", 135786922: "Lysolphturm (Turm 5)", 122628380: "Römerturm", 159227044: "Helenenturm (Turm 15)", 986977672: "Broelmanturm",
          907499634: "Turm an der Griechenpforte (Turm 33)", 187212428: "Turm am Blaubach (Turm 37)", 1220332213: "Ubiermonument (Turm 47)"}
# Moderne Stuetzmauern auf der roemischen Linie: Verlauf ja, roemisches Mauerwerk nicht gesichert
NUR_VERLAUF = {663225885, 870881988, 187212437, 187212441, 187213005, 187214254}
BREITE, HOEHE, GANG, RADIUS, TURM = 2.5, 8.0, 6.3, 4.6, 10.0
WD = "https://de.wikipedia.org/wiki/"
ORTE = [  # Name, lon, lat oder OSM-id, Text, Link
    ("Römisches Nordtor", 6.95631, 50.94148, "Tor 1 der Stadtmauer am nördlichen Ende der heutigen Hohen Straße. Ein Seitenbogen steht, um einige Meter versetzt, auf der Domplatte; der Hauptbogen mit der Inschrift CCAA gehört dem Römisch-Germanischen Museum.", WD + "Stadtmauer_K%C3%B6ln"),
    ("Römisches Westtor", None, "westtor", "Tor der Straße nach Westen (heute Via Belgica genannt). Es lag bei St. Aposteln und ist vollständig verschwunden. Die Stelle ist aus der Lücke zwischen zwei Mauerresten erschlossen.", WD + "R%C3%B6misches_Westtor_(K%C3%B6ln)"),
    ("Hafentor", None, 1209118297, "Ausgegrabener Abschnitt der Rheinmauer mit Hafentor, heute wieder unter dem Boden.", WD + "Stadtmauer_K%C3%B6ln"),
    ("Römerturm", None, 122628380, "Nordwestlicher Eckturm, der am besten erhaltene Teil der Stadtbefestigung. Durchmesser etwa 9,20 m, mit Mosaikmustern aus hellem und dunklem Stein. Die Zinnen sind neuzeitlich.", WD + "R%C3%B6merturm_(K%C3%B6ln)"),
    ("Ubiermonument", None, 1220332213, "Turm an der Südostecke, in den die spätere Stadtmauer einband. Er steht heute in einem Keller.", WD + "Ubiermonument"),
    ("Praetorium", 6.9589508, 50.9390184, "Palast des Statthalters der Provinz Niedergermanien. Die Reste liegen unter dem Rathaus und werden Teil des Museums MiQua.", WD + "Praetorium_(K%C3%B6ln)"),
    ("Forum", 6.95347, 50.93673, "Platz im Zentrum der Stadt, im Bereich der heutigen Schildergasse. Reste sind in Kellern erhalten.", WD + "Colonia_Claudia_Ara_Agrippinensium"),
    ("Kapitolstempel", 6.95861111, 50.93463889, "Auf den Fundamenten des römischen Tempels steht St. Maria im Kapitol. Der Name der Kirche erinnert daran.", WD + "St._Maria_im_Kapitol"),
    ("Römischer Abwasserkanal", 6.95821, 50.93911, "Gemauerter, begehbarer Kanal, der Abwasser zum Rhein führte.", WD + "Colonia_Claudia_Ara_Agrippinensium"),
    ("Kastell Divitia, Osttor", 6.97043, 50.93781, "Osttor des Kastells auf der Deutzer Rheinseite. Es sicherte seit dem frühen 4. Jahrhundert die Rheinbrücke und gehört damit in eine spätere Zeit als die Stadtmauer.", WD + "Kastell_Deutz"),
]


def achse(P):
    """Enden der Laengsachse eines Umrisses"""
    c = P.mean(0)
    r = np.linalg.svd(P - c)[2][0]
    s = (P - c) @ r
    return np.array([c + r * s.min(), c + r * s.max()])


class Netz:
    def __init__(self):
        self.p, self.n, self.uv = [], [], []

    def viereck(self, a, b, c, d):
        a, b, c, d = (np.array(q, float) for q in (a, b, c, d))
        n = np.cross(b - a, c - a)
        l = np.linalg.norm(n)
        if l < 1e-6:
            return
        n /= l
        t = np.array([1.0, 0, 0]) if abs(n[1]) > 0.9 else np.array([n[2], 0, -n[0]]) / math.hypot(n[0], n[2])
        s = np.cross(n, t)
        for q in (a, b, c, a, c, d):
            self.p.append(q), self.n.append(n), self.uv.append((q @ t / 3.0, -(q @ s) / 3.0))

    def zug(self, A, B, na, nb, y0, y1, o0, o1, enden=False):
        """Mauerkoerper zwischen A und B; na, nb Normalen nach aussen, o0..o1 Abstand von der Achse"""
        q = lambda P, n, o, y: (P[0] + n[0] * o, y, P[1] + n[1] * o)
        self.viereck(q(A, na, o1, y0), q(A, na, o1, y1), q(B, nb, o1, y1), q(B, nb, o1, y0))
        self.viereck(q(B, nb, o0, y0), q(B, nb, o0, y1), q(A, na, o0, y1), q(A, na, o0, y0))
        self.viereck(q(A, na, o0, y1), q(B, nb, o0, y1), q(B, nb, o1, y1), q(A, na, o1, y1))
        if enden:
            self.viereck(q(A, na, o0, y0), q(A, na, o0, y1), q(A, na, o1, y1), q(A, na, o1, y0))
            self.viereck(q(B, nb, o1, y0), q(B, nb, o1, y1), q(B, nb, o0, y1), q(B, nb, o0, y0))

    def turm(self, c, r, h, seiten=32):
        w = [2 * math.pi * k / seiten for k in range(seiten + 1)]
        K = lambda a, q, y: (c[0] + math.cos(a) * q, y, c[1] + math.sin(a) * q)
        for k in range(seiten):
            a, b = w[k], w[k + 1]
            top = h if k % 4 < 2 else h - 1.0
            self.viereck(K(a, r, 0), K(a, r, top), K(b, r, top), K(b, r, 0))
            self.viereck(K(b, r - 0.6, h - 1.7), K(b, r - 0.6, top), K(a, r - 0.6, top), K(a, r - 0.6, h - 1.7))
            self.viereck(K(a, r - 0.6, top), K(b, r - 0.6, top), K(b, r, top), K(a, r, top))
            self.viereck((c[0], h - 1.7, c[1]), (c[0], h - 1.7, c[1]), K(b, r - 0.6, h - 1.7), K(a, r - 0.6, h - 1.7))
            if k % 4 in (0, 2):  # Seitenflaechen der Zinnen
                f = [K(a, r - 0.6, h - 1), K(a, r - 0.6, h), K(a, r, h), K(a, r, h - 1)]
                self.viereck(*(f if k % 4 == 0 else f[::-1]))


def roemisch():
    osm = json.loads(holen("roemer.json", "https://overpass-api.de/api/interpreter", b"data=" + urllib.parse.quote(
        "[out:json][timeout:90];relation(13262151);way(r);out tags geom;").encode()))
    weg = {e["id"]: e for e in osm["elements"]}
    form = {i: lokal(*np.array([[p["lon"], p["lat"]] for p in e["geometry"]]).T).T for i, e in weg.items()}
    knoten, stuecke, reste = [], [], []  # knoten: Punkte der Mauerachse; stuecke: Art zwischen Punkt i und i+1

    def dazu(punkte, art):
        punkte = [np.asarray(p, float) for p in punkte]
        if knoten and np.linalg.norm(punkte[0] - knoten[-1]) < 0.3:
            punkte = punkte[1:] or []
        elif knoten:
            stuecke.append("ergaenzt")
        for k, p in enumerate(punkte):
            if k or (len(knoten) > len(stuecke)):
                stuecke.append(art)
            knoten.append(p)

    tore, tuerme, o = {}, [], form[1209118297]
    nord = form[1208587193]
    for m in MAUER:
        if m == "nordtor":
            c = lokal(6.95631, 50.94148)
            tore["nordtor"] = c
            r = np.array([-1.0, 0.0])
            dazu([c - r * 3.25, c + r * 3.25], "tor")
        elif m == "westtor":
            a, b = form[1208620664], form[1208620663]
            tore["westtor"] = (a[a[:, 1].argmax()] + b[b[:, 1].argmin()]) / 2
            r = np.array([0.0, 1.0])
            dazu([tore["westtor"] - r * 3.25, tore["westtor"] + r * 3.25], "tor")
        elif m == "ecke":  # Schnittpunkt der Fluchten von Nord- und Ostmauer
            u, v = nord[0] - nord[-1], o[0] - o[-1]
            s = np.linalg.solve(np.array([u, -v]).T, o[0] - nord[0])
            dazu([nord[0] + u * s[0]], "ergaenzt")
        else:
            F, t = form[m], weg[m]["tags"]
            zu = np.allclose(F[0], F[-1]) or m in TUERME
            if m in TUERME:
                P = [(F.min(0) + F.max(0)) / 2]
                tuerme.append((m, P[0]))
            else:
                P = achse(F) if zu else F
                if np.linalg.norm(P[-1] - knoten[-1] if knoten else P[-1] - P[-1]) < (np.linalg.norm(P[0] - knoten[-1]) if knoten else 1e9) and knoten:
                    P = P[::-1]
                if not knoten and P[0][0] < P[-1][0]:
                    P = P[::-1]
            art = "verlauf" if m in NUR_VERLAUF else "belegt"
            dazu(P, art)
            mitte = P[0] if m in TUERME else (P[0] + P[-1]) / 2
            reste.append(dict(osm=m, art="turm" if m in TUERME else art, name=TUERME.get(m) or t.get("name") or ("Verlauf der Römermauer" if art == "verlauf" else "Rest der Römermauer"),
                              text=t.get("description", ""), unten=str(t.get("level", t.get("layer", "0"))).startswith("-") or t.get("location") == "underground",
                              linie=[[round(float(v), 2) for v in q] for q in (P if m not in TUERME else [mitte])]))
    knoten.append(knoten[0])
    stuecke.append("ergaenzt")
    assert len(stuecke) == len(knoten) - 1, (len(stuecke), len(knoten))

    # In Stuecke von hoechstens 8 m teilen, damit die Mauer dem Gelaende folgt
    K, A = [knoten[0]], []
    for a, b, s in zip(knoten, knoten[1:], stuecke):
        l = np.linalg.norm(b - a)
        for k in range(1, max(1, math.ceil(l / 8)) + 1):
            K.append(a + (b - a) * k / max(1, math.ceil(l / 8)))
            A.append(s)
    K = np.array(K)
    R = np.diff(K, axis=0)
    R /= np.linalg.norm(R, axis=1)[:, None]
    flaeche = 0.5 * np.sum(K[:-1, 0] * K[1:, 1] - K[1:, 0] * K[:-1, 1])
    sg = 1 if flaeche > 0 else -1
    nor = np.stack([R[:, 1], -R[:, 0]], 1) * sg  # nach aussen
    eck = np.vstack([nor[-1:] + nor[:1], nor[:-1] + nor[1:], nor[-1:] + nor[:1]])
    eck /= np.linalg.norm(eck, axis=1)[:, None]
    eck /= np.maximum(0.5, np.r_[np.sum(eck[:-1] * nor, 1), np.sum(eck[-1] * nor[-1])])[:, None]  # Gehrung
    netze = dict(belegt=Netz(), ergaenzt=Netz())
    laenge = dict(belegt=0.0, verlauf=0.0, ergaenzt=0.0, tor=0.0)
    for i, s in enumerate(A):
        a, b, na, nb = K[i], K[i + 1], eck[i], eck[i + 1]
        l = float(np.linalg.norm(b - a))
        laenge[s] += l
        if s == "tor":
            continue
        N = netze["belegt" if s == "belegt" else "ergaenzt"]
        wand = lambda *q, **k: N.zug(a, b, na, nb, *q, **k) if sg < 0 else N.zug(b, a, nb, na, *q, **k)
        rand = A[i - 1] != s or A[(i + 1) % len(A)] != s
        wand(0, GANG, -BREITE / 2, BREITE / 2, enden=rand)
        wand(GANG, GANG + 0.8, BREITE / 2 - 0.6, BREITE / 2, enden=rand)
        anzahl = max(1, round(l / 3))
        for k in range(anzahl):
            u, v = (k + 0.25) / anzahl, (k + 0.75) / anzahl
            p, q, np_, nq = a + (b - a) * u, a + (b - a) * v, na + (nb - na) * u, na + (nb - na) * v
            if sg < 0:
                N.zug(p, q, np_, nq, GANG + 0.8, HOEHE, BREITE / 2 - 0.6, BREITE / 2, enden=True)
            else:
                N.zug(q, p, nq, np_, GANG + 0.8, HOEHE, BREITE / 2 - 0.6, BREITE / 2, enden=True)
    for m, c in tuerme:
        netze["belegt"].turm(c, RADIUS, TURM)
    glb(netze)

    orte = []
    for name, lon, lat, text, url in ORTE:
        if lon is None:
            p = tore[lat] if lat in tore else (form[lat].min(0) + form[lat].max(0)) / 2
            lon, lat = (float(v) for v in lonlat(*p))
        orte.append(dict(name=name, lon=round(lon, 7), lat=round(lat, 7), text=text, url=url))
        if name == "Römischer Abwasserkanal":  # Beschriftung unter dem Punkt, sonst verdeckt sie das Praetorium
            orte[-1]["unten"] = True
    st = json.loads(holen("strassen.json", "https://overpass-api.de/api/interpreter", b"data=" + urllib.parse.quote(
        '[out:json][timeout:60];way["highway"]["name"~"^(Hohe Straße|Schildergasse|Breite Straße|Brückenstraße|Glockengasse|Sternengasse|Agrippastraße)$"]'
        "(50.9305,6.9455,50.9418,6.9600);out geom tags;").encode()))
    strassen = [dict(name=e["tags"]["name"], linie=[round(v, 6) for p in e["geometry"] for v in (p["lon"], p["lat"])]) for e in st["elements"]]
    linien = []
    for a, b, s in zip(knoten, knoten[1:], stuecke):
        if s == "tor":
            continue
        ll = [round(float(v), 7) for p in (a, b) for v in lonlat(*p)]
        if linien and linien[-1]["belegt"] == (s == "belegt") and linien[-1]["linie"][-2:] == ll[:2]:
            linien[-1]["linie"] += ll[2:]
        else:
            linien.append(dict(belegt=s == "belegt", linie=ll))
    km = {k: round(v) for k, v in laenge.items()}
    print("Mauer:", km, "gesamt", sum(km.values()), "m; Flaeche", round(abs(flaeche) / 1e4, 1), "ha; Tuerme", len(tuerme))
    return dict(reste=reste, orte=orte, strassen=strassen, laenge=km, tuerme=len(tuerme), breite=BREITE, radius=RADIUS,
                mauer=linien)


def glb(netze):
    bild = io.BytesIO()
    Image.open(QUELLE / "tex/stein_farbe.webp").convert("RGB").resize((512, 512), Image.LANCZOS).save(bild, "JPEG", quality=82)
    blob, views, acc, prims, mats = b"", [], [], [], []

    def puffer(b, ziel=None):
        nonlocal blob
        blob += b"\0" * (-len(blob) % 4)
        views.append(dict(buffer=0, byteOffset=len(blob), byteLength=len(b), **({"target": ziel} if ziel else {})))
        blob += b
        return len(views) - 1

    for name, N in netze.items():
        p, n, uv = (np.array(q, np.float32) for q in (N.p, N.n, N.uv))
        alle, idx = np.unique(np.hstack([p, n, uv]).round(3), axis=0, return_inverse=True)
        att = {}
        for key, sp, typ in (("POSITION", slice(0, 3), "VEC3"), ("NORMAL", slice(3, 6), "VEC3"), ("TEXCOORD_0", slice(6, 8), "VEC2")):
            v = alle[:, sp].astype(np.float32)
            if key == "NORMAL":
                v /= np.linalg.norm(v, axis=1)[:, None]
            acc.append(dict(bufferView=puffer(v.tobytes(), 34962), componentType=5126, count=len(v), type=typ,
                            **(dict(min=v.min(0).tolist(), max=v.max(0).tolist()) if key == "POSITION" else {})))
            att[key] = len(acc) - 1
        acc.append(dict(bufferView=puffer(idx.ravel().astype(np.uint32).tobytes(), 34963), componentType=5125, count=len(idx.ravel()), type="SCALAR"))
        farbe = [1, 0.9, 0.74, 1] if name == "belegt" else [0.95, 0.72, 0.5, 0.5]
        mats.append(dict(name=name, doubleSided=True, alphaMode="OPAQUE" if name == "belegt" else "BLEND",
                         pbrMetallicRoughness=dict(baseColorFactor=farbe, baseColorTexture=dict(index=0), metallicFactor=0, roughnessFactor=1)))
        prims.append(dict(attributes=att, indices=len(acc) - 1, material=len(mats) - 1))
    bv = puffer(bild.getvalue())
    blob += b"\0" * (-len(blob) % 4)
    doc = dict(asset=dict(version="2.0", generator="scripts/zeitreise/daten.py"), scene=0, scenes=[dict(nodes=[0])], nodes=[dict(mesh=0, name="Roemische Stadtmauer")],
               meshes=[dict(primitives=prims)], materials=mats, textures=[dict(source=0, sampler=0)], samplers=[dict(wrapS=10497, wrapT=10497, magFilter=9729, minFilter=9987)],
               images=[dict(bufferView=bv, mimeType="image/jpeg")], accessors=acc, bufferViews=views, buffers=[dict(byteLength=len(blob))])
    j = json.dumps(doc, separators=(",", ":")).encode()
    j += b" " * (-len(j) % 4)
    d = struct.pack("<III", 0x46546C67, 2, 28 + len(j) + len(blob)) + struct.pack("<II", len(j), 0x4E4F534A) + j + struct.pack("<II", len(blob), 0x004E4942) + blob
    (ZIEL / "roemisch.glb").write_bytes(d)
    print("roemisch.glb", round(len(d) / 1024), "KB", sum(len(N.p) // 3 for N in netze.values()), "Dreiecke")


ZIEL.mkdir(exist_ok=True)
ursprung = [float(v) for v in lonlat(0, 0)]
ost = [float(v) for v in lonlat(1000, 0)]
schreiben("karten.json", dict(stand=date.today().isoformat(), wms=WMS, quelle="© Stadt Köln, Historische Stadtkarten",
                              info="https://www.geoportal.de/info/763fcdbf-c3e3-4a65-a722-82aaeb12f428", kreuter=kreuter(), karten=karten()))
# ost: Punkt 1000 m oestlich im Gitter; daraus bestimmt die App Drehung und Massstab gegen das lokale Ost-Nord-System
schreiben("haeuser.json", dict(ursprung=ursprung, ost=ost, haeuser=haeuser()))
schreiben("roemisch.json", dict(ursprung=ursprung, ost=ost, stand=date.today().isoformat(), **roemisch()))
