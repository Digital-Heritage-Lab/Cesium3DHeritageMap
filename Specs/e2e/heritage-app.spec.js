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

  test("opens filter, story map and basemap panels one at a time", async ({
    page,
  }) => {
    const panels = [
      ["#openOptionsBox", "#optionsBox"],
      ["#openStoryMapBox", "#storyMapBox"],
      ["#openBaseMapBox", "#baseMapBox"],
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
