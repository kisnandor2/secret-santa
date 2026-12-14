// Browser end-to-end tests — see plan-impl.md §11.5
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { startTestServer } from '../helpers/server.js';

const XSS_NAME = '<img src=x onerror=window.__xss=1>';
const DAY = 86_400_000;
let server;
let browser;
let dbDir;
const contexts = [];

async function launch() {
  try {
    return await chromium.launch({ headless: true });
  } catch (e) {
    // Playwright's bundled Chromium may be unavailable (e.g. download blocked); use system Chrome.
    try {
      return await chromium.launch({ headless: true, channel: 'chrome' });
    } catch {
      throw e;
    }
  }
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-e2e-'));
  server = await startTestServer({ MAX_SESSIONS: 1000, DB_PATH: path.join(dbDir, 'sessions.db') });
  browser = await launch();
});

afterEach(async () => {
  while (contexts.length) await contexts.pop().close().catch(() => {});
});

after(async () => {
  await browser?.close();
  await server?.close();
  if (dbDir) fs.rmSync(dbDir, { recursive: true, force: true });
});

/** New isolated context + page, with error collection. */
async function newPerson(label) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(`[${label}] pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (/favicon/i.test(m.text()) || /favicon/i.test(m.location()?.url || '')) return;
    errors.push(`[${label}] console.error: ${m.text()}`);
  });
  page.on('requestfailed', (r) => {
    if (/favicon/i.test(r.url())) return;
    errors.push(`[${label}] requestfailed: ${r.url()}`);
  });
  return { label, context, page, errors };
}

// the open <dialog>: the page keeps several, only one is showing at a time
const openDialog = (page) => page.locator('dialog[open]');

async function hostCreate(host, { participate = true, name = 'Hosty', fact = 'I love tinsel', eventName = null } = {}) {
  const { page } = host;
  await page.goto(server.base + '/');
  await page.getByRole('button', { name: 'I am the HOST' }).click();
  if (eventName) await page.locator('#hc-event').fill(eventName);
  if (participate) {
    await page.locator('#hc-name').fill(name);
    await page.locator('#hc-fact').fill(fact);
  } else {
    await page.locator('#hc-skip').check();
  }
  await page.getByRole('button', { name: 'Create session' }).click();
  const codeEl = page.locator('.view-host .code');
  await codeEl.waitFor();
  const code = (await codeEl.textContent()).trim();
  assert.match(code, /^[A-Z]+-\d+$/);
  assert.equal(await page.locator('.share-link').inputValue(), `${server.base}/?s=${code}`, 'visible join link');
  return code;
}

async function join(person, code, name, fact) {
  const { page } = person;
  await page.goto(`${server.base}/?s=${encodeURIComponent(code)}`);
  assert.equal(await page.locator('#jn-code').inputValue(), code, 'join form prefilled with code');
  await page.locator('#jn-name').fill(name);
  await page.locator('#jn-fact').fill(fact);
  await page.getByRole('button', { name: 'Join', exact: true }).click();
  await page.locator('.view-waiting').waitFor();
  assert.ok((await page.locator('.view-waiting').textContent()).includes('Waiting for the host'));
}

/** Draw with the deadline the dialog suggests, or `deadline` (a local "YYYY-MM-DDTHH:mm"). */
async function hostDraw(host, expectedCount, { deadline = null } = {}) {
  const { page } = host;
  await page.getByText(`${expectedCount} people joined`).waitFor();
  const drawBtn = page.getByRole('button', { name: 'Draw!', exact: true });
  await page.waitForFunction(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent === 'Draw!');
    return b && !b.disabled;
  });
  await drawBtn.click();
  const dlg = openDialog(page);
  await dlg.getByText(`Draw for ${expectedCount} people?`).waitFor();
  assert.notEqual(await dlg.locator('#dl-when').inputValue(), '', 'a deadline is suggested');
  if (deadline) await dlg.locator('#dl-when').fill(deadline);
  await dlg.getByRole('button', { name: 'Draw', exact: true }).click();
  await page.getByText('Draw complete').waitFor();
}

/** Tap the match box on the participant view; returns the assigned name. */
async function openMatch(person) {
  const { page } = person;
  const box = page.locator('.view-participant .gift');
  await box.waitFor();
  assert.equal(await page.locator('.view-participant .reveal-result').isVisible(), false, 'box starts closed');
  await box.click({ force: true }); // the box wobbles forever, so Playwright never sees it as "stable"
  const nameEl = page.locator('.view-participant .reveal-name');
  await nameEl.waitFor({ state: 'visible' });
  // confetti (vendored global) draws onto a canvas it appends to <body>
  await page.locator('body > canvas').first().waitFor({ state: 'attached', timeout: 3000 });
  return nameEl.textContent();
}

async function revealHost(host) {
  const { page } = host;
  const nameEl = page.locator('.view-host .reveal-name');
  assert.equal(await nameEl.count(), 0, 'match not in DOM before reveal');
  assert.equal(await page.getByText('You are the Secret Gifter for').count(), 0);
  await page.getByRole('button', { name: 'Reveal my match' }).click();
  await nameEl.waitFor({ state: 'visible' });
  return nameEl.textContent();
}

async function writeGift(page, text) {
  await page.locator('#gift-text').fill(text);
  await page.getByRole('button', { name: 'Save gift' }).click();
  await page.getByText('Saved. You can change it until the presents are opened.').waitFor();
}

/** Wait for the gift dialog to show its text, then close it with a click outside. */
async function readDialog(page) {
  const paper = openDialog(page).locator('.paper');
  await paper.waitFor({ state: 'visible' });
  const text = await paper.textContent();
  await page.mouse.click(3, 3);
  await openDialog(page).waitFor({ state: 'detached' });
  return text;
}

async function assertClean(people) {
  for (const p of people) {
    assert.equal(await p.page.evaluate(() => window.__xss), undefined, `${p.label}: window.__xss undefined`);
    assert.deepEqual(p.errors, [], `${p.label}: no page/console errors`);
  }
}

async function endSession(host) {
  await host.page.getByRole('button', { name: 'End session' }).click();
  const dlg = openDialog(host.page);
  await dlg.getByRole('button', { name: 'End session', exact: true }).click();
  await host.page.getByText('The host ended the session.').waitFor();
}

test('full flow: host + 3 participants, XSS name, draw, match, reload', { timeout: 60000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2'), await newPerson('p3')];
  const everyone = [host, ...people];
  const names = ['Hosty', 'Alice', XSS_NAME, 'Carol'];

  const code = await hostCreate(host, { name: names[0] });
  await join(people[0], code, names[1], 'Fact about Alice');
  await join(people[1], code, names[2], 'Fact about the sneaky one');
  await join(people[2], code, names[3], 'Fact about Carol');

  // host list: 4 cards, the XSS name as literal text, no <img>
  const cards = host.page.locator('.view-host .cards .card');
  await host.page.getByText('4 people joined').waitFor();
  assert.equal(await cards.count(), 4);
  const cardNames = await host.page.locator('.cards .card-name').allTextContents();
  assert.deepEqual([...cardNames].sort(), [...names].sort());
  assert.equal(await host.page.locator('img').count(), 0);

  await hostDraw(host, 4);

  const assigned = {};
  for (let i = 0; i < 3; i++) assigned[names[i + 1]] = await openMatch(people[i]);
  assigned[names[0]] = await revealHost(host);

  // one loop, everyone assigned exactly once, nobody gets themselves
  for (const n of names) assert.notEqual(assigned[n], n, `${n} got themselves`);
  assert.deepEqual(Object.values(assigned).sort(), [...names].sort(), 'each person assigned exactly once');
  let cur = names[0];
  const seen = new Set();
  while (!seen.has(cur)) { seen.add(cur); cur = assigned[cur]; }
  assert.equal(cur, names[0], 'cycle returns to the start');
  assert.equal(seen.size, 4, 'single loop covers everyone');

  // a reload keeps the assignment
  await people[0].page.reload();
  assert.equal(await openMatch(people[0]), assigned[names[1]]);

  await host.page.reload();
  await host.page.locator('.view-host').waitFor();
  assert.equal(await host.page.locator('.cards .card').count(), 4);
  assert.equal(await host.page.locator('.cards img').count(), 0);

  await assertClean(everyone);
});

test('gift stages: write, all in, open one by one, deliver, each opens their own', { timeout: 120000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2'), await newPerson('p3')];
  const names = ['Ann', 'Ben', 'Cy'];

  const code = await hostCreate(host, { participate: false, eventName: 'Office party' });
  assert.equal(await host.page.locator('h1').textContent(), 'Office party');
  for (let i = 0; i < 3; i++) await join(people[i], code, names[i], `fact ${i}`);
  await hostDraw(host, 3);

  // the board: wrapped boxes as gifts come in, and how many are still missing
  await host.page.getByText('3 more gifts expected').waitFor();
  assert.equal(await host.page.getByRole('button', { name: 'Open presents' }).isDisabled(), true);

  const matchOf = {};
  for (let i = 0; i < 3; i++) {
    const { page } = people[i];
    matchOf[names[i]] = await openMatch(people[i]);
    await page.getByText(/^Due /).waitFor();
    await writeGift(page, `A poem for ${matchOf[names[i]]}\nwith a second line`);
    // a participant never sees other people's gifts, wrapped or not
    assert.equal(await page.locator('.board').count(), 0);
    assert.equal(await page.locator('.counter').count(), 0);
  }
  await host.page.getByText('All in').waitFor();
  assert.equal(await host.page.locator('.board .present').count(), 3);
  assert.equal(await host.page.locator('.board .present.opened').count(), 0);

  // a giver can still change their gift, and sees the saved text after a reload
  await people[0].page.reload();
  await openMatch(people[0]);
  assert.equal(await people[0].page.locator('#gift-text').inputValue(), `A poem for ${matchOf.Ann}\nwith a second line`);

  await host.page.getByRole('button', { name: 'Open presents' }).click();
  await openDialog(host.page).getByRole('button', { name: 'Open presents' }).click();
  await host.page.getByText('3 still wrapped').waitFor();
  for (const p of people) await p.page.getByText('The host is opening the presents').waitFor();

  // the host unwraps them one by one; each shows its gift in the dialog
  const unwrapped = [];
  for (let left = 3; left > 0; left--) {
    await host.page.locator('.board button.present:not(.opened)').first().click();
    unwrapped.push(await readDialog(host.page));
    await host.page.getByText(left === 1 ? 'All opened' : `${left - 1} still wrapped`).waitFor();
  }
  assert.deepEqual(unwrapped.sort(), names.map((n) => `A poem for ${n}\nwith a second line`).sort());
  for (const p of people) assert.equal(await p.page.locator('dialog[open]').count(), 0, 'participants see no unwrapping');

  await host.page.getByRole('button', { name: 'Deliver presents' }).click();
  await openDialog(host.page).getByRole('button', { name: 'Deliver' }).click();
  await host.page.getByText('0 of 3 gifts opened').waitFor();

  // everyone opens their own gift, and gets exactly the one written for them
  for (let i = 0; i < 3; i++) {
    const { page } = people[i];
    await page.getByText('A gift is waiting for you').waitFor();
    await page.locator('.own-gift button.present').click();
    assert.equal(await readDialog(page), `A poem for ${names[i]}\nwith a second line`);
    await page.getByText('Tap it to read it again.').waitFor();
  }
  await host.page.getByText('3 of 3 gifts opened').waitFor();
  assert.equal(await host.page.locator('.chip.done').count(), 3);

  // after the session ends, a reload finds both gifts in the archive
  await endSession(host);
  await people[1].page.reload();
  await people[1].page.getByText('Session ended or not found.').waitFor();
  await people[1].page.locator('.own-gift button.present').click();
  assert.equal(await readDialog(people[1].page), `A poem for ${names[1]}\nwith a second line`);
  await people[1].page.getByText(`The gift you gave ${matchOf.Ben}`).waitFor();

  await assertClean([host, ...people]);
});

test('a photo gift: uploaded alone, unwrapped by the host, opened by its receiver', { timeout: 120000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2'), await newPerson('p3')];
  const names = ['Ann', 'Ben', 'Cy'];
  const code = await hostCreate(host, { participate: false });
  for (let i = 0; i < 3; i++) await join(people[i], code, names[i], `fact ${i}`);
  await hostDraw(host, 3);

  // a real picture to upload: the page's own heading
  const photo = await host.page.locator('h1').screenshot();
  const matchOf = {};
  for (let i = 0; i < 3; i++) matchOf[names[i]] = await openMatch(people[i]);

  // Ann gives a photo and no text; the photo alone makes it a gift
  const ann = people[0].page;
  await ann.locator('#gift-photo').setInputFiles({ name: 'tree.png', mimeType: 'image/png', buffer: photo });
  await ann.getByText('Photo saved.').waitFor();
  await ann.locator('.thumb').waitFor();
  assert.ok(await ann.locator('.thumb').evaluate((img) => img.src.startsWith('blob:') && img.naturalWidth > 0));
  assert.equal(await ann.getByRole('button', { name: 'Remove photo' }).isDisabled(), true, 'a photo-only gift keeps its photo');
  for (let i = 1; i < 3; i++) await writeGift(people[i].page, `A note for ${matchOf[names[i]]}`);
  await host.page.getByText('All in').waitFor();

  await host.page.getByRole('button', { name: 'Open presents' }).click();
  await openDialog(host.page).getByRole('button', { name: 'Open presents' }).click();
  let photos = 0;
  for (let left = 3; left > 0; left--) {
    await host.page.locator('.board button.present:not(.opened)').first().click();
    const paper = openDialog(host.page).locator('.paper');
    await paper.waitFor({ state: 'visible' });
    if (await paper.locator('.gift-photo').count()) {
      await host.page.waitForFunction(() => document.querySelector('dialog[open] .gift-photo')?.naturalWidth > 0);
      photos++;
    }
    await host.page.mouse.click(3, 3);
    await openDialog(host.page).waitFor({ state: 'detached' });
  }
  assert.equal(photos, 1, 'exactly one gift is a photo');

  await host.page.getByRole('button', { name: 'Deliver presents' }).click();
  await openDialog(host.page).getByRole('button', { name: 'Deliver' }).click();

  // the one who drew Ann's gift is whoever Ann drew
  const receiver = people[names.indexOf(matchOf.Ann)].page;
  await receiver.getByText('A gift is waiting for you').waitFor();
  await receiver.locator('.own-gift button.present').click();
  await receiver.waitForFunction(() => document.querySelector('dialog[open] .gift-photo')?.naturalWidth > 0);
  assert.equal(await openDialog(receiver).locator('.paper-text').count(), 0, 'a photo-only gift has no text');

  await assertClean([host, ...people]);
});

test('a late gift is still accepted, with a raised eyebrow', { timeout: 30000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2')];
  // the latecomer's clock runs fast: a week passes in a moment
  await people[0].page.clock.install({ time: Date.now() });
  const code = await hostCreate(host, { name: 'Hosty' });
  await join(people[0], code, 'Alice', 'a');
  await join(people[1], code, 'Bob', 'b');
  await hostDraw(host, 3);

  const { page } = people[0];
  await openMatch(people[0]);
  await page.getByText(/^Due /).waitFor();
  await page.clock.fastForward(8 * DAY);
  await page.getByText('The elves are tapping their feet.', { exact: false }).waitFor();
  await page.locator('#gift-text').fill('Better late than never');
  await page.getByRole('button', { name: 'Save gift' }).click();
  await page.getByText('Saved. Fashionably late, but saved.').waitFor();
  await page.getByText('The elves will pretend they did not see the date.', { exact: false }).waitFor();
  await host.page.getByText('2 more gifts expected').waitFor();

  await assertClean([host, ...people]);
});

test('the host can move the deadline; everyone sees the new date', { timeout: 30000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2')];
  const code = await hostCreate(host, { name: 'Hosty' });
  await join(people[0], code, 'Alice', 'a');
  await join(people[1], code, 'Bob', 'b');
  await hostDraw(host, 3);
  await openMatch(people[0]);
  const before = await people[0].page.locator('.due').textContent();

  await host.page.getByRole('button', { name: 'Change deadline' }).click();
  const dlg = openDialog(host.page);
  const later = new Date(Date.now() + 20 * DAY);
  const pad = (n) => String(n).padStart(2, '0');
  await dlg.locator('#dl-when').fill(`${later.getFullYear()}-${pad(later.getMonth() + 1)}-${pad(later.getDate())}T09:30`);
  await dlg.getByRole('button', { name: 'Change deadline' }).click();

  await people[0].page.waitForFunction((old) => document.querySelector('.due')?.textContent !== old, before);
  assert.match(await people[0].page.locator('.due').textContent(), /^Due .*\(in (20|19|21) days\)\.$/);

  await assertClean([host, ...people]);
});

test('the create form previews the theme and the banner before anything is created', { timeout: 30000 }, async () => {
  const host = await newPerson('host');
  const { page } = host;
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme ?? null);
  const boxColour = () => page.locator('.theme-row .present .box').evaluate((b) => getComputedStyle(b).backgroundImage);
  await page.goto(server.base + '/');
  await page.getByRole('button', { name: 'I am the HOST' }).click();
  await page.locator('#hc-event').fill('Office party');
  await page.locator('#hc-name').fill('Hosty');
  assert.equal(await theme(), null);
  const classic = await boxColour();

  await page.locator('#hc-theme').selectOption('cabin');
  assert.equal(await theme(), 'cabin');
  assert.notEqual(await boxColour(), classic, 'the preview box wears the theme');
  // trying a theme must not lose what was typed
  assert.equal(await page.locator('#hc-event').inputValue(), 'Office party');
  assert.equal(await page.locator('#hc-name').inputValue(), 'Hosty');

  await page.locator('#hc-theme').selectOption('');
  assert.equal(await theme(), null);
  await page.locator('#hc-theme').selectOption('frost');
  await page.getByRole('button', { name: 'Back' }).click();
  await page.getByRole('button', { name: 'I am the HOST' }).waitFor();
  assert.equal(await theme(), null, 'leaving the form drops the preview');

  await page.getByRole('button', { name: 'I am the HOST' }).click();
  assert.equal(await page.locator('#hc-theme').inputValue(), '', 'a new form starts without a theme');
  await page.locator('#hc-theme').selectOption('frost');
  await page.locator('#hc-name').fill('Hosty');
  await page.getByRole('button', { name: 'Create session' }).click();
  await page.locator('.view-host .code').waitFor();
  assert.equal(await theme(), 'frost', 'the session keeps the theme it was created with');

  await assertClean([host]);
});

test('the banner picker shows the chosen banner', { timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-e2e-banners-'));
  const host = await newPerson('host');
  // any real picture will do as a banner: the page's own heading
  await host.page.goto(server.base + '/');
  fs.writeFileSync(path.join(dir, 'snow.png'), await host.page.locator('h1').screenshot());
  const withBanners = await startTestServer({ BANNER_DIR: dir });
  try {
    const { page } = host;
    await page.goto(withBanners.base + '/');
    await page.getByRole('button', { name: 'I am the HOST' }).click();
    const preview = page.locator('.banner-preview');
    assert.equal(await preview.isVisible(), false);
    await page.locator('#hc-banner').selectOption('snow.png');
    await page.waitForFunction(() => document.querySelector('.banner-preview')?.naturalWidth > 0);
    await page.locator('#hc-banner').selectOption('');
    assert.equal(await preview.isVisible(), false);
    await assertClean([host]);
  } finally {
    await withBanners.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the game name, the join page look, and the sessions overview: open, edit live, end, delete', { timeout: 120000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2'), await newPerson('p3')];
  const { page } = host;
  await page.goto(server.base + '/');
  await page.getByRole('button', { name: 'I am the HOST' }).click();
  await page.locator('#hc-event').fill('Team hearts');
  await page.locator('#hc-game').fill('Secret Valentine');
  await page.locator('#hc-theme').selectOption('frost');
  await page.locator('#hc-skip').check();
  await page.getByRole('button', { name: 'Create session' }).click();
  const code = (await page.locator('.view-host .code').textContent()).trim();

  // the link alone is enough to show the session's look, before joining
  const first = people[0].page;
  await first.goto(`${server.base}/?s=${encodeURIComponent(code)}`);
  await first.locator('.view-join h1').getByText('Team hearts').waitFor();
  assert.equal(await first.evaluate(() => document.documentElement.dataset.theme), 'frost');
  await first.getByText('Optional. Your Secret Valentine will see it.').waitFor();
  for (let i = 0; i < 3; i++) await join(people[i], code, ['Ann', 'Ben', 'Cy'][i], `fact ${i}`);
  await hostDraw(host, 3);
  await openMatch(people[0]);
  assert.match(await first.locator('.reveal-label').textContent(), /^You are the Secret Valentine for$/);

  // the overview, in another tab of the hosting browser
  const overview = await host.context.newPage();
  overview.setDefaultTimeout(8000);
  overview.on('pageerror', (e) => host.errors.push(`[overview] pageerror: ${e.message}`));
  await overview.goto(server.base + '/');
  await overview.getByRole('button', { name: 'All sessions' }).click();
  const card = overview.locator(`.session-card[data-code="${code}"]`);
  await card.getByText('Writing gifts').waitFor();
  await card.getByText(`${code} · 3 people · 0 of 3 gifts in`).waitFor();

  await card.getByRole('button', { name: 'Edit' }).click();
  await card.locator('[id^="ed-event-"]').fill('Team hearts 2026');
  await card.locator('[id^="ed-theme-"]').selectOption('cabin');
  await card.getByRole('button', { name: 'Save' }).click();
  await card.getByText('Team hearts 2026').waitFor();
  // everyone in the session sees it at once
  await people[1].page.locator('h1').getByText('Team hearts 2026').waitFor();
  await people[1].page.waitForFunction(() => document.documentElement.dataset.theme === 'cabin');

  // opening from the overview is opening as host
  await card.getByRole('button', { name: 'Open' }).click();
  await overview.locator('.view-host .code').getByText(code).waitFor();
  await overview.getByText('Draw complete').waitFor();

  await overview.getByRole('button', { name: 'End session' }).click();
  await openDialog(overview).getByRole('button', { name: 'End session', exact: true }).click();
  await people[2].page.getByText('The host ended the session.').waitFor();
  await overview.getByRole('button', { name: 'Back to start' }).click();
  await overview.getByRole('button', { name: 'All sessions' }).click();
  const ended = overview.locator(`.session-card.ended[data-code="${code}"]`);
  await ended.locator('.chip').getByText('Ended', { exact: true }).waitFor();
  await ended.getByRole('button', { name: 'Delete' }).click();
  await openDialog(overview).getByRole('button', { name: 'Delete for good' }).click();
  await ended.waitFor({ state: 'detached' });

  // deleted for good: nothing is left to look up
  await people[0].page.reload();
  await people[0].page.getByText('Session ended or not found.').waitFor();
  assert.equal(await people[0].page.locator('.view-reveal').count(), 0);

  await assertClean([host, ...people]);
});

test('a live session deleted from the overview disconnects everyone with nothing left behind', { timeout: 60000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2')];
  const code = await hostCreate(host, { name: 'Hosty' });
  await join(people[0], code, 'Alice', 'a');
  await join(people[1], code, 'Bob', 'b');
  await hostDraw(host, 3);
  const overview = await host.context.newPage();
  overview.setDefaultTimeout(8000);
  await overview.goto(server.base + '/');
  await overview.getByRole('button', { name: 'All sessions' }).click();
  const card = overview.locator(`.session-card[data-code="${code}"]`);
  await card.getByRole('button', { name: 'Delete' }).click();
  await openDialog(overview).getByRole('button', { name: 'Delete for good' }).click();
  await card.waitFor({ state: 'detached' });
  for (const p of [host, ...people]) await p.page.getByText('The host deleted this session.').waitFor();
  await assertClean([host, ...people]);
});

test('non-participating host: no reveal button, nobody draws the host', { timeout: 30000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2'), await newPerson('p3')];
  const names = ['Ann', 'Ben', 'Cy'];

  const code = await hostCreate(host, { participate: false });
  for (let i = 0; i < 3; i++) await join(people[i], code, names[i], `fact ${i}`);

  await host.page.getByText('3 people joined').waitFor();
  assert.equal(await host.page.locator('.cards .card').count(), 3);
  await hostDraw(host, 3);

  const assigned = {};
  for (let i = 0; i < 3; i++) assigned[names[i]] = await openMatch(people[i]);
  for (const n of names) {
    assert.notEqual(assigned[n], n);
    assert.ok(names.includes(assigned[n]), `${n} was assigned a non-participant: ${assigned[n]}`);
  }
  assert.deepEqual(Object.values(assigned).sort(), [...names].sort());
  assert.equal(await host.page.getByRole('button', { name: 'Reveal my match' }).count(), 0);
  assert.equal(await host.page.locator('.reveal').count(), 0);

  await assertClean([host, ...people]);
});

test('host reload before the draw resumes identity and list', { timeout: 30000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2')];
  const code = await hostCreate(host, { name: 'Hosty' });
  await join(people[0], code, 'Alice', 'a');
  await join(people[1], code, 'Bob', 'b');
  await host.page.getByText('3 people joined').waitFor();

  await host.page.reload();
  await host.page.locator('.view-host').waitFor();
  assert.equal((await host.page.locator('.view-host .code').textContent()).trim(), code);
  await host.page.getByText('3 people joined').waitFor();
  const cardNames = await host.page.locator('.cards .card-name').allTextContents();
  assert.deepEqual([...cardNames].sort(), ['Alice', 'Bob', 'Hosty']);
  assert.equal(await host.page.getByRole('button', { name: 'I am the HOST' }).count(), 0);

  await assertClean([host, ...people]);
});

test('reopening the share link after the tab was dropped offers to continue', { timeout: 30000 }, async () => {
  const host = await newPerson('host');
  const alice = await newPerson('alice');
  const code = await hostCreate(host, { name: 'Hosty' });
  await join(alice, code, 'Alice', 'a');

  // a new tab in the same browser: sessionStorage is empty, localStorage still remembers Alice
  await alice.page.close();
  const page = await alice.context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => alice.errors.push(`[alice-2] pageerror: ${e.message}`));
  alice.page = page;
  await page.goto(`${server.base}/?s=${encodeURIComponent(code)}`);

  await page.getByText(`Continue as Alice (${code})?`).waitFor();
  assert.equal(await page.locator('#jn-code').count(), 0, 'join form is not shown over the resume banner');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.locator('.view-waiting').waitFor();
  await host.page.getByText('2 people joined').waitFor();

  await assertClean([host, alice]);
});

/** Open the match box on the archived-result view and return the assigned name. */
async function openArchivedMatch(person) {
  const { page } = person;
  const box = page.locator('.view-reveal .gift');
  await box.waitFor();
  await box.click({ force: true });
  const nameEl = page.locator('.view-reveal .reveal-name');
  await nameEl.waitFor({ state: 'visible' });
  return nameEl.textContent();
}

test('closed session: a participant still on the page keeps their open match', { timeout: 30000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2')];
  const code = await hostCreate(host, { name: 'Hosty' });
  await join(people[0], code, 'Alice', 'a');
  await join(people[1], code, 'Bob', 'b');

  await hostDraw(host, 3);
  const aliceMatch = await openMatch(people[0]);
  await endSession(host);

  // Alice's tab is still open when the session closes: no bounce to a plain "session ended"
  // screen, and the box she already tapped open stays open
  await people[0].page.getByText('The host ended the session.').waitFor();
  const nameAfterClose = people[0].page.locator('.view-reveal .reveal-name');
  await nameAfterClose.waitFor({ state: 'visible' });
  assert.equal(await nameAfterClose.textContent(), aliceMatch);

  await assertClean([host, ...people]);
});

test('closed session: reloading the same tab resumes into the archived result, not "session ended"', { timeout: 30000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2')];
  const code = await hostCreate(host, { name: 'Hosty' });
  await join(people[0], code, 'Alice', 'a');
  await join(people[1], code, 'Bob', 'b');

  await hostDraw(host, 3);
  const aliceMatch = await openMatch(people[0]);
  await endSession(host);
  await people[0].page.getByText('The host ended the session.').waitFor();

  // sessionStorage survives a same-tab reload, so this goes through auto-resume, which fails with
  // 4004 once the live rows are gone: that path must also fall back to the archive
  await people[0].page.reload();
  await people[0].page.getByText('Session ended or not found.').waitFor();
  assert.equal(await openArchivedMatch(people[0]), aliceMatch);

  await assertClean([host, ...people]);
});

test('closed session: reopening a dropped tab offers Continue, which shows the archived result', { timeout: 30000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2')];
  const code = await hostCreate(host, { name: 'Hosty' });
  await join(people[0], code, 'Alice', 'a');
  await join(people[1], code, 'Bob', 'b');

  await hostDraw(host, 3);
  const aliceMatch = await openMatch(people[0]);
  await endSession(host);
  await people[0].page.getByText('The host ended the session.').waitFor();

  // a new tab in the same browser: sessionStorage is empty, localStorage still remembers Alice
  await people[0].page.close();
  const page = await people[0].context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => people[0].errors.push(`[alice-2] pageerror: ${e.message}`));
  people[0].page = page;
  await page.goto(`${server.base}/?s=${encodeURIComponent(code)}`);

  await page.getByText(`Continue as Alice (${code})?`).waitFor();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByText("The draw is done! Here's your match.").waitFor();
  assert.equal(await openArchivedMatch(people[0]), aliceMatch);

  await assertClean([host, ...people]);
});

test('closed session: a brand new visitor with no identity gets a plain "session ended"', { timeout: 30000 }, async () => {
  const host = await newPerson('host');
  const people = [await newPerson('p1'), await newPerson('p2')];
  const code = await hostCreate(host, { name: 'Hosty' });
  await join(people[0], code, 'Alice', 'a');
  await join(people[1], code, 'Bob', 'b');
  await hostDraw(host, 3);
  await endSession(host);

  const stranger = await newPerson('stranger');
  await stranger.page.goto(`${server.base}/?s=${encodeURIComponent(code)}`);
  await stranger.page.getByRole('button', { name: 'Join', exact: true }).waitFor();

  await assertClean([host, ...people, stranger]);
});

test('"I am the HOST" is offered only to visitors allowed to host (behind Cloudflare)', { timeout: 30000 }, async () => {
  // the browser connects from 127.0.0.1, which plays the Cloudflare tunnel; the header names the visitor
  const gated = await startTestServer({ ALLOWED_HOST_IPS: ['203.0.113.7'], TRUSTED_PROXY_IPS: ['127.0.0.1'] });
  try {
    const visit = async (ip) => {
      const context = await browser.newContext({ extraHTTPHeaders: { 'cf-connecting-ip': ip } });
      contexts.push(context);
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      const capabilities = page.waitForResponse((r) => r.url().endsWith('/api/capabilities'));
      await page.goto(gated.base + '/');
      await capabilities;
      await page.getByRole('button', { name: 'I am a PARTICIPANT' }).waitFor();
      return page;
    };

    const host = await visit('203.0.113.7');
    await host.getByRole('button', { name: 'I am the HOST' }).waitFor();

    const guest = await visit('198.51.100.9');
    assert.equal(await guest.getByRole('button', { name: 'I am the HOST' }).count(), 0);
    await guest.getByRole('button', { name: 'I am a PARTICIPANT' }).click();
    await guest.locator('.view-join').waitFor();
  } finally {
    await gated.close();
  }
});
