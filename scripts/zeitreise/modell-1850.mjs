// Schreibt Apps/Zeitreise/koeln-1850.glb aus dem Projekt "heumarkt-1850" (Three.js) und legt die Hausdaten in .cache ab.
// Aufruf: node scripts/zeitreise/modell-1850.mjs <Ordner heumarkt-1850>   danach: python scripts/zeitreise/daten.py <Ordner>
// Nutzt die Pakete aus dessen node_modules (vite, playwright-core, gltf-transform) und ein installiertes Chrome. Das Quellprojekt wird nur gelesen.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const quelle = path.resolve(process.argv[2] ?? ".");
const hier = path.dirname(fileURLToPath(import.meta.url));
const cache = path.join(hier, ".cache");
const ziel = path.join(hier, "../../Apps/Zeitreise/koeln-1850.glb");
const modules = path.join(quelle, "node_modules");
fs.mkdirSync(cache, { recursive: true });

async function laden(name) {
  const pkg = JSON.parse(fs.readFileSync(path.join(modules, name, "package.json"), "utf8"));
  const e = pkg.exports?.["."] ?? pkg.exports;
  const datei = [e, e?.import?.default, e?.import, e?.default, pkg.module, pkg.main].find((f) => typeof f === "string");
  return import(pathToFileURL(path.join(modules, name, datei)));
}

// 1. Szene im Browser aufbauen lassen und ohne Beiwerk (Hausnummern, Marktstaende, Boden, Himmel) exportieren
const require = createRequire(path.join(quelle, "package.json"));
const { chromium } = require("playwright-core");
const { createServer } = await laden("vite");
const server = await createServer({ root: quelle, cacheDir: path.join(cache, "vite"), server: { port: 5299 }, logLevel: "error" });
await server.listen();
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL ?? "chrome", args: ["--enable-gpu", "--ignore-gpu-blocklist"] });
const roh = path.join(cache, "roh.glb");
try {
  const page = await browser.newPage({ acceptDownloads: true });
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => document.documentElement.dataset.ready === "1", null, { timeout: 90000 });
  const daten = await page.evaluate(() => ({ houses: window.heumarkt.houses, stories: window.heumarkt.stories }));
  fs.writeFileSync(path.join(cache, "haeuser_roh.json"), JSON.stringify(daten));
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 120000 }),
    page.evaluate(async () => {
      const { GLTFExporter } = await import("/node_modules/three/examples/jsm/exporters/GLTFExporter.js");
      const haus = window.heumarktSzene.getObjectByName("Rekonstruktion");
      const land = window.heumarktSzene.getObjectByName("Landmarken");
      haus.children.filter((c) => !/^(Heumarkt|Alter Markt|Rathaus|Stadt )/.test(c.name)).forEach((c) => haus.remove(c));
      for (const r of [haus, land]) {
        r.traverse((o) => {
          o.userData = {};
          if (o.isMesh) {
            o.geometry.userData = {};
          }
        });
      }
      const out = await new GLTFExporter().parseAsync([haus, land], { binary: true, maxTextureSize: 1024 });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([out]));
      a.download = "roh.glb";
      a.click();
    }),
  ]);
  await download.saveAs(roh);
} finally {
  await browser.close();
  await server.close();
}

// 2. Verkleinern. Draco statt Meshopt: die Positionen bleiben so im Shader in Metern, das braucht die Gelaendeanpassung der App.
const { NodeIO } = await laden("@gltf-transform/core");
const { ALL_EXTENSIONS } = await laden("@gltf-transform/extensions");
const F = await laden("@gltf-transform/functions");
const draco = (await laden("draco3dgltf")).default;
const sharp = (await laden("sharp")).default;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "draco3d.encoder": await draco.createEncoderModule() });
const doc = await io.read(roh);
const root = doc.getRoot();
// Cesium liest quantisierte Texturkoordinaten zusammen mit Draco falsch; die Landmarken haben keine Normalen
await doc.transform(F.dedup(), F.dequantize(), F.flatten(), F.normals({ overwrite: false }));
root.listNodes().filter((n) => n.getMesh()).forEach((n) => F.clearNodeTransform(n));
for (const m of root.listMaterials()) {
  // Die Landmarken tragen den Faktor 1,9 (glTF erlaubt hoechstens 1). Die App hellt das ganze Modell auf, deshalb hier daempfen.
  const f = m.getBaseColorFactor();
  if (Math.max(f[0], f[1], f[2]) > 1) {
    m.setBaseColorFactor([0.55, 0.54, 0.52, f[3]]);
  }
}
await doc.transform(
  F.weld(),
  F.join(),
  F.prune(),
  F.textureCompress({ encoder: sharp, targetFormat: "webp", resize: [512, 512], quality: 78 }),
  F.draco({ quantizePosition: 16, quantizeNormal: 8, quantizeColor: 8, quantizeTexcoord: 14, quantizationVolume: "mesh" })
);
await io.write(ziel, doc);
console.log(ziel, `${(fs.statSync(ziel).size / 1e6).toFixed(1)} MB`);
