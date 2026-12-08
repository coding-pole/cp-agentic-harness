import assert from 'node:assert/strict';
import { readFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { write } from './fixture.mjs';
import { test } from 'node:test';
import { createFixture, git } from './fixture.mjs';
import { launch, snapshot, temp } from './support.mjs';

const playwrightModule = process.env.WORKSPACE_PLAYWRIGHT_MODULE;

test('operator walkthrough in Chromium', { skip: !playwrightModule, timeout: 60_000 }, async t => {
  const { chromium } = await import(playwrightModule);
  const browser = await chromium.launch({ executablePath: process.env.WORKSPACE_CHROME });
  t.after(() => browser.close());
  const fixture = await createFixture(await temp(t));
  const before = await snapshot(fixture);
  const url = await launch(t, fixture.root);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const view = page.locator('main');
  const nav = page.getByRole('navigation', { name: 'Harness UI', exact: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const visible = locator => locator.first().waitFor({ state: 'visible', timeout: 5000 });

  if (process.env.WORKSPACE_REAL_ROOT && process.env.WORKSPACE_REAL_CHANGE) {
    const realUrl = await launch(t, process.env.WORKSPACE_REAL_ROOT);
    const id = encodeURIComponent(process.env.WORKSPACE_REAL_CHANGE);
    await page.goto(realUrl + '/#change/' + id);
    const real = await (await fetch(realUrl + '/api/changes/' + id)).json();
    await visible(view.getByRole('heading', { name: real.title, exact: true }));
    await visible(view.getByText(real.stage.replaceAll('-', ' '), { exact: true }));
  }

  await page.goto(url);
  await visible(view.getByRole('heading', { name: 'Needs attention' }));
  await visible(view.getByText('Which receipt format should we use?', { exact: false }));
  await visible(view.getByText('CI', { exact: true }));
  const delivery = view.locator('a[href="#change/delivery"]').first();
  await delivery.focus();
  await delivery.press('Enter');
  await visible(view.getByRole('heading', { name: 'Deliver cancellation notices' }));
  await visible(view.getByText(/Record the chosen receipt format/));
  await visible(view.locator('a[href="#change/foundation"]'));
  await visible(view.locator('a[href="#change/ci-wait"]'));
  await visible(view.getByText('Outside delivery team', { exact: false }));
  await page.reload();
  await visible(view.getByRole('heading', { name: 'Deliver cancellation notices' }));

  await view.getByRole('link', { name: 'Approved requirements', exact: true }).click();
  await visible(view.getByText(/AC-1.*See cancellation confirmation/));
  await page.goBack();
  await view.getByRole('link', { name: 'Plan', exact: true }).first().click();
  await visible(view.getByText(/AC-1.*ui-qa/));
  await page.goBack();
  const evidence = id => view.locator('article').filter({ has: page.getByRole('heading', { name: new RegExp(id) }) }).last();
  await visible(evidence('AC-1').getByText(/ui-qa/));
  await visible(evidence('AC-1').getByText(/passing|passed/i));
  await visible(evidence('AC-2').getByText(/stale/i));
  await visible(evidence('AC-3').getByText(/missing screenshot/i));
  await visible(evidence('AC-4').getByText(/missing/i));
  const screenshot = evidence('AC-1').locator('a[href*="confirmation.png"]');
  await screenshot.click();
  const image = view.getByRole('img');
  await visible(image);
  assert.ok(await image.evaluate(node => node.decode().then(() => node.naturalWidth)));
  await page.goBack();

  const failed = view.locator('details').filter({ hasText: /Receipt format verification failed/i });
  await failed.locator('summary').click();
  await visible(failed.getByText(/Receipt format verification failed/i));
  assert.equal(await view.locator('details summary').filter({ hasText: /P2/ }).count(), 2);
  await visible(view.getByText(git(fixture.worktree, 'rev-parse', 'HEAD').trim(), { exact: true }));

  await nav.getByRole('link', { name: 'Roadmap', exact: true }).click();
  await visible(view.getByText(/1 of 4 complete.*1 in progress/));
  await visible(view.getByText(/1 of 2 complete.*1 in progress/));
  await view.locator('a[href="#roadmap/ready"]').click();
  await visible(view.getByText(/1 of 4 complete.*1 in progress/));
  await visible(view.getByText('Cancelled orders list', { exact: true }));
  await view.getByText('Export cancellations', { exact: true }).waitFor({ state: 'hidden' });

  await nav.getByRole('link', { name: 'Documentation', exact: true }).click();
  await view.locator('a[href="#document/README.md"]').click();
  await visible(view.getByText(/<script>alert/));
  assert.equal(await view.locator('script').count(), 0);
  await page.goBack();
  await view.locator('a[href="#document/context%2Ffoundation%2Fprd.md"]').click();
  await visible(view.getByText(/Send a cancellation notice and a receipt/));
  await page.goto(url + '/#change/delivery');
  await view.locator('a[href="#document/context%2Fchanges%2Fdelivery%2Fhandoff%2Fprd.md"]').first().click();
  await visible(view.getByText(/Send one cancellation notice/));
  await view.getByRole('link', { name: /Compare/ }).first().click();
  await visible(view.getByText(/Send a cancellation notice and a receipt/));
  await page.goBack();
  await visible(view.getByText(/Send one cancellation notice/));
  await page.goto(url + '/#change/ci-wait');
  await visible(view.getByText(/approved.*unavailable|no approved/i));

  await page.goto(url + '/#change/delivery');
  await view.getByRole('link', { name: 'View file changes' }).click();
  await visible(view.getByText('new file.txt', { exact: true }));
  await visible(view.getByText('MM', { exact: true }));
  await view.getByRole('link', { name: 'Staged diff', exact: true }).click();
  await visible(view.getByText(/\+Staged delivery/));
  await view.getByRole('link', { name: 'Unstaged diff', exact: true }).click();
  await visible(view.getByText(/\+Unstaged delivery/));
  await page.reload();
  await visible(view.getByText(/\+Unstaged delivery/));
  const picker = view.getByRole('combobox', { name: /worktree/i });
  const primary = await picker.locator('option').filter({ hasText: /Primary checkout/ }).getAttribute('value');
  await picker.selectOption(primary);
  await visible(view.getByText(/No unstaged changes/));
  await page.goto(url + '/#change/ci-wait');
  await view.getByRole('link', { name: 'View file changes' }).click();
  await visible(view.getByText(/worktree is (unavailable|missing)|recorded worktree.*(unavailable|missing)/i));

  await page.goto(url + '/#changes');
  await visible(view.getByRole('link', { name: 'Deliver cancellation notices' }));
  await view.locator('a[href="#change/malformed"]').click();
  await visible(view.getByText(/could not read run.json/i));
  await page.goBack();
  await visible(view.getByRole('link', { name: 'Deliver cancellation notices' }));
  assert.deepEqual(errors, []);
  assert.deepEqual(await snapshot(fixture), before);

  // Auto-refresh: change a run on disk and expect the page to update without navigation.
  await page.goto(url + '/#change/delivery');
  const record = view.locator('details.record').first();
  await record.locator('summary').click();
  assert.equal(await record.evaluate(node => node.open), true);
  const runFile = join(fixture.root, 'context/changes/delivery/run.json');
  const run = JSON.parse(await readFile(runFile, 'utf8'));
  write(runFile, { ...run, title: 'Deliver cancellation notices (live)' });
  const later = new Date(Date.now() + 5000);
  await utimes(runFile, later, later);
  await view.getByRole('heading', { name: 'Deliver cancellation notices (live)' }).waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await view.locator('details.record').first().evaluate(node => node.open), true);
  assert.match(await page.locator('#live-status').innerText(), /^Live · updated \d+ s ago/);

  const empty = await temp(t);
  const emptyUrl = await launch(t, empty);
  await page.goto(emptyUrl + '/#changes');
  await visible(view.getByText(/No changes found/));
  await page.goto(emptyUrl + '/#roadmap');
  await visible(view.getByText(/No roadmap/));
  assert.equal(await view.locator('progress').count(), 0);
});
