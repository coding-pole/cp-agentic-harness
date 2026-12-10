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
  await visible(view.locator('a[href="#ticket/files%3AMVP-002"]'));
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

  // Product -> document, with its history.
  await nav.getByRole('link', { name: 'Product', exact: true }).click();
  await visible(view.getByRole('heading', { name: 'Product', exact: true }));
  await visible(view.getByText('changed since accepted', { exact: true }));
  await visible(view.getByText(/1 warning/));
  await visible(view.getByText('Does r2 also refund partially cancelled orders?'));
  await view.locator('a[href="#document/context%2Fproduct%2Fprd.md"]').first().click();
  await visible(view.getByRole('heading', { name: 'Order Desk: product vision' }));
  await visible(view.getByRole('heading', { name: 'Vision', exact: true }));
  await visible(view.getByText('Non-goals narrowed'));
  assert.equal(await view.locator('script').count(), 0);
  await page.goBack();

  // Releases -> epic -> ticket -> run, and back to the ticket.
  await nav.getByRole('link', { name: 'Releases', exact: true }).click();
  await view.locator('a[href="#release/mvp"]').first().click();
  await visible(view.getByRole('heading', { name: 'E-1 · Cancel unpaid orders' }));
  await visible(view.getByRole('heading', { name: 'E-2 · Notify customers' }));
  await visible(view.getByText(/1 of 8 done · 1 in progress · 1 in review/).first());
  await visible(view.getByText('Eligible now').first());
  await view.locator('a[href="#ticket/files%3AMVP-002"]').first().click();
  await visible(view.getByRole('heading', { name: 'Deliver cancellation notices' }));
  await visible(view.locator('a[href="#release/mvp"]'));
  await view.locator('a[href="#change/delivery"]').click();
  await visible(view.getByRole('heading', { name: 'Deliver cancellation notices' }));
  await visible(view.getByText('Receipt delivery format needs a decision'));
  await view.locator('a[href="#ticket/files%3AMVP-002"]').first().click();
  await visible(view.getByRole('heading', { name: 'Runs' }));

  // Backlog filters.
  await nav.getByRole('link', { name: 'Backlog', exact: true }).click();
  const row = title => view.getByRole('link', { name: title, exact: true });
  await visible(row('Cancelled orders list'));
  await view.getByRole('link', { name: /^Blocked/ }).click();
  await visible(row('Cancelled orders list'));
  await row('Cancel action on an unpaid order').waitFor({ state: 'hidden' });
  await view.getByRole('link', { name: /^Changed since ready/ }).click();
  await visible(row('Filter cancellations by reason'));
  await row('Cancelled orders list').waitFor({ state: 'hidden' });
  await view.getByRole('link', { name: /^Draft/ }).click();
  await visible(row('Export cancellations'));
  await view.getByRole('link', { name: /^Ready/ }).click();
  await visible(row('Confirm before cancelling'));
  await row('Export cancellations').waitFor({ state: 'hidden' });
  await view.getByRole('link', { name: /^In progress/ }).click();
  await visible(row('Deliver cancellation notices'));
  await view.getByRole('link', { name: /^In review/ }).click();
  await visible(row('Receipt page for a cancelled order'));
  await view.getByRole('link', { name: /^Eligible now/ }).click();
  await visible(row('Confirm before cancelling'));
  await row('Cancelled orders list').waitFor({ state: 'hidden' });
  await view.getByRole('link', { name: 'Run delivery' }).waitFor({ state: 'detached' }).catch(() => {});
  await view.getByRole('link', { name: /^All/ }).click();
  await visible(view.getByRole('link', { name: 'Run delivery' }));

  // Change evidence still opens by its catalog id.
  await page.goto(url + '/#change/delivery');
  await view.locator('a[href="#document/context%2Fchanges%2Fdelivery%2Fhandoff%2Fdocs%2Fproduct%2Fprd.md"]').first().click();
  await visible(view.getByText(/small shops handle their customers/));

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
  await page.goto(emptyUrl + '/#releases');
  await visible(view.getByText(/No releases yet/));
  await page.goto(emptyUrl + '/#backlog');
  await visible(view.getByText(/The backlog is empty/));
  await page.goto(emptyUrl + '/#docs');
  await visible(view.getByText(/No product documents yet/));
  assert.equal(await view.locator('progress').count(), 0);
});
