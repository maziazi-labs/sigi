import { expect, test, type Page } from "@playwright/test";
import { TELEGRAM_BOT_MENTION, TELEGRAM_BOT_URL } from "../src/config";

/**
 * E2E checks for the static Install Hub.
 *
 * Runs against `astro preview` over the built `dist/` (see
 * playwright.config.ts). External hosts are never fetched: CI has no network
 * guarantee and a flaky third-party would fail an unrelated build. Link
 * validity is asserted structurally instead, and every local target is
 * fetched for real.
 */

const PAGES = [
  { path: "/", heading: "Check it before you share it." },
  { path: "/how-it-works", heading: /pipeline|how sigi works/i },
] as const;

/** Collect console errors and uncaught exceptions for the lifetime of a page. */
function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  return errors;
}

/** WCAG relative luminance from an `rgb(...)` / `rgba(...)` computed colour. */
function luminance(colour: string): number {
  const [r, g, b] = (colour.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  const channel = (value: number) => {
    const srgb = value / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  const [light, dark] = a > b ? [a, b] : [b, a];
  return (light + 0.05) / (dark + 0.05);
}

test.describe("pages", () => {
  for (const { path } of PAGES) {
    test(`${path} returns 200 with no console errors`, async ({ page }) => {
      const errors = watchConsole(page);
      const response = await page.goto(path, { waitUntil: "load" });

      expect(response?.status()).toBe(200);
      await expect(page.locator("main")).toBeVisible();
      expect(errors).toEqual([]);
    });
  }

  test("both pages share one nav and one skip link", async ({ page }) => {
    for (const { path } of PAGES) {
      await page.goto(path);
      await expect(page.locator("header nav")).toBeVisible();
      await expect(page.locator('a[href="#main"]')).toHaveCount(1);
      await expect(page.locator("main#main, main #main, #main").first()).toBeVisible();
    }
  });

  test("every local link resolves and every external link is well formed", async ({
    page,
    request,
  }) => {
    const hrefs = new Set<string>();
    for (const { path } of PAGES) {
      await page.goto(path);
      const found = await page.locator("a[href]").evaluateAll((anchors) =>
        anchors.map((anchor) => anchor.getAttribute("href") ?? ""),
      );
      found.filter(Boolean).forEach((href) => hrefs.add(href));
    }

    expect(hrefs.size).toBeGreaterThan(0);

    for (const href of hrefs) {
      if (href.startsWith("#")) {
        // In-page anchor: the target id must exist.
        await page.goto("/");
        await expect(page.locator(`[id="${href.slice(1)}"]`)).toHaveCount(1);
        continue;
      }
      if (href.startsWith("/")) {
        const response = await request.get(href);
        expect(response.status(), `local link ${href}`).toBe(200);
        continue;
      }
      // External: no fetch, but it has to be an absolute https URL.
      expect(() => new URL(href), `malformed href ${href}`).not.toThrow();
      expect(new URL(href).protocol, `insecure href ${href}`).toBe("https:");
    }
  });
});

test.describe("install surfaces", () => {
  test("all three products are visible on the hub", async ({ page }) => {
    await page.goto("/");

    const telegram = page.getByRole("article", { name: "Telegram Bot" });
    await expect(telegram).toBeVisible();
    await expect(
      telegram.getByRole("link", { name: `Open ${TELEGRAM_BOT_MENTION}` }),
    ).toHaveAttribute("href", TELEGRAM_BOT_URL);

    // The handle of a stranger must never be linked from the install hub.
    await expect(page.locator('a[href="https://t.me/SigiBot"]')).toHaveCount(0);

    const chrome = page.getByRole("article", { name: "Chrome Extension" });
    await expect(chrome).toBeVisible();
    await expect(
      chrome.getByRole("link", { name: /Download extension ZIP/ }),
    ).toHaveAttribute("href", "https://github.com/maziazi-labs/sigi/releases");
    await expect(chrome).toContainText("Load unpacked");

    const mcp = page.getByRole("article", { name: "MCP Server" });
    await expect(mcp).toBeVisible();
    await expect(mcp.locator("#mcp-command")).toHaveText("npx -y @sigi/mcp");
  });

  test("MCP copy button writes the command and reports Copied!", async ({ page }) => {
    await page.goto("/");

    const button = page.getByRole("button", { name: "Copy MCP command" });
    await expect(button).toHaveText("Copy");

    await button.click();

    await expect(button).toHaveText("Copied!");
    await expect(page.locator("#copy-status")).toHaveText("Copied!");
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("npx -y @sigi/mcp");

    // Reverts so the button can be used again.
    await expect(button).toHaveText("Copy", { timeout: 5_000 });
  });

  test("verdict preview switches state without a reload", async ({ page }) => {
    await page.goto("/");
    const tabs = page.getByRole("group", { name: "Preview a verdict state" });
    await expect(tabs).toBeVisible();
    await expect(page.locator("#verdict-state-safe, #verdict-safe")).toBeChecked();

    await page.locator('label[for="verdict-danger"]').click();
    await expect(page.locator("#verdict-danger")).toBeChecked();
  });
});

test.describe("keyboard and WCAG AA", () => {
  test("every interactive element is reachable by Tab with a visible focus ring", async ({
    page,
  }) => {
    for (const { path } of PAGES) {
      await page.goto(path);

      const reachable = new Set<string>();
      for (let step = 0; step < 40; step += 1) {
        await page.keyboard.press("Tab");
        const focused = await page.evaluate(() => {
          const node = document.activeElement as HTMLElement | null;
          if (!node || node === document.body) return null;
          const style = getComputedStyle(node);
          return {
            label:
              node.getAttribute("aria-label") ??
              node.textContent?.trim().slice(0, 40) ??
              node.tagName,
            ring:
              style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0
                ? true
                : style.boxShadow !== "none",
          };
        });
        if (!focused) break;
        reachable.add(focused.label);
        expect(focused.ring, `no focus indicator on ${path} for ${focused.label}`).toBe(true);
      }

      expect(reachable.size, `nothing focusable on ${path}`).toBeGreaterThan(2);
    }
  });

  test("interactive targets expose an accessible name", async ({ page }) => {
    for (const { path } of PAGES) {
      await page.goto(path);
      const unnamed = await page
        .locator("a[href], button, input, select, textarea")
        .evaluateAll((nodes) =>
          nodes
            .filter((node) => {
              const style = getComputedStyle(node);
              if (style.display === "none" || style.visibility === "hidden") return false;
              const labelledBy = node.getAttribute("aria-labelledby");
              const explicitLabel =
                node.id && document.querySelector(`label[for="${CSS.escape(node.id)}"]`);
              const candidates = [
                node.getAttribute("aria-label"),
                labelledBy ? document.getElementById(labelledBy)?.textContent : null,
                explicitLabel?.textContent,
                node.textContent,
                (node as HTMLInputElement).title,
                node.getAttribute("alt"),
              ];
              return !candidates.some((value) => (value ?? "").trim().length > 0);
            })
            .map((node) => node.outerHTML.slice(0, 80)),
        );
      expect(unnamed, `unnamed controls on ${path}`).toEqual([]);
    }
  });

  test("text and muted tokens clear WCAG AA contrast on the page background", async ({
    page,
  }) => {
    await page.goto("/");
    const tokens = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const pick = (name: string) => style.getPropertyValue(name).trim();
      return { bg: pick("--bg"), text: pick("--text"), muted: pick("--muted") };
    });

    // Resolve the tokens against the document so rgb() forms are comparable.
    const resolved = await page.evaluate((raw) => {
      const probe = document.createElement("span");
      document.body.appendChild(probe);
      const toRgb = (value: string) => {
        probe.style.color = value;
        return getComputedStyle(probe).color;
      };
      const out = {
        bg: toRgb(raw.bg),
        text: toRgb(raw.text),
        muted: toRgb(raw.muted),
      };
      probe.remove();
      return out;
    }, tokens);

    expect(contrast(resolved.text, resolved.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(resolved.muted, resolved.bg)).toBeGreaterThanOrEqual(4.5);
  });

  test("images carry alt text and headings descend without gaps", async ({ page }) => {
    for (const { path } of PAGES) {
      await page.goto(path);
      const missingAlt = await page
        .locator("img:not([alt])")
        .evaluateAll((nodes) => nodes.map((node) => node.outerHTML.slice(0, 80)));
      expect(missingAlt, `img without alt on ${path}`).toEqual([]);

      const levels = await page
        .locator("h1, h2, h3, h4, h5, h6")
        .evaluateAll((nodes) =>
          nodes
            .filter((node) => getComputedStyle(node).display !== "none")
            .map((node) => Number(node.tagName.slice(1))),
        );
      expect(levels[0], `page ${path} must start at h1`).toBe(1);
      for (let index = 1; index < levels.length; index += 1) {
        expect(
          levels[index] - levels[index - 1],
          `heading jump ${levels[index - 1]} -> ${levels[index]} on ${path}`,
        ).toBeLessThanOrEqual(1);
      }
    }
  });
});

test.describe("deployed preview parity", () => {
  // Set PREVIEW_URL to a Cloudflare Workers preview URL to compare against the
  // local build. Skipped locally and in CI unless the workflow supplies one.
  const preview = process.env.PREVIEW_URL;

  test.skip(!preview, "PREVIEW_URL not set");

  test("preview renders the same headings as the local build", async ({ page, request }) => {
    for (const { path } of PAGES) {
      const local = await request.get(path);
      const remote = await request.get(new URL(path, preview!).toString());
      expect(remote.status(), `preview ${path}`).toBe(200);

      await page.goto(path);
      const localHeadings = await page.locator("h1, h2").allTextContents();

      await page.goto(new URL(path, preview!).toString());
      const remoteHeadings = await page.locator("h1, h2").allTextContents();

      expect(remoteHeadings).toEqual(localHeadings);
      expect((await local.text()).length).toBeGreaterThan(0);
    }
  });
});
