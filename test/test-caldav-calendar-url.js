/**
 * Test: eine Kalender-Adresse, die der Server mit anderem Schema nennt, schaltet
 * den Kalender nicht ab.
 *
 * Der Fehler (Nextcloud hinter einem Reverse-Proxy): der Server nennt dieselben
 * Kalender ploetzlich mit `http://` statt `https://` (derselbe Host, derselbe
 * Pfad). Die gespeicherte Auswahl trug noch `https://`; der Abgleich im Sync war
 * ein Stringvergleich, also galt jeder Kalender als "nicht auf dem Server" und
 * wurde abgeschaltet - der Import stand still, der Status zeigte nur "zuletzt
 * synchronisiert". Eine Neu-Auflistung speicherte alles als neu und AUS.
 *
 * Gemessen wird: die zwei reinen Regeln (`sameCalendarLocation`,
 * `canonicalCalendarUrl`), dass der Sync die Adresse des Servers im Schema des
 * KONTOS fuehrt (nach dem eingestellten Server, nicht nach dem, was er
 * ankuendigt), dass eine nur im Schema abweichende gespeicherte Adresse geheilt
 * wird - samt allem, was auf sie zeigt - und dass die Auffrischung die Wahl
 * behaelt. Echtes tsdav gegen den Attrappen-Server.
 *
 * Ausfuehren: node --test test/test-caldav-calendar-url.js
 */

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.DB_PATH = ':memory:';

import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeDavServer } from './caldav-fake-server.js';

const dbmod = await import('../server/db.js');
const db = dbmod.get();
const caldavSync = await import('../server/services/caldav-sync.js');
const { sameCalendarLocation, canonicalCalendarUrl, createCalDAVClient } = await import('../server/utils/caldav-client.js');

db.prepare("INSERT INTO users (username, display_name, password_hash, role) VALUES ('admin','Admin','x','admin')").run();
const dav = /** @type {any} */ (await startFakeDavServer());
test.after(() => dav.close());

/** @type {number} */
let accountId;

function reset() {
  for (const table of [
    'calendar_events', 'calendar_pending_deletions', 'external_calendars', 'caldav_calendar_selection', 'caldav_accounts',
  ]) db.prepare(`DELETE FROM ${table}`).run();
  db.prepare("DELETE FROM sync_config WHERE key LIKE 'caldav_%_last_error%'").run();
  dav.reset();
  accountId = Number(db.prepare(
    "INSERT INTO caldav_accounts (name, caldav_url, username, password) VALUES ('Nextcloud', ?, 'u', 'p')"
  ).run(dav.url).lastInsertRowid);
}

/** @param {string} uid @param {string} title */
const ics = (uid, title) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VEVENT', `UID:${uid}`,
  'DTSTAMP:20261101T100000Z', 'DTSTART;TZID=Europe/Berlin:20261201T100000', 'DTEND;TZID=Europe/Berlin:20261201T110000',
  `SUMMARY:${title}`, 'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');
/** The same location the way a proxy-confused server reports it. @param {string} url */
const stale = (url) => url.replace(/^http:/, 'https:');
/** @param {string} url */
const selection = (url) => db.prepare('SELECT * FROM caldav_calendar_selection WHERE calendar_url = ?').get(url);
const enableAll = () => db.prepare('UPDATE caldav_calendar_selection SET enabled = 1').run();
const titles = () => db.prepare("SELECT title FROM calendar_events WHERE external_source = 'caldav' ORDER BY title").all().map((/** @type {any} */ r) => r.title);

// ── Die reinen Regeln ────────────────────────────────────────────────────────

test('sameCalendarLocation: gleicher Host, Port und Pfad, das Schema zaehlt nicht', () => {
  assert.equal(sameCalendarLocation('https://h.example/remote.php/dav/calendars/u/c/', 'http://h.example/remote.php/dav/calendars/u/c/'), true);
  assert.equal(sameCalendarLocation('https://H.example/dav/c', 'http://h.example/dav/c/'), true, 'Host gross/klein, Schlussstrich');
  assert.equal(sameCalendarLocation('https://h.example/dav/a%20b/', 'http://h.example/dav/a b/'), true, 'Prozentkodierung');
  assert.equal(sameCalendarLocation('http://h.example:8080/dav/c/', 'https://h.example:8080/dav/c/'), true, 'derselbe Port');
});

test('sameCalendarLocation: ein anderer Host, Port oder Pfad ist ein anderer Kalender', () => {
  assert.equal(sameCalendarLocation('https://h.example/dav/c/', 'https://other.example/dav/c/'), false);
  assert.equal(sameCalendarLocation('https://h.example/dav/c/', 'https://h.example/dav/d/'), false);
  assert.equal(sameCalendarLocation('http://h.example:8080/dav/c/', 'http://h.example/dav/c/'), false);
  assert.equal(sameCalendarLocation('https://h.example/dav/c/', 'not a url'), false);
});

test('canonicalCalendarUrl: das Schema des Kontos, sonst bleibt die Adresse, wie sie ist', () => {
  assert.equal(canonicalCalendarUrl('http://h.example/dav/c/', 'https://h.example/dav/'), 'https://h.example/dav/c/');
  assert.equal(canonicalCalendarUrl('https://h.example/dav/c/', 'https://h.example/dav/'), 'https://h.example/dav/c/', 'schon richtig');
  assert.equal(canonicalCalendarUrl('http://h.example:8080/dav/c/', 'https://h.example:8080/dav/'), 'https://h.example:8080/dav/c/');
  assert.equal(canonicalCalendarUrl('http://other.example/dav/c/', 'https://h.example/dav/'), 'http://other.example/dav/c/', 'anderer Host: nicht anfassen');
  assert.equal(canonicalCalendarUrl('http://h.example:8080/dav/c/', 'https://h.example/dav/'), 'http://h.example:8080/dav/c/', 'anderer Port: nicht anfassen');
  assert.equal(canonicalCalendarUrl('http://h.example/dav/a%20b/c%2Fd/', 'https://h.example/'), 'https://h.example/dav/a%20b/c%2Fd/', 'der Rest bleibt buchstaeblich');
});

// ── Der Sync ─────────────────────────────────────────────────────────────────

test('eine nur im Schema abweichende gespeicherte Adresse wird geheilt, nicht abgeschaltet', async () => {
  reset();
  const family = dav.addCollection('family', { name: 'Familie' });
  dav.putObject(family, 'a.ics', ics('uid-a', 'Termin A'));
  await caldavSync.getCalendars(accountId, { refresh: true });
  enableAll();
  await caldavSync.sync();
  assert.deepEqual(titles(), ['Termin A']);
  const calendarRow = db.prepare("SELECT id FROM external_calendars WHERE source = 'caldav'").get();

  // Alles, was auf die Adresse zeigt, steht in der alten Schreibweise (wie nach dem Wechsel des Servers).
  const old = stale(family);
  db.prepare('UPDATE caldav_calendar_selection SET calendar_url = ?').run(old);
  db.prepare("UPDATE external_calendars SET external_id = ? WHERE source = 'caldav'").run(old);
  const localId = Number(db.prepare(`
    INSERT INTO calendar_events (title, start_datetime, end_datetime, all_day, created_by, external_source,
                                 target_caldav_account_id, target_caldav_calendar_url)
    VALUES ('Wartet auf den Upload', '2035-03-10T09:00', '2035-03-10T10:00', 0, 1, 'local', ?, ?)
  `).run(accountId, old).lastInsertRowid);
  // Eine Loeschung, die der Server gerade ablehnt: die Zeile bleibt stehen, damit man sie ansehen kann.
  dav.putObject(family, 'gone.ics', ics('uid-gone', 'Wird geloescht'));
  dav.refuse({ method: 'DELETE', status: 503 });
  db.prepare(`
    INSERT INTO calendar_pending_deletions (source, calendar_external_id, event_external_id, object_url, caldav_account_id)
    VALUES ('caldav', ?, 'uid-gone', ?, ?)
  `).run(old, `${old}gone.ics`, accountId);

  await caldavSync.sync();

  assert.equal(selection(family)?.enabled, 1, 'der Kalender bleibt eingeschaltet, unter der Adresse des Servers');
  assert.equal(selection(old), undefined, 'die alte Schreibweise ist weg');
  assert.deepEqual(db.prepare("SELECT id, external_id FROM external_calendars WHERE source = 'caldav'").all(),
    [{ id: calendarRow.id, external_id: family }], 'dieselbe Zeile, nur umgeschrieben - keine zweite, keine verwaiste');
  assert.equal(db.prepare('SELECT target_caldav_calendar_url AS u FROM calendar_events WHERE id = ?').get(localId).u, family);
  const pending = db.prepare('SELECT calendar_external_id AS c, object_url AS o FROM calendar_pending_deletions').get();
  assert.equal(pending.c, family);
  assert.equal(pending.o, `${family}gone.ics`);
  assert.equal(caldavSync.getStatus().accounts[0].lastError, null, 'geheilt ist keine Stoerung');
});

test('eine andere Adresse (Pfad oder Host) ist weiterhin "nicht auf dem Server"', async () => {
  reset();
  const family = dav.addCollection('family', { name: 'Familie' });
  dav.addCollection('other', { name: 'Anderer' });
  await caldavSync.getCalendars(accountId, { refresh: true });
  db.prepare("UPDATE caldav_calendar_selection SET enabled = 1 WHERE calendar_url = ?").run(family);
  const elsewhere = family.replace('/family/', '/gone/');
  db.prepare('UPDATE caldav_calendar_selection SET calendar_url = ? WHERE calendar_url = ?').run(elsewhere, family);
  await caldavSync.sync();
  assert.equal(selection(elsewhere).enabled, 0, 'ein anderer Pfad wird nicht erraten');
  assert.match(caldavSync.getStatus().accounts[0].lastError, /not found on the server/);
});

test('der Sync fuehrt die Adresse im Schema des Kontos, auch wenn der Server ein anderes ankuendigt', async () => {
  reset();
  const family = dav.addCollection('family', { name: 'Familie' });
  dav.putObject(family, 'a.ics', ics('uid-a', 'Termin A'));
  await caldavSync.getCalendars(accountId, { refresh: true });
  enableAll();
  // Ein Server (Proxy), der seine Kalender mit https:// nennt, waehrend das Konto auf http:// zeigt.
  const confused = async (/** @type {any} */ account) => {
    const client = await createCalDAVClient(account);
    const fetchCalendars = client.fetchCalendars.bind(client);
    client.fetchCalendars = async (/** @type {any[]} */ ...args) =>
      (await fetchCalendars(...args)).map((/** @type {any} */ cal) => ({ ...cal, url: stale(cal.url) }));
    return client;
  };
  await caldavSync.sync({ createClient: confused });
  assert.equal(selection(family)?.enabled, 1, 'die Wahl bleibt, die Adresse bleibt die des Kontos');
  assert.deepEqual(titles(), ['Termin A'], 'und es wird dort gelesen, wohin das Konto zeigt');
  assert.equal(caldavSync.getStatus().accounts[0].lastError, null);
});

// ── Die Auffrischung der Liste ───────────────────────────────────────────────

test('die Auffrischung behaelt die Wahl auch ueber einen Schemawechsel', async () => {
  reset();
  const family = dav.addCollection('family', { name: 'Familie' });
  await caldavSync.getCalendars(accountId, { refresh: true });
  enableAll();
  db.prepare('UPDATE caldav_calendar_selection SET calendar_url = ?').run(stale(family));
  await caldavSync.getCalendars(accountId, { refresh: true });
  assert.equal(selection(family)?.enabled, 1, 'vorher: neu gemeldet, also AUS');
  assert.equal(selection(stale(family)), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM caldav_calendar_selection').get().n, 1);
});
