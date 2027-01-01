import { expect, test, type Locator, type Page, type Route } from '@playwright/test';

const localhost = 'http://127.0.0.1:4173';
const desktopPrimaryIds = ['overview', 'workspace'];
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
    if (url.pathname === '/api/health') return route.fulfill({ json: { ok: true, status: 'worker-ready', layer: 'cloudflare-worker' } });
    if (url.pathname === '/api/app-state') return route.fulfill({ status: 401, json: { ok: false, code: 'AUTHENTICATION_REQUIRED' } });
    return route.fulfill({ status: 503, json: { ok: false } });
  });
});

const signInBeforeLoading = (page: Page) => page.addInitScript(() => {
  sessionStorage.setItem('glorifier_auth0_access_token', 'local-test-session');
  sessionStorage.setItem('glorifier_auth0_expires_at', String(Date.now() + 3_600_000));
  sessionStorage.setItem('glorifier_auth0_principal', JSON.stringify({ uid: 'local-user', email: null, displayName: 'Local user' }));
});

/** Answers only a request that carries the session, as the server does for an account's own records. */
const answerSignedIn = (page: Page, path: string, json: unknown) => page.route(`**${path}`, async route => {
  if (route.request().method() !== 'GET') return route.fallback();
  const signedIn = Boolean((await route.request().allHeaders()).authorization);
  return route.fulfill(signedIn ? { json } : { status: 401, json: { ok: false, code: 'AUTHENTICATION_REQUIRED' } });
});

const registeredConnection = {
  id: 'conn-1', provider: 'github', displayName: 'Local test connection', authType: 'oauth2', status: 'authorized',
  scopes: ['repo:read'], risk: 'medium', accountRef: null, expiresAt: null, lastVerifiedAt: null,
  requiresHumanApproval: true, metadata: {},
};

// Reads the solid colors the browser really paints, on the element itself or its parent.
const solidTextColors = (target: Locator, fill: 'self' | 'parent') => target.evaluate((element, fillFrom) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { colorSpace: 'srgb' });
  if (!context) throw new Error('Cannot measure text contrast: no sRGB canvas.');
  const srgb = (cssColor: string) => {
    if (!CSS.supports('color', cssColor)) throw new Error(`Unsupported color in contrast measurement: ${cssColor}`);
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = cssColor;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
    if (a !== 255) throw new Error(`Expected a solid color for this contrast sample: ${cssColor}`);
    return [r, g, b];
  };
  const filled = fillFrom === 'self' ? element : element.parentElement!;
  return {
    size: parseFloat(getComputedStyle(element).fontSize),
    opacity: getComputedStyle(element).opacity,
    fg: srgb(getComputedStyle(element).color),
    bg: srgb(getComputedStyle(filled).backgroundColor),
  };
}, fill);

const luminance = (rgb: number[]) => {
  const channels = rgb.map(n => {
    const x = n / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
};

const contrastRatio = (a: number[], b: number[]) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
};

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
      return {
        document: document.documentElement.scrollWidth,
        count: visible.length,
        bounds: visible.length > 0
          ? { left: Math.min(...visible.map(x => x.left)), right: Math.max(...visible.map(x => x.right)) }
          : null,
      };
    });
    expect(layout.document).toBeLessThanOrEqual(width);
    expect(layout.count, 'Expected to measure visible headings and controls').toBeGreaterThan(0);
    expect(layout.bounds?.left).toBeGreaterThanOrEqual(0);
    expect(layout.bounds?.right).toBeLessThanOrEqual(width);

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
    if (!mobile) {
      const directIds = await nav.locator(':scope > button[id^="tab-btn-"]').evaluateAll(nodes =>
        nodes.map(node => node.id.slice('tab-btn-'.length)));
      expect(directIds).toEqual(desktopPrimaryIds);
    }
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
  const colors = await solidTextColors(note, 'parent');
  expect(colors.size).toBeGreaterThanOrEqual(14);
  expect(contrastRatio(colors.fg, colors.bg)).toBeGreaterThanOrEqual(4.5);
  await expect(page.getByText('NOT VERIFIED — REPORT UNAVAILABLE')).toBeVisible();
  await expect(page.getByText('AI inference', { exact: true })).toBeVisible();
});

test('the main buttons of the AI Broker screen and its windows have readable text', async ({ page }) => {
  await page.goto('/');
  await page.locator('#nav-more').click();
  await page.locator('#tab-btn-broker').click();
  const expectReadable = async (id: string) => {
    const button = page.locator(id);
    await expect(button).toBeVisible();
    // The fill fades in, so wait for the color it settles on.
    await expect.poll(async () => {
      const colors = await solidTextColors(button, 'self');
      return colors.opacity === '1' ? contrastRatio(colors.fg, colors.bg) : 0;
    }).toBeGreaterThanOrEqual(4.5);
  };
  await expectReadable('#invite-all-ai-header-btn');
  await page.locator('#ai-policy-optimizer-btn').click();
  await expectReadable('#apply-optimized-policy-btn');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.locator('#invite-all-ai-header-btn').click();
  await expectReadable('#convene-council-btn');
  // Leave the request unanswered: the disabled button must still show its progress.
  await page.route('**/api/ai/registry', () => undefined);
  await page.locator('#convene-council-btn').click();
  await expect(page.locator('#convene-council-btn')).toBeDisabled();
  await expect(page.locator('#convene-council-btn')).toContainText('Requesting council responses');
  await expectReadable('#convene-council-btn');
});

test('the overview names the application server when that is what answers', async ({ page }) => {
  await page.route('**/api/health', route => route.fulfill({
    json: { ok: true, status: 'ok', uptimeSeconds: 60, database: 'ok' },
  }));
  await page.goto('/');
  await expect(page.getByText('Application server', { exact: true })).toBeVisible();
  await expect(page.getByText('The health endpoint also queried the database', { exact: false })).toBeVisible();
  await expect(page.getByText('The health endpoint says backend', { exact: false })).toHaveCount(0);
});

for (const width of [390, 1280]) {
  test(`leaving with the keyboard dismisses the open menu at ${width}px without stealing focus`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    const mobile = width === 390;
    const nav = page.getByRole('navigation', { name: mobile ? 'Mobile navigation' : 'Primary navigation' });
    const signIn = page.getByRole('button', { name: 'Sign in', exact: true });
    await expect(signIn).toBeVisible();
    const trigger = nav.getByRole('button', { name: mobile ? 'Menu' : 'Modules', exact: true });
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(nav.locator(mobile ? '[aria-controls="mobile-navigation"]' : '#nav-more')).toHaveAttribute('aria-expanded', 'true');
    // On desktop, go back through the two direct navigation buttons.
    for (let i = 0; i < (mobile ? 1 : 3); i++) await page.keyboard.press('Shift+Tab');
    await expect(signIn).toBeFocused();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Escape');
    await expect(signIn).toBeFocused();
  });
}

test('evidence scoping survives navigation on the homepage and workspace', async ({ page }) => {
  await page.goto('/');
  const notice = page.getByRole('complementary', { name: 'Evidence and sample-data notice' });
  const scope = /Account access, provider inference, asset custody, balances, payments, revenue, valuation, and external integrations are NOT VERIFIED/;
  await expect(notice).toContainText(scope);
  await expect(page.getByText('They do not certify every module or planned capability.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Open workspace' }).click();
  await expect(page.getByRole('heading', { name: 'One entry point for development tools' })).toBeVisible();
  await expect(notice).toContainText(scope);
});


test('workspace mission controls hide stale records when authorization is lost', async ({ page }) => {
  await signInBeforeLoading(page);
  let denied = false;
  await page.route('**/api/autopilot/missions', route => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (denied) return route.fulfill({ status: 403, json: { ok: false } });
    return route.fulfill({ json: { ok: true, control: { closeoutAvailable: false }, missions: [{
      id: 'mission-fixture', title: 'Private fixture mission', status: 'blocked', updatedAt: '2027-01-01T00:00:00.000Z',
    }] } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open workspace' }).click();
  const missions = page.getByRole('region', { name: 'Missions' });
  await expect(missions.getByText('Private fixture mission')).toBeVisible();
  await expect(missions.getByRole('button', { name: 'Ask for this mission' })).toBeVisible();
  denied = true;
  await missions.getByRole('button', { name: 'Refresh missions' }).click();
  await expect(missions.getByText('Private fixture mission')).toHaveCount(0);
  await expect(missions.getByRole('button', { name: 'Ask for this mission' })).toHaveCount(0);
});

test('reading the missions again keeps what the owner has typed', async ({ page }) => {
  await signInBeforeLoading(page);
  const list = { ok: true, control: { closeoutAvailable: true }, missions: [{
    id: 'mission-fixture', title: 'Fixture mission', status: 'reconciliation-required', updatedAt: '2027-01-01T00:00:00.000Z',
  }] };
  const held: Route[] = [];
  let hold = false;
  await page.route('**/api/autopilot/missions', async route => {
    if (route.request().method() !== 'GET') await route.fallback();
    else if (hold) held.push(route);
    else await route.fulfill({ json: list });
  });
  await page.route('**/api/autopilot/missions/mission-fixture/report', route => route.fulfill({ json: { ok: true, report: {
    missionId: 'mission-fixture', final: false, status: 'reconciliation-required', reportSha256: 'a'.repeat(64),
    endToEndComplete: false, outstanding: [], stages: [],
    record: { steps: [{ id: 'step-1', objective: 'Write the file', status: 'reconciliation-required' }] },
  } } }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Open workspace' }).click();
  const missions = page.getByRole('region', { name: 'Missions' });
  await missions.getByRole('button', { name: 'Open report for Fixture mission' }).click();
  const evidence = missions.getByLabel('Where you saw that for step step-1');
  const objective = missions.getByLabel('What should be done?');
  await evidence.fill('commit 1234');
  await objective.fill('The next mission');

  hold = true;
  for (const name of ['Refresh missions', 'Refresh report for Fixture mission']) {
    await missions.getByRole('button', { name }).click();
    // While the list is read again, everything stays in place and nothing can be sent.
    await expect.poll(() => held.length).toBe(1);
    await expect(missions.getByRole('button', { name: 'Refresh missions' })).toBeDisabled();
    await expect(missions.getByRole('button', { name: 'Ask for this mission' })).toBeDisabled();
    await expect(evidence).toHaveValue('commit 1234');
    await held.pop()?.fulfill({ json: list });
    await expect(missions.getByRole('button', { name: 'Refresh missions' })).toBeEnabled();
    await expect(evidence).toHaveValue('commit 1234');
    await expect(objective).toHaveValue('The next mission');
  }
});

test('the logo returns a scrolled visitor to the introduction', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 480 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open workspace' }).click();
  await expect(page.getByRole('heading', { name: 'One entry point for development tools' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 300));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  // Dispatch without Playwright auto-scrolling the logo back into the viewport first.
  await page.getByRole('button', { name: 'GLORIFIER overview' }).dispatchEvent('click');
  await expect(page.getByRole('heading', { name: 'Build AI workflows with clear approvals' })).toBeInViewport();
  await expect(page.getByRole('main')).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
});

test('the AI Broker windows can be closed with a named, full-size button on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.locator('[aria-controls="mobile-navigation"]').click();
  await page.locator('#mobile-tab-btn-broker').click();
  for (const opener of ['#ai-policy-optimizer-btn', '#invite-all-ai-header-btn']) {
    await page.locator(opener).click();
    const close = page.getByRole('dialog').getByRole('button', { name: 'Close window', exact: true });
    await expect(close).toBeVisible();
    const box = await close.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
    await close.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
});

test('the whole sign-in window can be reached on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await page.goto('/');
  const signIn = page.getByRole('button', { name: 'Sign in', exact: true });
  await signIn.click();
  const panel = page.getByRole('dialog', { name: 'Command Center Access' });
  const close = panel.getByRole('button', { name: 'Close sign-in panel' });
  // Drawn inside the header, the window began above the screen, where nobody can scroll to.
  await expect(close).toBeInViewport({ ratio: 1 });
  await expect(panel.getByRole('button', { name: 'Continue with Google', exact: true })).toBeInViewport({ ratio: 1 });
  const box = await close.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(44);
  expect(box?.height).toBeGreaterThanOrEqual(44);
  const forgot = panel.getByRole('button', { name: 'Forgot password?' });
  await forgot.scrollIntoViewIfNeeded();
  await expect(forgot).toBeInViewport({ ratio: 1 });
  await close.click();
  await expect(panel).toHaveCount(0);

  await signIn.click();
  await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(signIn).toBeFocused();
});

test('a policy change made while the provider list still loads is kept and saved', async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem('glorifier_auth0_access_token', 'local-test-session');
    sessionStorage.setItem('glorifier_auth0_expires_at', String(Date.now() + 3_600_000));
    sessionStorage.setItem('glorifier_auth0_principal', JSON.stringify({ uid: 'local-user', email: null, displayName: 'Local user' }));
  });
  let answerDiscovery = () => {};
  const discovery = new Promise<void>(resolve => { answerDiscovery = resolve; });
  const saved: Array<{ allowAdTargeting: boolean; aiModel?: string }> = [];
  await page.route('**/api/providers/discovery', async route => {
    await discovery;
    return route.fulfill({ status: 503, json: { ok: false } });
  });
  await page.route('**/api/app-state', async route => {
    if (route.request().method() === 'PUT') saved.push(route.request().postDataJSON().state.policy);
    return route.fulfill({ json: { ok: true, state: {} } });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await page.locator('[aria-controls="mobile-navigation"]').click();
  await page.locator('#mobile-tab-btn-broker').click();
  const adTargeting = page.getByRole('checkbox', { name: /^Targeted Behavioral Advertising/ });
  await adTargeting.check();
  await expect.poll(() => saved.at(-1)?.allowAdTargeting).toBe(true);

  const before = saved.length;
  answerDiscovery();
  await expect.poll(() => saved.length).toBeGreaterThan(before);
  expect(saved.at(-1)).toMatchObject({ allowAdTargeting: true, aiModel: 'auto' });
  await expect(adTargeting).toBeChecked();
});

test('an edit made before the saved policy arrived is added to it, and quick edits are saved in order', async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem('glorifier_auth0_access_token', 'local-test-session');
    sessionStorage.setItem('glorifier_auth0_expires_at', String(Date.now() + 3_600_000));
    sessionStorage.setItem('glorifier_auth0_principal', JSON.stringify({ uid: 'local-user', email: null, displayName: 'Local user' }));
  });
  const stored = {
    brokerMode: 'balanced-protective', minimumMonthlyFloorUsd: 40, allowAiModelPretraining: false, allowAdTargeting: false,
    allowAcademicResearch: true, allowInsuranceRiskProfiling: false, globalEpsilon: 0.2, autoNegotiateHighBids: false, aiModel: 'auto',
  };
  let answerRead = () => {};
  const read = new Promise<void>(resolve => { answerRead = resolve; });
  let answerFirstSave = () => {};
  const firstSave = new Promise<void>(resolve => { answerFirstSave = resolve; });
  const saved: Array<typeof stored> = [];
  await page.route('**/api/app-state', async route => {
    if (route.request().method() === 'PUT') {
      saved.push(route.request().postDataJSON().state.policy);
      if (saved.length === 1) await firstSave;
      return route.fulfill({ json: { ok: true, state: {} } });
    }
    await read;
    return route.fulfill({ json: { ok: true, state: { policy: stored } } });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await page.locator('[aria-controls="mobile-navigation"]').click();
  await page.locator('#mobile-tab-btn-broker').click();
  await page.getByRole('checkbox', { name: /^Targeted Behavioral Advertising/ }).check();
  expect(saved, 'a save now would replace the stored policy with defaults').toEqual([]);

  answerRead();
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0]).toMatchObject({ minimumMonthlyFloorUsd: 40, globalEpsilon: 0.2, allowAcademicResearch: true, allowAdTargeting: true });

  await page.getByRole('checkbox', { name: /^AI Model Pre-training/ }).check();
  await page.getByRole('checkbox', { name: /^Insurance \/ Credit Scoring/ }).check();
  expect(saved, 'the next save waits for the first one').toHaveLength(1);
  answerFirstSave();
  await expect.poll(() => saved.at(-1)?.allowInsuranceRiskProfiling).toBe(true);
  expect(saved.at(-1)).toMatchObject({ allowAiModelPretraining: true, allowAdTargeting: true, minimumMonthlyFloorUsd: 40 });

  // The next account must neither see this one's settings nor save them as its own.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /^AI Model Pre-training/ })).not.toBeChecked();
  await expect(page.getByText('$0/mo', { exact: true }).first()).toBeVisible();
});

test('signing out removes a one-time host token from the screen', async ({ page }) => {
  // Auth0 is the harder case: Firebase does not report the end of a session that it never had.
  await page.addInitScript(() => {
    sessionStorage.setItem('glorifier_auth0_access_token', 'local-test-session');
    sessionStorage.setItem('glorifier_auth0_expires_at', String(Date.now() + 3_600_000));
    sessionStorage.setItem('glorifier_auth0_principal', JSON.stringify({ uid: 'local-owner', email: null, displayName: 'Local owner' }));
  });
  const token = 'T'.repeat(43);
  await page.route('**/api/linux/runtimes**', async route => {
    if (!(await route.request().allHeaders()).authorization) return route.fulfill({ status: 401, json: { ok: false } });
    if (route.request().method() === 'GET') return route.fulfill({ json: { ok: true, runtimes: [] } });
    return route.fulfill({ status: 201, json: { ok: true, runtimeId: 'linux-123e4567-e89b-42d3-a456-426614174000', token } });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const signOut = page.getByRole('button', { name: 'Sign out' });
  await expect(signOut).toBeVisible();
  await page.locator('[aria-controls="mobile-navigation"]').click();
  await page.locator('#mobile-tab-btn-connections').click();
  const card = page.getByRole('region', { name: 'Linux hosts' });
  await card.getByLabel('Host name').fill('Phone test');
  await card.getByRole('button', { name: 'Enroll host' }).click();
  await expect(card.locator('pre')).toContainText(token);

  await signOut.click();
  await expect(card.getByText('Sign in as the owner to manage Linux hosts.')).toBeVisible();
  await expect(page.getByText(token)).toHaveCount(0);
});

test('the owner can enroll, check and revoke a Linux host on a phone', async ({ page }) => {
  const id = 'linux-123e4567-e89b-42d3-a456-426614174000';
  const token = 'T'.repeat(43);
  const host = { id, displayName: 'Phone test', status: 'authorized', architecture: 'x86_64', lastVerifiedAt: null as string | null };
  const task = { id: 'linux-task-1', action: 'memory.info', status: 'approved', expires_at: new Date(Date.now() + 120_000).toISOString() };
  const sent: string[] = [];
  let enrolled = false;
  let tasks: object[] = [];
  await page.route('**/api/linux/runtimes**', async route => {
    const path = new URL(route.request().url()).pathname.replace('/api/linux/runtimes', '');
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: path ? { ok: true, tasks } : { ok: true, runtimes: enrolled ? [host] : [] } });
    }
    sent.push(`${path} ${route.request().postData()}`);
    if (path === '/enroll') {
      enrolled = true;
      return route.fulfill({ status: 201, json: { ok: true, runtimeId: id, token } });
    }
    if (path === `/${id}/tasks`) tasks = [task];
    if (path === `/${id}/revoke`) host.status = 'revoked';
    return route.fulfill({ status: 202, json: { ok: true } });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.locator('[aria-controls="mobile-navigation"]').click();
  await page.locator('#mobile-tab-btn-connections').click();
  const card = page.getByRole('region', { name: 'Linux hosts' });
  await expect(card.getByText('No Linux host is enrolled.')).toBeVisible();

  await card.getByLabel('Host name').fill('Phone test');
  await card.getByRole('button', { name: 'Enroll host' }).click();
  await expect(card.locator('pre')).toHaveText(
    `GLORIFIER_API_ORIGIN=${localhost}\nGLORIFIER_LINUX_RUNTIME_ID=${id}\nGLORIFIER_LINUX_AGENT_TOKEN=${token}`,
  );
  await expect(card.getByText('Host enrolled.')).toBeVisible();
  // A browser without a clipboard must say so instead of doing nothing.
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }));
  await card.getByRole('button', { name: 'Copy lines' }).click();
  await expect(card.getByText('Copying is blocked here.')).toBeVisible();
  await card.getByRole('button', { name: 'I saved them, hide' }).click();
  await expect(page.getByText(token)).toHaveCount(0);

  const entry = card.getByRole('article', { name: 'Phone test' });
  await expect(entry).toContainText('waiting for its first heartbeat');
  await expect(entry.getByRole('button', { name: /^Run / })).toHaveCount(0);

  Object.assign(host, { status: 'online', lastVerifiedAt: new Date().toISOString() });
  await card.getByRole('button', { name: 'Refresh hosts' }).click();
  await expect(entry).toContainText('Online');
  await entry.getByRole('button', { name: 'Run memory.info' }).click();
  await expect(entry).toContainText('the host has not picked it up yet');
  tasks = [{ ...task, status: 'succeeded', completed_at: '2026-12-27T10:00:20Z', result: { totalKb: 2048 }, result_sha256: 'ab12' }];
  await entry.getByRole('button', { name: 'Results' }).click();
  await expect(entry).toContainText('totalKb: 2048');

  // One press must not cut a host off.
  await entry.getByRole('button', { name: 'Revoke' }).click();
  expect(sent.some(request => request.includes('/revoke'))).toBe(false);
  await entry.getByRole('button', { name: 'Press again to revoke' }).click();
  await expect(entry).toContainText('Revoked');
  await expect(entry.getByRole('button', { name: /revoke/i })).toHaveCount(0);
  expect(sent).toEqual([
    '/enroll {"displayName":"Phone test","architecture":"x86_64"}',
    `/${id}/tasks {"action":"memory.info"}`,
    `/${id}/revoke {}`,
  ]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('the overview asks for the app state as a visitor, also when an account is signed in', async ({ page }) => {
  await signInBeforeLoading(page);
  await answerSignedIn(page, '/api/app-state', { ok: true, state: {} });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  const refresh = page.getByRole('button', { name: 'Refresh evidence' });
  await expect(refresh, 'the first check, made before the sign-in code had loaded, is over').toBeEnabled();
  const answer = page.waitForResponse(response => new URL(response.url()).pathname === '/api/app-state');
  await refresh.click();
  expect((await answer).status(), 'an answer to the account would look like an open door').toBe(401);
  const card = page.getByText('Unauthenticated app-state boundary', { exact: true }).locator('..');
  await expect(card.getByText('PROTECTED', { exact: true })).toBeVisible();
  const statuses = await page.evaluate(async () => {
    const asVisitor = await fetch(new Request('/api/app-state', { credentials: 'omit' }));
    const asAccount = await fetch(new Request('/api/app-state'));
    return [asVisitor.status, asAccount.status];
  });
  expect(statuses, 'a Request object says it the same way').toEqual([401, 200]);
});

test('an open screen shows an account its records once it signs in, and keeps none after it signs out', async ({ page }) => {
  await signInBeforeLoading(page);
  await answerSignedIn(page, '/api/connections', { ok: true, connections: [registeredConnection] });
  // The page finds the session only with the sign-in code. Until that arrives, it is a visitor's page.
  let releaseSignIn = () => {};
  const signInCode = new Promise<void>(resolve => { releaseSignIn = resolve; });
  let held = 0;
  await page.route(/\/assets\/firebase[^/]*\.js$/, async route => {
    held += 1;
    await signInCode;
    return route.fallback();
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.locator('#nav-more').click();
  await page.locator('#tab-btn-connections').click();
  const visitorText = page.getByText('Sign in to see the registered connections.', { exact: true });
  const record = page.getByText(registeredConnection.displayName, { exact: true });
  await expect(visitorText).toBeVisible();
  expect(held, 'the build must still put the sign-in code in a file of its own').toBeGreaterThan(0);

  releaseSignIn();
  await expect(record).toBeVisible();
  await expect(visitorText).toHaveCount(0);

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(visitorText).toBeVisible();
  await expect(record).toHaveCount(0);
});

test('every screen opens for a signed-in account on a phone, inside the page and with named controls', async ({ page }) => {
  test.setTimeout(90_000);
  const failures: string[] = [];
  let screen = 'start';
  page.on('pageerror', error => failures.push(`${screen}: ${error.message}`));
  await signInBeforeLoading(page);
  await answerSignedIn(page, '/api/app-state', { ok: true, state: {
    grants: [{
      id: 'local-grant', dataPointName: 'Reading list', category: 'browsing', sharedFields: ['title'], recipientOrg: 'Local test lab',
      recipientCategory: 'Research', purpose: 'Local test', protectionTech: 'Differential Privacy', epsilonLevel: 0.3,
      compensationModel: 'per_query', rateDescription: 'Not agreed', grantedAt: '2026-12-01T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z',
      ttlHoursRemaining: 24, status: 'active', verifiableToken: 'local', totalQueriesServed: 0, revenueAccruedUsd: 0,
    }],
    footprints: [{
      id: 'local-footprint', name: 'Reading list', category: 'browsing', platform: 'Local test', iconName: 'Globe', dataPointsMonthly: 0,
      marketMonthlyValueUsd: 0, userMonthlyCompUsd: 0, isMonetized: false, privacyTier: 'differential-privacy', privacyEpsilon: 0.3,
      status: 'configured-not-verified', lastSync: 'Never', description: 'Local test record', leakRiskScore: 0, samples: [],
    }],
  } });
  await answerSignedIn(page, '/api/connections', { ok: true, connections: [registeredConnection] });
  await answerSignedIn(page, '/api/agents/registry', { ok: true, agents: [{
    id: 'local-agent', name: 'Local test agent', provider: 'glorifier', role: 'research', protocol: 'GLORIFIER-A2A-v1',
    capabilities: ['research', 'evidence-review'], status: 'discovered', risk: 'low', scopes: ['public:read'],
    requiresHumanApproval: true, connectionId: 'conn-1', lastVerifiedAt: null, metadata: {},
  }] });
  await answerSignedIn(page, '/api/governance/geas/architecture', { ok: true, model: {
    patterns: [{ id: 'p1', title: 'Evidence first', domain: 'governance', pattern: 'Observe before acting', evidenceUrl: 'https://example.com/evidence' }],
    controls: [{ id: 'c1' }],
  }, latestScan: {
    completedAt: '2026-12-01T00:00:00.000Z', sources: [{ sourceId: 's1', ok: true }],
    drift: [{ id: 'd1', controlId: 'c1', recommendation: 'Collect evidence', status: 'unknown', severity: 'low' }],
  } });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  for (const id of moduleIds) {
    screen = id;
    await page.locator('[aria-controls="mobile-navigation"]').click();
    await page.locator(`#mobile-tab-btn-${id}`).click();
    await expect(page.locator(`#mobile-tab-btn-${id}`)).toHaveAttribute('aria-current', 'page');
    await expect(page.getByText('Loading module…', { exact: false })).toHaveCount(0);
    const problems = await page.locator('main').evaluate(async main => {
      // The answers are local, so what a screen reads is on it well within this pause.
      await new Promise(resolve => { setTimeout(resolve, 300); });
      const found: string[] = [];
      if (main.textContent?.includes('This module is unavailable')) found.push('failed to render');
      const describe = (element: Element) => `<${element.tagName.toLowerCase()} class="${(element.getAttribute('class') ?? '').slice(0, 80)}">`;
      // The page hides what runs past its right edge, so its own width says nothing. Lists that scroll sideways are fine.
      const viewport = document.documentElement.clientWidth;
      const scrollsInside = (element: Element) => {
        for (let up = element.parentElement; up && up !== main; up = up.parentElement) {
          if (getComputedStyle(up).overflowX !== 'visible') return true;
        }
        return false;
      };
      const cutOff = [...main.querySelectorAll('*')].filter(element => {
        const { width, right } = element.getBoundingClientRect();
        return width > 0 && right > viewport + 1 && !scrollsInside(element);
      });
      if (cutOff.length) found.push(`is cut off at the right edge: ${cutOff.slice(0, 3).map(describe).join(' ')}`);
      for (const control of main.querySelectorAll<HTMLElement>('button, a[href], input:not([type="hidden"]), select, textarea')) {
        if (!control.getClientRects().length) continue;
        if (control.tagName === 'BUTTON' && control.getBoundingClientRect().height < 44) found.push(`has a button under 44px high: ${describe(control)}`);
        const labels = (control as HTMLInputElement).labels;
        const name = [control.getAttribute('aria-label'), control.getAttribute('aria-labelledby'), control.title,
          control.tagName === 'SELECT' ? null : control.textContent, control.getAttribute('placeholder'), control.querySelector('img')?.alt, ...[...labels ?? []].map(label => label.textContent)];
        if (!name.some(text => text?.trim())) found.push(`has a control without a name: ${describe(control)}`);
      }
      return found;
    });
    failures.push(...problems.map(problem => `${id}: ${problem}`));
  }
  expect(failures).toEqual([]);
});

test('the compliance question and submit button fit together on small phones', async ({page}) => {
  await signInBeforeLoading(page);
  await page.setViewportSize({width:320, height:720});
  await page.goto('/');
  await page.locator('[aria-controls="mobile-navigation"]').click();
  await page.locator('#mobile-tab-btn-compliance').click();
  const question = page.getByRole('textbox', { name: 'Question for the Compliance Scientist' });
  const consult = page.getByRole('button', {name:'Consult', exact:true});
  await question.fill('How is this record classified?');
  await expect(consult).toBeEnabled();
  for (const control of [question, consult]) {
    const box = await control.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }
});
