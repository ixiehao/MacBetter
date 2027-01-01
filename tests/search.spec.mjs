import { test, expect, openCatalog } from "./support/browser.mjs";
import { apps, languages } from "./support/catalog.mjs";
import { languagePages } from "../website/seo.js";

for (const language of languages) {
  test.describe(`${language} crawler-readable catalog`, () => {
    test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
    test("all cards and language links work without JavaScript on a phone", async ({ page }) => {
      await page.goto(`./${languagePages[language]}`);
      await expect(page.locator("html")).toHaveAttribute("lang", language === "zh" ? "zh-CN" : language);
      await expect(page.locator("#app-grid > .app-card")).toHaveCount(apps.length);
      await expect(page.locator(".catalog-controls")).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(page.locator("#app-lumaview .download-link")).toHaveAttribute("href", apps.find(app => app.id === "lumaview").download);
      await expect(page.locator("#app-grid .app-version")).toHaveCount(apps.length);
      await expect(page.locator("#app-lumaview .app-version")).toContainText(apps.find(app => app.id === "lumaview").currentRelease.version);
      const next = language === "en" ? "ja" : "en";
      await page.locator(`[data-language="${next}"]`).click();
      await expect(page.locator("html")).toHaveAttribute("lang", next);
    });
  });

  test(`${language} old links normalize without losing search or filters`, async ({ page }) => {
    await openCatalog(page, language);
    await page.locator("#search-input").fill("ytDownloader");
    await expect(page.locator("#app-grid > .app-card")).toHaveCount(1);
    await expect(page).toHaveURL(new RegExp(`${languagePages[language].replace('.', '\\.')}\\?q=ytDownloader#catalog$`));
    await page.locator('[data-language="ja"]').click();
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await expect(page.locator("#search-input")).toHaveValue("ytDownloader");
    await page.locator("#clear-search").click();
    await expect(page).not.toHaveURL(/\bq=/);
    await expect(page.locator("#app-grid > .app-card")).toHaveCount(apps.length);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://ixiehao.github.io/MacBetter/ja.html");
  });

  test(`${language} ClipGlance essential opens its catalog entry`, async ({ page }) => {
    await openCatalog(page, language);
    const essential = page.locator('[data-essential-app="clipglance"]');
    await expect(essential.locator(".essentials-name")).toHaveText("ClipGlance");
    await expect(essential.locator(".essentials-minimum")).toContainText("macOS 13+");
    await expect(page.locator('[data-essential-app="iina"]')).toHaveCount(0);
    await expect(page.locator("#app-iina")).toBeVisible();
    await essential.click();
    await expect(page).toHaveURL(/#app-clipglance$/);
    await expect(page.locator("#app-clipglance")).toBeFocused();
    await expect(page.locator("#app-clipglance .download-link")).toHaveAttribute("href", "https://github.com/ixiehao/ClipGlance/releases/latest");
    await page.locator("#macos-filter").selectOption("12.0");
    await expect(page.locator("#app-clipglance")).toHaveCount(0);
  });

  test(`${language} chip selection survives reload and filters current native support`, async ({ page }) => {
    await openCatalog(page, language);
    const chip = page.locator("#chip-filter");
    const cards = page.locator("#app-grid > .app-card");
    await chip.selectOption("x86_64");
    await expect(page).toHaveURL(/[?&]chip=x86_64/);
    await expect(page.locator("#app-ezntfs")).toBeVisible();
    await expect(page.locator("#app-bettercapture")).toBeVisible();
    await expect(page.locator("#app-darktable")).toHaveCount(0);
    await expect(page.locator("#app-macrar")).toBeVisible();
    await page.reload();
    await expect(chip).toHaveValue("x86_64");
    await expect(cards).toHaveCount(apps.filter(app => ["both", "intel", "rosetta"].includes(app.architecture.support)).length);
    await chip.selectOption("arm64");
    await expect(page.locator("#app-ezntfs")).toBeVisible();
    await expect(page.locator("#app-screenity")).toHaveCount(0);
    await page.locator("#clear-filters").click();
    await expect(page).not.toHaveURL(/[?&]chip=/);
    await expect(cards).toHaveCount(apps.length);
    await chip.selectOption("x86_64");
    await page.locator('[data-essential-app="ezntfs"]').click();
    await expect(page).toHaveURL(/#app-ezntfs$/);
    await expect(chip).toHaveValue("all");
    await expect(page.locator("#app-ezntfs")).toBeFocused();
  });

  test(`${language} macOS selection combines with chip, search and reload`, async ({ page }) => {
    await openCatalog(page, language);
    const system = page.locator("#macos-filter");
    const chip = page.locator("#chip-filter");
    const cards = page.locator("#app-grid > .app-card");
    const ezNTFS = page.locator("#app-ezntfs");
    const release = apps.find(app => app.id === "ezntfs").currentRelease;
    await chip.selectOption("x86_64");
    await system.selectOption("12.0");
    await expect(ezNTFS).toHaveCount(0);
    await expect(page.locator("#app-rawtherapee")).toBeVisible();
    await expect(page.locator("#app-screenity")).toHaveCount(0);
    await system.selectOption("12.7");
    await expect(page).toHaveURL(/[?&]macos=12\.7/);
    await expect(ezNTFS).toBeVisible();
    await expect(ezNTFS.locator(".app-version")).toContainText(release.version);
    await expect(ezNTFS.locator(".version-source")).toHaveAttribute("href", release.source);
    await expect(ezNTFS.locator(".app-minimum")).toContainText("Intel: macOS 12.7+");
    await expect(page.locator("#app-grid > .app-card").first()).toBeVisible();
    await expect(page.locator('[data-category="all"] .filter-count')).toHaveText(String(await cards.count()));
    await expect(page.locator("#essentials")).toBeHidden();
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-catalog-ready", "true");
    await expect(system).toHaveValue("12.7");
    await expect(chip).toHaveValue("x86_64");
    await expect(ezNTFS).toBeVisible();
    await chip.selectOption("arm64");
    await expect(ezNTFS).toHaveCount(0);
    await expect(page.locator("#app-rawtherapee")).toHaveCount(0);
    await chip.selectOption("all");
    await expect(ezNTFS).toBeVisible();
    await expect(page.locator("#app-mpv")).toHaveCount(0);
    await expect(page.locator("#app-aria2")).toHaveCount(0);
    await page.locator("#search-input").fill("ezNTFS");
    await expect(cards).toHaveCount(1);
    await page.locator('[data-language="ja"]').click();
    await expect(system).toHaveValue("12.7");
    await expect(ezNTFS).toBeVisible();
    await page.locator("#clear-filters").click();
    await expect(system).toHaveValue("all");
    await expect(page).not.toHaveURL(/[?&]macos=/);
    await expect(cards).toHaveCount(apps.length);
    await expect(page.locator("#essentials")).toBeVisible();
    await page.goto(`./${languagePages[language]}?chip=x86_64&macos=12.7.6`);
    await expect(page.locator("html")).toHaveAttribute("data-catalog-ready", "true");
    await expect(system).toHaveValue("12.7.6");
    await expect(ezNTFS).toBeVisible();
  });

}
