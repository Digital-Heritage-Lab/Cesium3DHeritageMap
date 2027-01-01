// Zeitreise Koeln: 3D-Modell um 1850, roemische Stadtmauer und historische Stadtkarten (WMS) als Ebenen im Viewer.
// Daten in Zeitreise/, erzeugt von scripts/zeitreise/. Wird vor 3DHeritageScripts.js geladen und von initViewer() gestartet.
/* global Cesium, setBaseLayerById, getFallbackBaseMapId, requestSceneRender, showEntityInfo, openPanel,
   setTilesetsVisible, sanitizeHttpUrl, getUrlParameter */
window.Zeitreise = (function () {
    'use strict';

    const DATEN = 'Zeitreise/';
    // Gebiet der beiden 3D-Ebenen in lokalen Metern (x Osten, z Sueden) und Raster fuer die Gelaendeanpassung
    const GEBIET = { x0: -1500, z0: -1600, x1: 700, z1: 1620, schritt: 20 };
    const MITTAG = '2026-06-21T10:30:00Z';

    const EPOCHEN = {
        roemisch: {
            roemisch: true, sicht: [6.9525, 50.9365, 1750, 0, -38],
            text: 'Colonia Claudia Ara Agrippinensium: die Stadtmauer, um 90 n. Chr. errichtet. Durchgezogen: Mauerwerk nachgewiesen. Gestrichelt und durchscheinend: Verlauf ergänzt. Hellblau: heutige Straßen über römischen Straßen.'
        },
        1600: {
            karte: 'colonia_agrippina_1600', sicht: [6.9525, 50.9385, 3600, 0, -65],
            text: 'Colonia Agrippina, Vogelschauplan aus dem Städtebuch von Braun und Hogenberg, auf die heutige Karte eingepasst.'
        },
        1752: {
            karte: 'rheinhardt_civitatis_coloniensis_1752', sicht: [6.9525, 50.9385, 3600, 0, -65],
            text: 'Plan von Rheinhardt: Köln innerhalb der mittelalterlichen Mauer, mit Weingärten und Feldern am Rand.'
        },
        1850: {
            stadt1850: true, karte: 'stadt_coeln_1836', sicht: [6.9597, 50.9366, 430, 328, -24],
            text: 'Köln um 1850 in 3D nach den Karten Franz Kreuters, darunter der Stadtplan von 1836. Ein Klick auf ein Haus am Heumarkt oder Alten Markt zeigt Kreuters Zeichnung und Notizen.'
        },
        1898: {
            karte: 'plan_von_koeln_1898', sicht: [6.9525, 50.9385, 3600, 0, -65],
            text: 'Plan von 1898: Die Stadtmauer ist gefallen, die Neustadt entlang der Ringe gebaut.'
        },
        1945: {
            karte: 'stadt_koeln_1945', sicht: [6.9525, 50.9385, 3600, 0, -65],
            text: 'Stadtplan von 1945, dem Jahr des Kriegsendes.'
        }
    };
    const BELEG = {
        A: 'In der Quelle gezeichnet und direkt übernommen',
        B: 'Aus der Quelle abgelesen, mit Deutung oder Korrektur',
        C: 'Aus der Zeichnung abgeleitet',
        D: 'Annahme ohne Quellenbeleg'
    };
    const ASPEKTE = { fassade: 'Fassade und Fenster', erdgeschoss: 'Erdgeschoss', farbe: 'Farbton', lage: 'Lage', dach: 'Dachform', tiefe: 'Bautiefe' };

    let viewer = null;
    let karten = null;
    let gelaende = null;
    let vorher = null;
    let orteQuelle = null;
    const zustand = { stadt1850: false, roemisch: false, links: '', rechts: '', vergleich: false, deckkraft: 0.9 };
    const modelle = { stadt1850: null, roemisch: null };
    const geladen = {};
    const daten = {};
    const ebenen = { links: null, rechts: null };
    const el = (id) => document.getElementById(id);

    // ---------- Hilfen ----------
    function melden(text, fehler) {
        el('zrStatus').textContent = text || '';
        el('zrStatus').classList.toggle('fehler', Boolean(fehler));
    }

    function holen(name) {
        if (!daten[name]) {
            daten[name] = fetch(DATEN + name).then((r) => {
                if (!r.ok) {
                    throw new Error(`${name}: ${r.status}`);
                }
                return r.json();
            });
            daten[name].catch(() => delete daten[name]);
        }
        return daten[name];
    }

    function knoten(tag, text, klasse) {
        const k = document.createElement(tag);
        if (text) {
            k.textContent = text;
        }
        if (klasse) {
            k.className = klasse;
        }
        return k;
    }

    // ---------- Lage und Gelaende ----------
    // Das Modell ist eben. Ein Hoehenraster aus dem Cesium-Gelaende hebt es im Vertex-Shader auf den Boden.
    function gelaendeLaden(ref) {
        if (!gelaende) {
            gelaende = rasterBerechnen(ref);
            gelaende.catch(() => { gelaende = null; });
        }
        return gelaende;
    }

    async function rasterBerechnen(ref) {
        const enu = Cesium.Transforms.eastNorthUpToFixedFrame(Cesium.Cartesian3.fromDegrees(ref.ursprung[0], ref.ursprung[1], 0));
        const inv = Cesium.Matrix4.inverseTransformation(enu, new Cesium.Matrix4());
        const ost = Cesium.Matrix4.multiplyByPoint(inv, Cesium.Cartesian3.fromDegrees(ref.ost[0], ref.ost[1], 0), new Cesium.Cartesian3());
        // Gitternord (EPSG:25832) gegen geografisch Nord, dazu der Massstab der Abbildung
        const gitter = Cesium.Matrix4.fromRotationTranslation(Cesium.Matrix3.multiplyByUniformScale(
            Cesium.Matrix3.fromRotationZ(Math.atan2(ost.y, ost.x)), Math.hypot(ost.x, ost.y) / 1000, new Cesium.Matrix3()));
        const flach = Cesium.Matrix4.multiply(enu, gitter, new Cesium.Matrix4());

        const nx = Math.round((GEBIET.x1 - GEBIET.x0) / GEBIET.schritt) + 1;
        const nz = Math.round((GEBIET.z1 - GEBIET.z0) / GEBIET.schritt) + 1;
        const punkte = [];
        for (let j = 0; j < nz; j++) {
            for (let i = 0; i < nx; i++) {
                const p = new Cesium.Cartesian3(GEBIET.x0 + i * GEBIET.schritt, -(GEBIET.z0 + j * GEBIET.schritt), 0);
                const k = Cesium.Cartographic.fromCartesian(Cesium.Matrix4.multiplyByPoint(flach, p, p));
                k.height = 0;
                punkte.push(k);
            }
        }
        if (viewer.terrainProvider.availability) {
            await Cesium.sampleTerrainMostDetailed(viewer.terrainProvider, punkte);
        }
        // Hoehe ueber der Tangentialebene, damit die Erdkruemmung mit drin ist
        const h = punkte.map((k) => {
            const c = Cesium.Cartesian3.fromRadians(k.longitude, k.latitude, Number.isFinite(k.height) ? k.height : 0);
            return Cesium.Matrix4.multiplyByPoint(inv, c, c).z;
        });
        const min = h.reduce((a, b) => Math.min(a, b));
        const spanne = Math.max(1, h.reduce((a, b) => Math.max(a, b)) - min);
        const pixel = new Uint8Array(nx * nz * 4);
        h.forEach((v, i) => { pixel.fill(Math.round((v - min) / spanne * 255), i * 4, i * 4 + 4); });
        const matrix = Cesium.Matrix4.multiply(enu, Cesium.Matrix4.multiply(
            Cesium.Matrix4.fromTranslation(new Cesium.Cartesian3(0, 0, min)), gitter, new Cesium.Matrix4()), new Cesium.Matrix4());
        return { matrix, invers: Cesium.Matrix4.inverse(matrix, new Cesium.Matrix4()), pixel, nx, nz, spanne };
    }

    // Licht fest im Modell (Sonne aus Suedwest plus Himmelslicht): unabhaengig von Uhrzeit und Atmosphaere der Szene
    function shader(g, helligkeit) {
        return new Cesium.CustomShader({
            lightingModel: Cesium.LightingModel.UNLIT,
            varyings: { v_licht: Cesium.VaryingType.FLOAT },
            uniforms: {
                u_hoehe: {
                    type: Cesium.UniformType.SAMPLER_2D,
                    value: new Cesium.TextureUniform({ typedArray: g.pixel, width: g.nx, height: g.nz, repeat: false })
                },
                u_raster: { type: Cesium.UniformType.VEC4, value: new Cesium.Cartesian4(GEBIET.x0, GEBIET.z0, GEBIET.schritt, g.spanne) },
                u_groesse: { type: Cesium.UniformType.VEC2, value: new Cesium.Cartesian2(g.nx, g.nz) }
            },
            // Fusspunkte reichen 1,5 m in den Boden, sonst klafft am Hang eine Fuge
            vertexShaderText: `void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
                vec3 p = vsInput.attributes.positionMC;
                vec2 uv = ((p.xz - u_raster.xy) / u_raster.z + 0.5) / u_groesse;
                vsOutput.positionMC.y = p.y - (p.y < 0.25 ? 1.5 : 0.0) + texture(u_hoehe, uv).r * u_raster.w;
                vec3 n = normalize(vsInput.attributes.normalMC);
                v_licht = 0.55 + 0.2 * n.y + 0.65 * max(dot(n, normalize(vec3(-0.45, 0.65, 0.6))), 0.0);
            }`,
            fragmentShaderText: `void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
                material.diffuse *= v_licht * ${helligkeit.toFixed(2)};
            }`
        });
    }

    async function modellLaden(art) {
        if (!modelle[art]) {
            modelle[art] = (async () => {
                const ref = await holen(art === 'stadt1850' ? 'haeuser.json' : 'roemisch.json');
                const g = await gelaendeLaden(ref);
                const modell = await Cesium.Model.fromGltfAsync({
                    url: DATEN + (art === 'stadt1850' ? 'koeln-1850.glb' : 'roemisch.glb'),
                    modelMatrix: g.matrix,
                    forwardAxis: Cesium.Axis.X,
                    customShader: shader(g, art === 'stadt1850' ? 1.9 : 1.3),
                    shadows: Cesium.ShadowMode.DISABLED,
                    show: false
                });
                viewer.scene.primitives.add(modell);
                geladen[art] = modell;
                modell.readyEvent.addEventListener(requestSceneRender);
                return modell;
            })();
            modelle[art].catch(() => { modelle[art] = null; });
        }
        return modelle[art];
    }

    async function orteLaden() {
        if (!orteQuelle) {
            const d = await holen('roemisch.json');
            // Feste Hoehe statt CLAMP_TO_GROUND: Punkt und Beschriftung ruecken beim Nachladen sonst auseinander
            const lagen = d.orte.map((o) => Cesium.Cartographic.fromDegrees(o.lon, o.lat));
            if (viewer.terrainProvider.availability) {
                await Cesium.sampleTerrainMostDetailed(viewer.terrainProvider, lagen);
            }
            if (orteQuelle) {
                return;
            }
            orteQuelle = new Cesium.CustomDataSource('Römisches Köln');
            // Verlauf am Boden in fester Pixelbreite, damit die Mauer auch aus der Ferne lesbar ist
            const rot = Cesium.Color.fromCssColorString('#ff7a4d');
            d.mauer.forEach((m) => {
                const e = orteQuelle.entities.add({
                    polyline: {
                        positions: Cesium.Cartesian3.fromDegreesArray(m.linie), width: m.belegt ? 9 : 5, clampToGround: true, zIndex: 1,
                        material: m.belegt ? rot : new Cesium.PolylineDashMaterialProperty({ color: rot, gapColor: rot.withAlpha(0.35), dashLength: 14 })
                    }
                });
                e.zeitreiseMauer = true;
            });
            d.strassen.forEach((s) => {
                const e = orteQuelle.entities.add({
                    polyline: {
                        positions: Cesium.Cartesian3.fromDegreesArray(s.linie), width: 5, clampToGround: true,
                        material: Cesium.Color.fromCssColorString('#8fd3ff').withAlpha(0.85)
                    }
                });
                e.zeitreise = { titel: s.name, art: 'Römische Straße', text: 'Diese heutige Straße liegt über einer römischen Straße.', url: 'https://de.wikipedia.org/wiki/Colonia_Claudia_Ara_Agrippinensium' };
            });
            d.orte.forEach((o, i) => {
                const e = orteQuelle.entities.add({
                    position: Cesium.Cartesian3.fromDegrees(o.lon, o.lat, lagen[i].height || 0),
                    point: {
                        pixelSize: 13, color: Cesium.Color.fromCssColorString('#c8553d'), outlineColor: Cesium.Color.WHITE, outlineWidth: 2,
                        disableDepthTestDistance: Number.POSITIVE_INFINITY
                    },
                    label: {
                        text: o.name, font: '600 15px "Segoe UI", Arial, sans-serif', showBackground: true,
                        backgroundColor: Cesium.Color.fromCssColorString('#3a1710').withAlpha(0.88), backgroundPadding: new Cesium.Cartesian2(8, 5),
                        pixelOffset: new Cesium.Cartesian2(0, o.unten ? 24 : -24),
                        disableDepthTestDistance: Number.POSITIVE_INFINITY, distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 6000),
                        scaleByDistance: new Cesium.NearFarScalar(500, 1, 4000, 0.75)
                    }
                });
                e.zeitreise = { titel: o.name, art: 'Römisches Köln', text: o.text, url: o.url };
            });
            await viewer.dataSources.add(orteQuelle);
        }
    }

    // ---------- Historische Karten ----------
    function karteFinden(id) {
        return karten && id ? karten.kreuter.concat(karten.karten).find((k) => k.id === id) : null;
    }

    async function kartenebene(k) {
        const rectangle = Cesium.Rectangle.fromDegrees(...k.box);
        const provider = k.bild
            ? await Cesium.SingleTileImageryProvider.fromUrl(DATEN + k.bild, { rectangle, credit: k.quelle })
            : new Cesium.WebMapServiceImageryProvider({
                url: karten.wms, layers: k.id, rectangle, crs: 'EPSG:3857', tilingScheme: new Cesium.WebMercatorTilingScheme(),
                parameters: { transparent: true, format: 'image/png', styles: '' }, enablePickFeatures: false, maximumLevel: 19,
                credit: new Cesium.Credit(`${karten.quelle}: ${k.name}`, true)
            });
        let fehler = 0;
        provider.errorEvent.addEventListener(() => {
            fehler += 1;
            if (fehler === 3) {
                melden('Der Kartendienst der Stadt Köln antwortet gerade nicht. Die Karte bleibt lückenhaft.', true);
            }
        });
        const ebene = new Cesium.ImageryLayer(provider);
        ebene.zeitreise = k.id; // schuetzt die Ebene beim Wechsel der Grundkarte
        return ebene;
    }

    async function karteSetzen(seite, id) {
        const alt = ebenen[seite];
        if (!alt || alt.zeitreise !== id) {
            if (alt) {
                viewer.imageryLayers.remove(alt, true);
                ebenen[seite] = null;
            }
            const k = karteFinden(id);
            if (k) {
                const neu = await kartenebene(k);
                // Inzwischen kann etwas anderes gewaehlt sein
                if (gewuenscht(seite) !== id || ebenen[seite]) {
                    neu.destroy();
                    return;
                }
                ebenen[seite] = neu;
                viewer.imageryLayers.add(neu);
            }
        }
        if (ebenen[seite]) {
            ebenen[seite].alpha = zustand.deckkraft;
            ebenen[seite].splitDirection = !zustand.vergleich ? Cesium.SplitDirection.NONE
                : seite === 'links' ? Cesium.SplitDirection.LEFT : Cesium.SplitDirection.RIGHT;
        }
    }

    function gewuenscht(seite) {
        return seite === 'links' ? zustand.links : zustand.vergleich ? zustand.rechts : '';
    }

    // ---------- Heutige Stadt aus- und einblenden ----------
    function haken(id, an) {
        const box = el(id);
        if (box && box.checked !== an) {
            box.checked = an;
            box.dispatchEvent(new Event('change'));
        }
    }

    function grundkarte(id) {
        return setBaseLayerById(viewer, id, el('baseMapNote'), el('baseMapSelect'));
    }

    function eintreten() {
        const globe = viewer.scene.globe;
        vorher = {
            lod2: el('lodDataGeobasis').checked, osm: el('lodData').checked, grundkarte: el('baseMapSelect').value,
            zeit: viewer.clock.currentTime.clone(), tiefe: globe.depthTestAgainstTerrain
        };
        haken('lodDataGeobasis', false);
        haken('lodData', false);
        // Googles 3D-Stadt schaltet den Globus ab, auf dem die alten Karten liegen
        if (vorher.grundkarte === 'google-photorealistic') {
            void grundkarte(getFallbackBaseMapId());
        }
        globe.depthTestAgainstTerrain = true;
        viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(MITTAG);
    }

    // Das Infofeld soll kein Haus einer Epoche zeigen, die nicht mehr zu sehen ist
    function infoSchliessen() {
        if (el('entityInfo').querySelector('.zr-titel')) {
            showEntityInfo(null);
            closeAllPanels(infoPanelCompanions);
        }
    }

    function verlassen(ohneGrundkarte) {
        infoSchliessen();
        const v = vorher;
        vorher = null;
        haken('lodDataGeobasis', v.lod2);
        haken('lodData', v.osm);
        viewer.scene.globe.depthTestAgainstTerrain = v.tiefe;
        viewer.clock.currentTime = v.zeit;
        if (v.grundkarte === 'google-photorealistic' && !ohneGrundkarte) {
            void grundkarte(v.grundkarte);
        }
    }

    // ---------- Zustand anwenden ----------
    async function modellZeigen(art) {
        if (!zustand[art]) {
            if (modelle[art]) {
                (await modelle[art]).show = zustand[art];
            }
            return;
        }
        melden('3D-Modell wird geladen …');
        const modell = await modellLaden(art);
        modell.show = zustand[art];
        if (!modell.ready) {
            await new Promise((resolve, reject) => {
                modell.readyEvent.addEventListener(resolve);
                modell.errorEvent.addEventListener(reject);
            });
        }
    }

    let lauf = 0;
    async function anwenden(ohneGrundkarte) {
        const meiner = ++lauf;
        const aktiv = zustand.stadt1850 || zustand.roemisch || Boolean(zustand.links) || (zustand.vergleich && Boolean(zustand.rechts));
        if (aktiv && !vorher) {
            eintreten();
        } else if (!aktiv && vorher) {
            verlassen(ohneGrundkarte);
        }
        // Heutige 3D-Scans stuenden sonst mitten in den Haeusern von 1850
        setTilesetsVisible(!zustand.stadt1850 && el('viewer3d').checked);
        bedienung();
        melden('');
        const ergebnisse = await Promise.allSettled([
            karteSetzen('links', gewuenscht('links')),
            karteSetzen('rechts', gewuenscht('rechts')),
            modellZeigen('stadt1850'),
            modellZeigen('roemisch'),
            (zustand.roemisch ? orteLaden() : Promise.resolve()).then(() => {
                if (orteQuelle) {
                    orteQuelle.show = zustand.roemisch;
                }
            })
        ]);
        if (meiner !== lauf) {
            return;
        }
        const fehler = ergebnisse.find((e) => e.status === 'rejected');
        if (fehler) {
            console.warn('Zeitreise:', fehler.reason);
            melden('Ein Teil der Zeitreise konnte nicht geladen werden. Bitte erneut versuchen.', true);
        } else {
            melden('');
        }
        requestSceneRender();
    }

    function bedienung() {
        const passt = Object.keys(EPOCHEN).find((k) => {
            const e = EPOCHEN[k];
            return Boolean(e.stadt1850) === zustand.stadt1850 && Boolean(e.roemisch) === zustand.roemisch && (e.karte || '') === zustand.links && !zustand.vergleich;
        });
        const heute = !vorher;
        document.querySelectorAll('#zrEpochen button').forEach((b) => {
            b.setAttribute('aria-pressed', String(heute ? b.dataset.zeit === 'heute' : b.dataset.zeit === passt));
        });
        el('zrText').textContent = heute ? 'Wähle eine Epoche oder stelle die Ebenen selbst zusammen.' : passt ? EPOCHEN[passt].text : 'Eigene Zusammenstellung der Ebenen.';
        el('zrStadt1850').checked = zustand.stadt1850;
        el('zrRoemisch').checked = zustand.roemisch;
        el('zrVergleich').checked = zustand.vergleich;
        el('zrKarteLinks').value = zustand.links;
        el('zrKarteRechts').value = zustand.rechts;
        el('zrRechtsZeile').hidden = !zustand.vergleich;
        el('zrLinksName').textContent = zustand.vergleich ? 'Links der Linie' : 'Karte';
        el('zrDeckkraft').disabled = !zustand.links && !(zustand.vergleich && zustand.rechts);
        el('zrTrennlinie').hidden = !zustand.vergleich;
        el('openZeitreiseBox').classList.toggle('zr-aktiv', !heute);
        if (zustand.vergleich) {
            const name = (id) => (karteFinden(id) || { name: 'Heute' }).name;
            el('zrNameLinks').textContent = name(zustand.links);
            el('zrNameRechts').textContent = name(zustand.rechts);
        }
    }

    function fliegen([lon, lat, abstand, richtung, neigung]) {
        const punkt = Cesium.Cartographic.fromDegrees(lon, lat);
        punkt.height = viewer.scene.globe.getHeight(punkt) || 100;
        viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(Cesium.Cartographic.toCartesian(punkt), 1), {
            duration: 2,
            offset: new Cesium.HeadingPitchRange(Cesium.Math.toRadians(richtung), Cesium.Math.toRadians(neigung), abstand)
        });
    }

    function epoche(name) {
        const e = EPOCHEN[name] || {};
        infoSchliessen();
        Object.assign(zustand, { stadt1850: Boolean(e.stadt1850), roemisch: Boolean(e.roemisch), links: e.karte || '', rechts: '', vergleich: false });
        if (e.sicht) {
            fliegen(e.sicht);
        }
        return anwenden();
    }

    // ---------- Auswahl im Infofeld ----------
    function infofeld(titel, art) {
        showEntityInfo(null);
        el('appInfo').style.display = 'none';
        const ziel = el('entityInfo');
        ziel.append(knoten('p', art, 'zr-art'), knoten('h3', titel, 'zr-titel'));
        openPanel('info');
        return ziel;
    }

    function verweis(ziel, text, url) {
        const sicher = sanitizeHttpUrl(url);
        if (sicher) {
            const a = knoten('a', text);
            Object.assign(a, { href: sicher, target: '_blank', rel: 'noopener noreferrer' });
            ziel.append(a);
        } else {
            ziel.append(text);
        }
    }

    function zeigeEintrag(e) {
        const ziel = infofeld(e.titel, e.art);
        ziel.append(knoten('p', e.text));
        if (e.url) {
            verweis(ziel, 'Mehr bei Wikipedia', e.url);
        }
    }

    function zeigeHaus(h) {
        const adresse = `${h.strasse} ${h.nr}`;
        const ziel = infofeld(h.name || adresse, h.name ? `${adresse}, um 1850` : 'Haus um 1850');
        if (h.bild) {
            const f = knoten('figure', '', 'zr-fassade');
            const img = document.createElement('img');
            img.src = `${DATEN}fassaden/${h.id}.webp`;
            img.alt = `Fassade ${adresse} aus Kreuters Zeichnung`;
            f.append(img, knoten('figcaption', `Kreuters Zeichnung, entzerrt. Scan: © Historisches Archiv der Stadt Köln, ${h.strasse === 'Alter Markt' ? 'P 337-1' : 'P 337-30'}. Textur aus dem Modell von Lukas Lammers.`));
            ziel.append(f);
        }
        if (h.notiz) {
            ziel.append(knoten('h4', 'Kreuters Notizen'), knoten('blockquote', h.notiz.split(' / ').map((s) => s.trim()).filter(Boolean).join('\n')));
        }
        if (h.jahr) {
            ziel.append(knoten('p', `Jahreszahl in der Fassade: ${h.jahr}`));
        }
        h.geschichte.forEach((g) => {
            const p = knoten('p', `${g.text} `);
            p.append('(');
            verweis(p, g.quelle, g.url);
            p.append(')');
            ziel.append(p);
        });
        const liste = knoten('dl', '', 'zr-beleg');
        Object.keys(ASPEKTE).forEach((k) => {
            const stufe = h.beleg[k];
            const marke = knoten('b', stufe, `st-${stufe}`);
            const dd = document.createElement('dd');
            dd.append(marke, BELEG[stufe]);
            liste.append(knoten('dt', ASPEKTE[k]), dd);
        });
        ziel.append(knoten('h4', 'Wie sicher ist das?'), liste);
    }

    // Lokale Koordinaten des angeklickten Punkts: [x Osten, z Sueden]
    function lokal(position, g) {
        const c = viewer.scene.pickPosition(position);
        if (!Cesium.defined(c)) {
            return null;
        }
        const p = Cesium.Matrix4.multiplyByPoint(g.invers, c, new Cesium.Cartesian3());
        return [p.x, -p.y];
    }

    function hausBei([x, z], haeuser) {
        return haeuser.map((h) => {
            const dx = x - h.p[0];
            const dz = z - h.p[1];
            const s = dx * h.d[0] + dz * h.d[1];
            const q = -dx * h.d[1] + dz * h.d[0]; // vor der Fassade positiv
            return { h, aussen: Math.max(-s, s - h.w, q - 1, -q - h.t) };
        }).filter((t) => t.aussen < 0.3).sort((a, b) => a.aussen - b.aussen)[0]?.h;
    }

    function abstand([x, z], linie) {
        let min = Infinity;
        linie.forEach((a, i) => {
            const b = linie[i + 1] || a;
            const l = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
            const t = l ? Math.min(1, Math.max(0, ((x - a[0]) * (b[0] - a[0]) + (z - a[1]) * (b[1] - a[1])) / l)) : 0;
            min = Math.min(min, Math.hypot(x - a[0] - t * (b[0] - a[0]), z - a[1] - t * (b[1] - a[1])));
        });
        return min;
    }

    async function zeigeMauer(ort) {
        const d = await holen('roemisch.json');
        const rest = d.reste.map((r) => ({ r, a: abstand(ort, r.linie) - (r.art === 'turm' ? d.radius : d.breite / 2) })).filter((t) => t.a < 1).sort((a, b) => a.a - b.a)[0]?.r;
        const ziel = infofeld(rest ? rest.name : 'Römische Stadtmauer', 'Römisches Köln');
        ziel.append(knoten('p', !rest ? 'An dieser Stelle ist der Verlauf ergänzt: gerade Verbindung zwischen den nächsten nachgewiesenen Resten.'
            : rest.art === 'verlauf' ? 'Hier folgt eine neuzeitliche Mauer der Linie der römischen Stadtmauer.'
                : `Nachgewiesener ${rest.art === 'turm' ? 'Turm' : 'Mauerabschnitt'}${rest.unten ? ', heute unter dem Straßenniveau' : ''}.`));
        if (rest && rest.text) {
            ziel.append(knoten('p', rest.text));
        }
        ziel.append(knoten('p', 'Höhe (8 m) und Breite (2,5 m) nach der Literatur. Turmhöhe, Wehrgang und Zinnen sind angenommen. Von 19 Türmen sind die neun gezeigt, deren Lage in OpenStreetMap erfasst ist.', 'zr-klein'));
        verweis(ziel, rest ? 'In OpenStreetMap ansehen' : 'Mehr bei Wikipedia', rest ? `https://www.openstreetmap.org/way/${rest.osm}` : 'https://de.wikipedia.org/wiki/Stadtmauer_K%C3%B6ln');
    }

    /** Klick im Viewer. Liefert true, wenn er einer Zeitreise-Ebene galt. */
    function klick(getroffen, position) {
        if (!getroffen) {
            return false;
        }
        if (getroffen.id && getroffen.id.zeitreise) {
            zeigeEintrag(getroffen.id.zeitreise);
            return true;
        }
        const linie = Boolean(getroffen.id && getroffen.id.zeitreiseMauer);
        const art = linie ? 'roemisch' : Object.keys(modelle).find((k) => zustand[k] && getroffen.primitive && getroffen.primitive === geladen[k]);
        if (!art) {
            return false;
        }
        void (async () => {
            const ort = lokal(position, await gelaende);
            if (!ort) {
                return;
            }
            if (art === 'roemisch') {
                await zeigeMauer(ort);
                return;
            }
            const h = hausBei(ort, (await holen('haeuser.json')).haeuser);
            if (h) {
                zeigeHaus(h);
            }
        })();
        return true;
    }

    // ---------- Aufbau ----------
    function trennlinie() {
        const linie = el('zrTrennlinie');
        const griff = el('zrGriff');
        const setzen = (x) => {
            const anteil = Math.min(0.98, Math.max(0.02, x));
            viewer.scene.splitPosition = anteil;
            linie.style.left = `${anteil * 100}%`;
            griff.setAttribute('aria-valuenow', String(Math.round(anteil * 100)));
            requestSceneRender();
        };
        griff.addEventListener('pointerdown', (e) => {
            griff.setPointerCapture(e.pointerId);
            e.preventDefault();
            griff.focus();
        });
        griff.addEventListener('pointermove', (e) => {
            if (griff.hasPointerCapture(e.pointerId)) {
                setzen(e.clientX / window.innerWidth);
            }
        });
        griff.addEventListener('keydown', (e) => {
            const d = { ArrowLeft: -0.02, ArrowRight: 0.02 }[e.key];
            if (d) {
                setzen(viewer.scene.splitPosition + d);
                e.preventDefault();
            }
        });
        setzen(0.5);
    }

    function auswahlFuellen(select, leer) {
        select.replaceChildren(new Option(leer, ''));
        const gruppe = (label, liste) => {
            const g = document.createElement('optgroup');
            g.label = label;
            liste.forEach((k) => g.append(new Option(k.name, k.id)));
            select.append(g);
        };
        gruppe('Franz Kreuter', karten.kreuter);
        [...new Set(karten.karten.map((k) => k.gruppe))].forEach((g) => gruppe(`Stadt Köln ${g}`, karten.karten.filter((k) => k.gruppe === g)));
    }

    async function init(instanz) {
        viewer = instanz;
        trennlinie();
        const an = (id, ereignis, tun) => el(id).addEventListener(ereignis, (e) => { tun(e.target); void anwenden(); });
        el('zrEpochen').addEventListener('click', (e) => {
            const b = e.target.closest('button');
            if (b) {
                void epoche(b.dataset.zeit);
            }
        });
        an('zrStadt1850', 'change', (t) => { zustand.stadt1850 = t.checked; });
        an('zrRoemisch', 'change', (t) => { zustand.roemisch = t.checked; });
        an('zrVergleich', 'change', (t) => { zustand.vergleich = t.checked; });
        an('zrKarteLinks', 'change', (t) => { zustand.links = t.value; });
        an('zrKarteRechts', 'change', (t) => { zustand.rechts = t.value; });
        el('zrDeckkraft').addEventListener('input', (e) => {
            zustand.deckkraft = Number(e.target.value) / 100;
            Object.values(ebenen).forEach((l) => {
                if (l) {
                    l.alpha = zustand.deckkraft;
                }
            });
            requestSceneRender();
        });
        try {
            karten = await holen('karten.json');
            auswahlFuellen(el('zrKarteLinks'), 'Keine (heutige Karte)');
            auswahlFuellen(el('zrKarteRechts'), 'Keine (heutige Karte)');
        } catch (fehler) {
            console.warn('Zeitreise:', fehler);
            melden('Die Liste der historischen Karten fehlt.', true);
        }
        bedienung();
        // Direktlink: ?zeit=1850, ?zeit=roemisch ...
        const zeit = getUrlParameter('zeit');
        if (Object.prototype.hasOwnProperty.call(EPOCHEN, zeit)) {
            await epoche(zeit);
        }
    }

    /** Googles 3D-Stadt wurde gewaehlt: sie verdraengt den Globus, also zurueck nach heute. */
    function beenden() {
        if (vorher) {
            Object.assign(zustand, { stadt1850: false, roemisch: false, links: '', rechts: '', vergleich: false });
            void anwenden(true);
        }
    }

    return { init, klick, beenden, epoche, zustand };
}());
