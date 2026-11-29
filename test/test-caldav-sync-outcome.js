/**
 * Test: ein CalDAV-Lauf sagt, was er abgeschaltet oder nicht gelesen hat.
 *
 * Der Fehler: ein Lauf, der einen eingeschalteten Kalender abschaltet (der Server
 * nennt ihn nicht mehr, oder er nimmt keine Termine an) oder ihn nicht lesen
 * kann, schrieb das nur ins Serverlog. Der Status zeigte "zuletzt synchronisiert"
 * und die Zahl der eingeschalteten Kalender - fuer den Haushalt sah ein Kalender,
 * der still nichts mehr importiert, aus wie ein gesunder (Google und Apple
 * melden ihren Fehler seit #820, CalDAV nicht).
 *
 * Gemessen wird am echten tsdav gegen den Attrappen-Server (test/caldav-fake-server.js).
 * Der Bericht liegt je Konto in sync_config (services/sync-outcome.js), erscheint
 * als `lastError`/`lastErrorAt` im Status, bleibt stehen, bis ein Lauf mit
 * eingeschalteten Kalendern sauber durchlaeuft, und geht mit dem Konto.
 *
 * Ausfuehren: node --test test/test-caldav-sync-outcome.js
 */

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.DB_PATH = ':memory:';

import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeDavServer } from './caldav-fake-server.js';

const dbmod = await import('../server/db.js');
const db = dbmod.get();
const caldavSync = await import('../server/services/caldav-sync.js');

db.prepare("INSERT INTO users (username, display_name, password_hash, role) VALUES ('admin','Admin','x','admin')").run();
const dav = /** @type {any} */ (await startFakeDavServer());
test.after(() => dav.close());

/** @type {number} */
let accountId;

function reset() {
  for (const table of ['calendar_events', 'external_calendars', 'caldav_calendar_selection', 'caldav_accounts']) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare("DELETE FROM sync_config WHERE key LIKE 'caldav_%_last_error%'").run();
  dav.reset();
  accountId = Number(db.prepare(
    "INSERT INTO caldav_accounts (name, caldav_url, username, password) VALUES ('Nextcloud', ?, 'u', 'p')"
  ).run(dav.url).lastInsertRowid);
}

/** @param {string} url */
const selection = (url) => db.prepare('SELECT * FROM caldav_calendar_selection WHERE calendar_url = ?').get(url);
const status = () => caldavSync.getStatus().accounts.find((/** @type {{ id: number }} */ account) => account.id === accountId);
const enableAll = () => db.prepare('UPDATE caldav_calendar_selection SET enabled = 1').run();

test('ein sauberer Lauf meldet nichts', async () => {
  reset();
  dav.addCollection('family', { name: 'Familie' });
  await caldavSync.getCalendars(accountId, { refresh: true });
  enableAll();
  await caldavSync.sync();
  assert.equal(status().lastError, null);
  assert.equal(status().lastErrorAt, null);
  assert.equal(status().enabledCalendars, 1);
});

test('ein Kalender, den der Server nicht mehr nennt, wird abgeschaltet - und der Status sagt es', async () => {
  reset();
  const family = dav.addCollection('family', { name: 'Familie' });
  dav.addCollection('other', { name: 'Anderer' });
  await caldavSync.getCalendars(accountId, { refresh: true });
  enableAll();
  await caldavSync.sync();
  assert.equal(status().lastError, null);

  dav.removeCollection(family);
  await caldavSync.sync();
  assert.equal(selection(family).enabled, 0, 'der Kalender ist abgeschaltet');
  assert.match(status().lastError, /Familie/);
  assert.match(status().lastError, /not found on the server/);
  assert.ok(status().lastErrorAt, 'mit Zeitpunkt');
});

test('ein Kalender, der nur Aufgaben fuehrt, wird abgeschaltet - mit seinem Grund', async () => {
  reset();
  const lists = dav.addCollection('lists', { name: 'Listen', components: ['VTODO'] });
  db.prepare(`
    INSERT INTO caldav_calendar_selection (account_id, calendar_url, calendar_name, enabled)
    VALUES (?, ?, 'Listen', 1)
  `).run(accountId, lists);
  await caldavSync.sync();
  assert.equal(selection(lists).enabled, 0);
  assert.match(status().lastError, /Listen/);
  assert.match(status().lastError, /does not accept events/);
});

test('ein Kalender, dessen Termine nicht zu lesen sind, bleibt eingeschaltet und wird gemeldet', async () => {
  reset();
  const family = dav.addCollection('family', { name: 'Familie' });
  await caldavSync.getCalendars(accountId, { refresh: true });
  enableAll();
  dav.refuse({ method: 'REPORT', status: 503 });
  await caldavSync.sync();
  assert.equal(selection(family).enabled, 1, 'ein Lesefehler schaltet nichts ab');
  assert.match(status().lastError, /Familie/);
  assert.match(status().lastError, /could not be read/);

  dav.allowAll();
  await caldavSync.sync();
  assert.equal(status().lastError, null, 'der naechste saubere Lauf loescht die Meldung');
  assert.equal(status().lastErrorAt, null);
});

test('ein Lauf ohne eingeschaltete Kalender laesst eine stehende Meldung stehen', async () => {
  reset();
  const family = dav.addCollection('family', { name: 'Familie' });
  dav.addCollection('other', { name: 'Anderer' });
  await caldavSync.getCalendars(accountId, { refresh: true });
  enableAll();
  dav.removeCollection(family);
  await caldavSync.sync();
  assert.ok(status().lastError, 'die Meldung steht');
  // Der andere Kalender ist ebenfalls abgeschaltet: der naechste Lauf hat nichts zu lesen.
  db.prepare('UPDATE caldav_calendar_selection SET enabled = 0').run();
  await caldavSync.sync();
  assert.match(status().lastError, /Familie/, 'sie verschwindet nicht, weil nichts mehr laeuft');
});

test('mit dem Konto geht auch sein Bericht', async () => {
  reset();
  const family = dav.addCollection('family', { name: 'Familie' });
  dav.addCollection('other', { name: 'Anderer' });
  await caldavSync.getCalendars(accountId, { refresh: true });
  enableAll();
  dav.removeCollection(family);
  await caldavSync.sync();
  assert.ok(db.prepare("SELECT 1 FROM sync_config WHERE key LIKE 'caldav_%_last_error%'").get());
  caldavSync.deleteAccount(accountId);
  assert.equal(db.prepare("SELECT 1 FROM sync_config WHERE key LIKE 'caldav_%_last_error%'").get(), undefined);
});
