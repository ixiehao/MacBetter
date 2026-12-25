import { fileURLToPath } from "node:url";
import { test, expect } from "./support/browser.mjs";
import { apps, languages } from "./support/catalog.mjs";
import { languagePages } from "../website/seo.js";

const app = apps.find(entry => entry.id === "lumaview");
const imageFixture = fileURLToPath(new URL("../website/assets/favicon-192.png", import.meta.url));

for (const language of languages) {
  for (const device of ["desktop", "phone"]) {
    test.describe(`${language} ${device} image loading`, () => {
      test.use(device === "phone"
        ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
        : { viewport: { width: 1440, height: 900 } });

      test("defers screenshots until the user requests one", async ({ page }) => {
        const screenshots = [];
        const icons = new Set();
        page.on("request", request => {
          if (request.resourceType() !== "image") return;
          const url = new URL(request.url());
          if (url.hostname !== "127.0.0.1") screenshots.push(request.url());
          if (/\/assets\/(icons|web-icons)\//.test(url.pathname)) icons.add(url.pathname);
        });
        await page.goto(`./${languagePages[language]}`);
        await expect(page.locator("html")).toHaveAttribute("data-catalog-ready", "true");
        await expect.poll(() => page.locator(".site-header .wordmark-mark").evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
        expect(screenshots).toEqual([]);
        expect(icons.size).toBeLessThan(apps.length);
        await expect(page.locator('meta[property="og:image"]')).toHaveAttribute("content",
          new RegExp(`/social-card${language === "en" ? "" : `-${language}`}\\.png\\?v=`));

        await page.evaluate(() => document.fonts.ready);
        const features = page.locator("#video-showcase-grid .video-showcase-card");
        await expect(features).toHaveCount(2);
        for (const [index, id] of ["video-locator", "shotmap"].entries()) {
          const feature = features.nth(index);
          await feature.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
          const image = feature.locator("img");
          await expect.poll(() => image.evaluate(element => element.naturalWidth)).toBeGreaterThan(0);
          await expect(image).toHaveAttribute("src", `assets/showcase/${id}-${language}-600.webp`);
          const bounds = await feature.boundingBox();
          expect(bounds.x).toBeGreaterThanOrEqual(0);
          expect(bounds.x + bounds.width).toBeLessThanOrEqual(page.viewportSize().width + 1);
        }
        expect(screenshots).toEqual([]);

        const card = page.locator(`#app-${app.id}`);
        const url = await card.getAttribute("data-preview-image");
        await page.route(url, route => route.fulfill({ path: imageFixture, contentType: "image/png" }));
        const trigger = card.locator(".preview-trigger");
        if (device === "phone") await trigger.tap();
        else await trigger.press("Enter");
        const preview = page.locator("#app-preview-dialog");
        await expect(preview.locator("img")).toBeVisible();
        await expect.poll(() => preview.locator("img").evaluate(image => image.naturalWidth)).toBe(192);
        expect(screenshots).toEqual([url]);
        if (device === "phone") await preview.locator(".preview-close").tap();
        else await page.keyboard.press("Escape");
        await expect(preview).toBeHidden();
      });
    });
  }
}

test("uses the retained original when an optimized icon fails", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route(`**/${app.webIcon}`, route => route.fulfill({ status: 404 }));
  await page.route("**/app.js?*", async route => {
    await page.waitForFunction(() => {
      const icon = document.querySelector('[data-essential-app="lumaview"] img');
      return icon?.complete && !icon.naturalWidth;
    });
    await route.continue();
  });
  await page.goto("./");
  const icon = page.locator(`[data-essential-app="${app.id}"] img`);
  await expect(page.locator("html")).toHaveAttribute("data-catalog-ready", "true");
  await expect(icon).toHaveAttribute("src", app.icon);
  await expect.poll(() => icon.evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
  await expect(icon).not.toHaveAttribute("data-icon-fallback", "true");
});
