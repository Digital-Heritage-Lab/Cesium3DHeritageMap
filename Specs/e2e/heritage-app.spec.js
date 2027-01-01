import { test, expect } from "@playwright/test";

// Smoke tests for the custom app in Apps/ (not CesiumJS itself).
// Monument data comes from the local fallback and the LLM is switched off, so
// results do not depend on opendem.info or OpenRouter and use no API quota.

const APP_URL = "/Apps/3DHeritageMapApp.html";

test.describe("3D Heritage Map app", () => {
  test.describe.configure({ timeout: 60000 });

  let pageErrors;

  test.beforeEach(async ({ page }) => {
    pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.route("https://opendem.info/**", (route) => route.abort());
    await page.route("**/api/chat", (route) =>
      route.fulfill({ status: 503, json: { error: "llm_not_configured" } })
    );

    await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
    // The loading screen is hidden once the monument data has been processed.
    await expect(page.locator("#loadingScreen")).toBeHidden({ timeout: 40000 });
  });

  test.afterEach(() => {
    expect(pageErrors).toEqual([]);
  });

  async function expectMonumentInfo(page, number, name) {
    await expect(page.locator("#infoBox")).toBeVisible();
    await expect(page.locator("#appInfo")).toBeHidden();
    await expect(page.locator("#entityInfo")).toContainText(number);
    await expect(page.locator("#entityInfo")).toContainText(name);
    // Cesium's built-in metadata widget must never be used.
    await expect(page.locator(".cesium-infoBox")).toHaveCount(0);
  }

  async function sendChatMessage(page, text) {
    await page.locator("#toggleAiChat").click();
    await expect(page.locator("#aiChatPanel")).toBeVisible();
    await page.locator("#aiChatInput").fill(text);
    await page.locator("#aiSendBtn").click();
  }

  test("loads the map", async ({ page }) => {
    await expect(page.locator("#cesiumContainer canvas").first()).toBeVisible();
    await expect(page.locator(".cesium-widget-errorPanel")).toHaveCount(0);
  });

  test("opens the panels of the left dock one at a time", async ({ page }) => {
    const panels = [
      ["#openOptionsBox", "#optionsBox"],
      ["#openStoryMapBox", "#storyMapBox"],
      ["#openBaseMapBox", "#baseMapBox"],
      ["#openZeitreiseBox", "#zeitreiseBox"],
    ];
    for (const [button, panel] of panels) {
      await page.locator(button).click();
      await expect(page.locator(panel)).toBeVisible();
      await expect(page.locator(button)).toHaveAttribute(
        "aria-expanded",
        "true"
      );
      for (const [, other] of panels) {
        if (other !== panel) {
          await expect(page.locator(other)).toBeHidden();
        }
      }
    }
  });

  test("story map item opens the app's own info panel", async ({ page }) => {
    await page.locator("#openStoryMapBox").click();
    await page.locator("#storyMapBox p", { hasText: "Jan Wellem" }).click();
    await expectMonumentInfo(page, "0690", "Jan Wellem");
    await expect(page.locator("#storyMapBox")).toBeVisible();
  });

  for (const message of [
    "show me 0690",
    "Zeig mir Jan Wellem",
    "Zeige mir bitte das Denkmal 0690",
    "Finde Jan Wellem",
    "Suche Jan Wellem",
    "Wo ist der Jan Wellem?",
  ]) {
    test(`offline chat "${message}" opens the app's own info panel`, async ({
      page,
    }) => {
      await sendChatMessage(page, message);
      await expectMonumentInfo(page, "0690", "Jan Wellem");
      await expect(page.locator("#aiChatPanel")).toBeVisible();
    });
  }

  for (const [width, height] of [
    [1920, 1080],
    [1400, 800],
    [960, 540],
    [800, 600],
    [768, 1024],
    [390, 844],
    [375, 667],
  ]) {
    test(`chat and info panel do not overlap at ${width}x${height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await sendChatMessage(page, "show me 0690");
      await expectMonumentInfo(page, "0690", "Jan Wellem");

      const overlapping = () =>
        page.evaluate(() => {
          const rect = (id) =>
            document.getElementById(id).getBoundingClientRect();
          const overlaps = (a, b) =>
            a.left < b.right &&
            b.left < a.right &&
            a.top < b.bottom &&
            b.top < a.bottom;
          const info = rect("infoBox");
          const chat = rect("aiChatPanel");
          const problems = [];
          if (overlaps(info, chat)) {
            problems.push("infoBox/aiChatPanel");
          }
          if (overlaps(info, rect("mapTitle"))) {
            problems.push("infoBox/mapTitle");
          }
          for (const id of ["uiDockLeft", "uiDockRight"]) {
            if (overlaps(info, rect(id))) {
              problems.push(`infoBox/${id}`);
            }
            if (overlaps(chat, rect(id))) {
              problems.push(`aiChatPanel/${id}`);
            }
          }
          for (const [id, box] of Object.entries({ info, chat })) {
            if (
              box.left < 0 ||
              box.top < 0 ||
              box.right > window.innerWidth ||
              box.bottom > window.innerHeight
            ) {
              problems.push(`${id} outside the window`);
            }
          }
          return problems;
        });
      // Poll, because the panels move while their opening animation runs.
      await expect.poll(overlapping).toEqual([]);
      await expect(page.locator("#aiChatInput")).toBeInViewport({ ratio: 1 });

      // Without the chat the info panel returns to its usual place.
      await page.locator("#closeAiChatPanel").click();
      await page.locator("#openInfoBox").click();
      await expect(page.locator("body")).not.toHaveClass(/info-beside-chat/);
    });
  }

  for (const epoch of ["1850", "roemisch"]) {
    test(`Zeitreise shows the 3D model "${epoch}" and returns to today`, async ({
      page,
    }) => {
      // The historical maps are an external service of the city of Cologne.
      await page.route("https://geoportal.stadt-koeln.de/**", (route) =>
        route.abort()
      );
      const button = (name) =>
        page.locator(`#zrEpochen button[data-zeit="${name}"]`);

      await page.locator("#openZeitreiseBox").click();
      await expect(button("heute")).toHaveAttribute("aria-pressed", "true");

      const model = page.waitForResponse(/Zeitreise\/[^/]+\.glb/);
      await button(epoch).click();
      expect((await model).ok()).toBe(true);
      await expect(button(epoch)).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#zrStatus")).toBeEmpty({ timeout: 30000 });

      await button("heute").click();
      await expect(button("heute")).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#zrStatus")).toBeEmpty();
    });
  }

  for (const [width, height] of [
    [1920, 1080],
    [1400, 800],
    [960, 540],
    [800, 600],
    [768, 1024],
    [390, 844],
    [375, 667],
  ]) {
    test(`long info panel keeps the buttons free at ${width}x${height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });

      const problems = () =>
        page.evaluate(() => {
          const rect = (selector) =>
            document.querySelector(selector).getBoundingClientRect();
          const buttons = {
            "GeoAI and info": rect("#uiDockRight"),
            search: rect(".cesium-viewer-geocoderContainer"),
            home: rect(".cesium-home-button"),
            // Clickable area of the "Support the project" button that
            // digitalheritagelab.com shows on top of the embedded app. It is
            // higher than the visible image.
            support: {
              left: window.innerWidth - 353,
              right: window.innerWidth - 150,
              top: window.innerHeight - 77,
              bottom: window.innerHeight - 12,
            },
          };
          const found = [];
          for (const id of ["infoBox", "aiChatPanel", "uiDockRight"]) {
            // A closed panel has an empty box and covers nothing.
            const panel = document.getElementById(id)?.getBoundingClientRect();
            if (!panel?.width) {
              continue;
            }
            for (const [name, box] of Object.entries(buttons)) {
              if (
                !(id === "uiDockRight" && name === "GeoAI and info") &&
                panel.left < box.right &&
                box.left < panel.right &&
                panel.top < box.bottom &&
                box.top < panel.bottom
              ) {
                found.push(`${id} covers ${name}`);
              }
            }
          }
          return found;
        });
      const fillInfoPanel = () =>
        page.evaluate(() => {
          const block = document.createElement("div");
          block.style.height = "3000px";
          document.getElementById("entityInfo").replaceChildren(block);
        });

      await page.locator("#openInfoBox").click();
      await fillInfoPanel();
      // Poll, because the panel moves while its opening animation runs.
      await expect.poll(problems).toEqual([]);

      await sendChatMessage(page, "show me 0690");
      await expectMonumentInfo(page, "0690", "Jan Wellem");
      await fillInfoPanel();
      await expect.poll(problems).toEqual([]);
    });
  }

  for (const [width, height] of [
    [768, 1024],
    [390, 844],
    [375, 667],
  ]) {
    test(`panels of the left dock end above the buttons at ${width}x${height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      for (const [button, panel] of [
        ["openOptionsBox", "optionsBox"],
        ["openStoryMapBox", "storyMapBox"],
        ["openBaseMapBox", "baseMapBox"],
        ["openZeitreiseBox", "zeitreiseBox"],
      ]) {
        await page.locator(`#${button}`).click();
        await expect(page.locator(`#${panel}`)).toBeVisible();
        await expect
          .poll(() =>
            page.evaluate(
              (id) =>
                document.getElementById("uiDockRight").getBoundingClientRect()
                  .top -
                document.getElementById(id).getBoundingClientRect().bottom,
              panel
            )
          )
          .toBeGreaterThanOrEqual(0);
      }
    });
  }

  test("loads and shows 3D buildings only on request", async ({ page }) => {
    // Cesium ion assets: OSM Buildings, LoD2 west and LoD2 east
    const requested = [];
    page.on("request", (request) => {
      const asset = request.url().match(/\/(96188|4382415|4383827)\//);
      if (asset) {
        requested.push(asset[1]);
      }
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("#loadingScreen")).toBeHidden({ timeout: 40000 });
    const osm = page.locator("#lodData");
    const lod2 = page.locator("#lodDataGeobasis");
    await expect(osm).not.toBeChecked();
    await expect(lod2).not.toBeChecked();
    await expect(page.locator("label.active", { has: osm })).toHaveCount(0);
    await expect(page.locator("label.active", { has: lod2 })).toHaveCount(0);
    await page.waitForTimeout(2000);
    expect(requested).toEqual([]);

    await page.locator("#openOptionsBox").click();
    await page.locator('label[data-filter="lodDataGeobasis"]').click();
    await expect(lod2).toBeChecked();
    await expect.poll(() => requested).toContain("4382415");
    expect(requested).toContain("4383827");
    expect(requested).not.toContain("96188");

    await page.locator('label[data-filter="lodData"]').click();
    await expect.poll(() => requested).toContain("96188");
  });

  for (const [panel, openButton] of [
    ["infoBox", "openInfoBox"],
    ["aiChatPanel", "toggleAiChat"],
  ]) {
    test(`search suggestions can be clicked with ${panel} open`, async ({
      page,
    }) => {
      await page.route("**/v1/geocode/autocomplete*", (route) =>
        route.fulfill({
          json: {
            type: "FeatureCollection",
            features: [1, 2, 3, 4, 5].map((number) => ({
              type: "Feature",
              bbox: [6.95, 50.93, 6.97, 50.95],
              geometry: { type: "Point", coordinates: [6.96, 50.94] },
              properties: { label: `Place ${number}` },
            })),
          },
        })
      );

      await page.locator(`#${openButton}`).click();
      await expect(page.locator(`#${panel}`)).toBeVisible();

      const input = page.locator(".cesium-geocoder-input");
      await page.locator(".cesium-geocoder-searchButton").click();
      await input.pressSequentially("Place");
      await page
        .locator(".search-results li", { hasText: "Place 5" })
        .click({ timeout: 10000 });
      await expect(input).toHaveValue("Place 5");
    });
  }

  test("offline chat finds the cathedral from the greeting example", async ({
    page,
  }) => {
    await sendChatMessage(page, "Zeig mir den Kölner Dom");
    await expect(page.locator("#aiChatHistory")).toContainText(
      "Flying to Cologne Cathedral."
    );
  });

  test("LLM chat sends no system prompt and runs the returned action", async ({
    page,
  }) => {
    let sent;
    await page.route("**/api/chat", (route) => {
      sent = route.request().postDataJSON();
      return route.fulfill({
        json: {
          reply:
            'Hier ist er.\n<action>{"type":"focus_monument","number":"0690"}</action>',
        },
      });
    });
    await sendChatMessage(page, "Zeig mir Jan Wellem");
    await expectMonumentInfo(page, "0690", "Jan Wellem");
    expect(sent.messages.map((message) => message.role)).toEqual(["user"]);
  });
});
