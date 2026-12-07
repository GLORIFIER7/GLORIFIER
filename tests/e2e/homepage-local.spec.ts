import { expect, test } from '@playwright/test';

const localhost = 'http://127.0.0.1:4173';
const moduleIds = [
  'overview', 'workspace', 'business_intelligence', 'geas_architecture', 'autonomous_core', 'ai_ceo',
  'integrations', 'agent_network', 'token_branding', 'discovery', 'sentinel', 'connections', 'mobile',
  'scientists', 'agent_miner', 'compliance', 'control', 'footprints', 'broker',
].sort();

test.use({ baseURL: localhost, reducedMotion: 'reduce', serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
  // This suite targets a local Vite build and never contacts production services.
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === 'https://api.github.com' && route.request().method() === 'GET') {
      return route.fulfill({ json: url.pathname.endsWith('/pulls') ? [] : {
        default_branch: 'main', open_issues_count: 2,
      } });
    }
    if (url.origin !== localhost || route.request().method() !== 'GET') return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (url.pathname === '/api/health') return route.fulfill({ json: { ok: true } });
    if (url.pathname === '/api/app-state') return route.fulfill({ status: 401, json: { ok: false, code: 'AUTHENTICATION_REQUIRED' } });
    return route.fulfill({ status: 503, json: { ok: false } });
  });
});

for (const width of [320, 390, 768, 1280]) {
  test(`homepage stays readable and actionable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Build AI workflows with clear approvals');
    await expect(page.getByRole('img', { name: /official circular logo/i })).toBeVisible();
    const evidenceButton = page.getByRole('button', { name: 'See what’s live' });
    const workspaceButton = page.getByRole('button', { name: 'Open workspace' });
    await expect(evidenceButton).toBeInViewport();
    await expect(workspaceButton).toBeInViewport();
    for (const control of [evidenceButton, workspaceButton]) {
      expect((await control.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    await expect(page.getByText('No counts are displayed', { exact: false })).toBeVisible();
    await expect(page.getByText('PROTECTED', { exact: true })).toBeVisible();

    const layout = await page.evaluate(() => {
      const visible = [...document.querySelectorAll('header button, main button, main h1, main h2, main code')]
        .map(node => node.getBoundingClientRect()).filter(box => box.width > 0);
      return { document: document.documentElement.scrollWidth, left: Math.min(...visible.map(x => x.left)),
        right: Math.max(...visible.map(x => x.right)) };
    });
    expect(layout.document).toBeLessThanOrEqual(width);
    expect(layout.left).toBeGreaterThanOrEqual(0);
    expect(layout.right).toBeLessThanOrEqual(width);

    await evidenceButton.focus();
    await page.keyboard.press('Enter');
    const evidence = page.getByRole('heading', { name: 'GLORIFIER production evidence' });
    await expect(evidence).toBeFocused();
    await expect(evidence).toBeInViewport();
    const top = (await evidence.boundingBox())?.y ?? 0;
    const headerBottom = await page.locator('header').evaluate(e => e.getBoundingClientRect().bottom);
    expect(top).toBeGreaterThan(headerBottom);

    await workspaceButton.click();
    await expect(page.getByRole('heading', { name: 'One entry point for development tools' })).toBeVisible();
    await expect(page.getByRole('main')).toBeFocused();
  });
}

for (const width of [390, 1280]) {
  test(`module disclosure works from the keyboard at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    const mobile = width === 390;
    const nav = page.getByRole('navigation', { name: mobile ? 'Mobile navigation' : 'Primary navigation' });
    const trigger = nav.locator(mobile ? '[aria-controls="mobile-navigation"]' : '#nav-more');
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(nav.getByRole('group', { name: 'Workspace tools' })).toBeVisible();
    await expect(nav.getByRole('group', { name: 'Labs and designs' })).toBeVisible();
    const prefix = mobile ? 'mobile-tab-btn-' : 'tab-btn-';
    const ids = await nav.locator(`button[id^="${prefix}"]`).evaluateAll((nodes, value) =>
      nodes.map(node => node.id.slice(value.length)).sort(), prefix);
    expect(ids).toEqual(moduleIds);
    const dup = await page.locator('[id^="tab-btn-"], [id^="mobile-tab-btn-"]').evaluateAll(nodes =>
      nodes.length - new Set(nodes.map(node => node.id)).size);
    expect(dup).toBe(0);
    await page.keyboard.press('Tab');
    await expect(nav.locator('#' + prefix + (mobile ? 'overview' : 'integrations'))).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toBeFocused();
    await expect(nav.getByRole('group', { name: 'Workspace tools' })).not.toBeVisible();
  });
}

test('evidence notes meet minimum size and contrast without inferring availability', async ({ page }) => {
  await page.goto('/');
  const note = page.getByText('The health endpoint says backend', { exact: false });
  await expect(note).toBeVisible();
  const colors = await note.evaluate(element => ({
    size: parseFloat(getComputedStyle(element).fontSize),
    fg: getComputedStyle(element).color,
    bg: getComputedStyle(element.parentElement!).backgroundColor,
  }));
  const luminance = (rgb: string) => {
    const channels = rgb.match(/\d+/g)!.slice(0, 3).map(n => {
      const x = Number(n) / 255;
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  expect(colors.size).toBeGreaterThanOrEqual(14);
  expect((luminance(colors.fg) + 0.05) / (luminance(colors.bg) + 0.05)).toBeGreaterThanOrEqual(4.5);
  await expect(page.getByText('NOT VERIFIED — REPORT UNAVAILABLE')).toBeVisible();
  await expect(page.getByText('AI inference', { exact: true })).toBeVisible();
});
