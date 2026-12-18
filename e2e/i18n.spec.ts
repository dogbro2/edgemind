/**
 * Interface language: zh-TW by default, switch to English in 設定 → 外觀 → 語言 (persisted per browser, page reloads),
 * API error messages follow the language, and switching back restores the original zh-TW wording.
 */
import { expect, test } from "@playwright/test";
import { ensureSetup } from "./support/setup";

test.afterEach(async ({ page }) => {
  await page.evaluate(() => localStorage.removeItem("em-locale"));
});

test("switch to English and back", async ({ page }) => {
  await ensureSetup(page);
  await page.goto("/settings?tab=appearance");
  await expect(page.getByRole("heading", { name: "設定" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant-TW");

  await page.getByLabel("Language").selectOption("en");
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  expect(await page.evaluate(() => localStorage.getItem("em-locale"))).toBe("en");
  await expect(page.getByRole("tab", { name: "Appearance" })).toBeVisible();
  await expect(page.getByText("Choose light, dark, or follow the system setting.")).toBeVisible();

  // Still English after a reload and on other pages; sidebar navigation too.
  await page.goto("/schedules");
  await expect(page.getByRole("button", { name: "New schedule" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Settings" })).toBeVisible();

  // A server (zh-TW) error message is shown in English.
  await page.goto("/usage");
  const tz = page.getByText("Time zone (for “today”)").locator("..").getByRole("textbox");
  await tz.fill("Not/AZone");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Invalid time zone (use an IANA name such as Asia/Taipei)")).toBeVisible();

  await page.goto("/settings?tab=appearance");
  await page.getByLabel("Language").selectOption("zh-TW");
  await expect(page.getByRole("heading", { name: "設定" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant-TW");
  expect(await page.evaluate(() => localStorage.getItem("em-locale"))).toBeNull();
});
