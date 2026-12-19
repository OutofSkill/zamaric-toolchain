// Pakete
import assert from "node:assert/strict";
import { describe, test } from "node:test";

// Eigene Dateien
import { demoExistingSongs, demoReference } from "../static/demo.js";
import {
  createBerlinDate,
  describeEarliestRelease,
  describePendingSong,
  describeReleaseContents,
  describeUploadOutcome,
  findEarliestReleaseDay,
  formatReleaseMoment,
  isNewSongPending,
} from "../static/releases.js";

const minuteMilliseconds = 60 * 1000; // Eine Minute in Millisekunden
const dayMilliseconds = 24 * 60 * minuteMilliseconds; // Ein Tag in Millisekunden

describe("Frühester Freigabetag", () => {
  test("wartet bei aktiver Wartezeit mindestens 24 Stunden bis zur nächsten 4-Uhr-Freigabe", () => {
    assert.equal(findEarliestReleaseDay(true, createBerlinDate("2026-12-19", 3)), "2026-12-20");
    assert.equal(findEarliestReleaseDay(true, createBerlinDate("2026-12-19", 4)), "2026-12-20");
    assert.equal(findEarliestReleaseDay(true, createBerlinDate("2026-12-19", 5)), "2026-12-21");
  });

  test("erlaubt ohne Wartezeit schon die nächste 4-Uhr-Freigabe", () => {
    assert.equal(findEarliestReleaseDay(false, createBerlinDate("2026-12-19", 3)), "2026-12-19");
    assert.equal(findEarliestReleaseDay(false, createBerlinDate("2026-12-19", 5)), "2026-12-20");
    assert.equal(findEarliestReleaseDay(false, createBerlinDate("2026-12-31", 12)), "2027-01-01");
  });

  test("trifft 4 Uhr in Berlin im Winter und im Sommer", () => {
    assert.equal(createBerlinDate("2026-12-19", 4).toISOString(), "2026-12-19T03:00:00.000Z");
    assert.equal(createBerlinDate("2026-07-19", 4).toISOString(), "2026-07-19T02:00:00.000Z");
    assert.equal(createBerlinDate("2026-03-29", 4).toISOString(), "2026-03-29T02:00:00.000Z");
  });

  test("beschreibt „Frühestmöglich“ je nach Wartezeit", () => {
    assert.equal(describeEarliestRelease(false), "sofort nach dem Upload");
    assert.match(describeEarliestRelease(true), /um 4 Uhr$/);
  });
});

describe("Ergebnis eines Uploads", () => {
  const laterRelease = createBerlinDate("2030-01-15", 4);

  test("nennt einen neuen Song ohne Freigabetag sofort freigegeben", () => {
    assert.match(describeUploadOutcome({ isUpdate: false, releaseDay: null }, "Alba", false), /^„Alba“ ist sofort freigegeben/);
  });

  test("nennt bei einem neuen Song den gewählten Tag", () => {
    assert.match(describeUploadOutcome({ isUpdate: false, releaseDay: "2030-01-15" }, "Alba", false), /erscheint am .*15\.01\.2030 um 4 Uhr in der App/);
  });

  test("nimmt bei einem neuen Song die Freigabe vom Server statt der eigenen Schätzung", () => {
    assert.match(describeUploadOutcome({ isUpdate: false, releaseDay: null, releaseAt: laterRelease }, "Alba", false), /erscheint am .*15\.01\.2030 um 4 Uhr in der App/);
    assert.match(describeUploadOutcome({ isUpdate: false, releaseDay: "2030-01-15", releaseAt: new Date() }, "Alba", false), /^„Alba“ ist sofort freigegeben/);
  });

  test("nennt eine Änderung sofort freigegeben, auch wenn die Browseruhr etwas nachgeht", () => {
    const releaseAt = new Date(Date.now() + 5 * minuteMilliseconds);
    assert.match(describeUploadOutcome({ isUpdate: true, hasRowChanges: true, releaseAt }, "Alba", false), /sind sofort freigegeben/);
  });

  test("nennt bei einer wartenden Änderung den Termin und den alten Stand", () => {
    const text = describeUploadOutcome({ isUpdate: true, hasRowChanges: true, releaseAt: laterRelease }, "Alba", false);
    assert.match(text, /erscheinen am .*15\.01\.2030 um 4 Uhr/);
    assert.match(text, /bleibt der alte Stand sichtbar/);
  });

  test("nennt bei einem wartenden Song dessen Termin", () => {
    const text = describeUploadOutcome({ isUpdate: true, hasRowChanges: true, releaseAt: laterRelease }, "Alba", true);
    assert.match(text, /^Die Änderungen gelten sofort\. „Alba“ erscheint am /);
  });

  test("unterscheidet reine Verlagsänderung und fehlenden Zeitpunkt", () => {
    assert.match(describeUploadOutcome({ isUpdate: true, hasRowChanges: false, releaseAt: new Date() }, "Alba", false), /^Verlag und Link/);
    assert.match(describeUploadOutcome({ isUpdate: true, hasRowChanges: true, releaseAt: null }, "Alba", false), /sind gespeichert\.$/);
  });
});

describe("Wartender Song und Warteliste", () => {
  test("erwähnt die 24 Stunden nur bei aktiver Wartezeit", () => {
    const releaseAt = new Date(Date.now() + 3 * dayMilliseconds);
    assert.match(describePendingSong("Alba", releaseAt, true), /frühestens 24 Stunden/);
    assert.doesNotMatch(describePendingSong("Alba", releaseAt, false), /24 Stunden/);
    assert.match(describePendingSong("Alba", releaseAt, false), /Der Termin bleibt\.$/);
  });

  test("zählt nur vorhandene Inhalte auf", () => {
    assert.equal(describeReleaseContents({ sheet_music: 14, playbacks: 1, count_ins: 2 }), "14 Noten · 1 Playback · 2 Einzähler");
    assert.equal(describeReleaseContents({ sheet_music: 0, playbacks: 3, count_ins: 0 }), "3 Playbacks");
    assert.equal(describeReleaseContents({ sheet_music: 0, playbacks: 0, count_ins: 0 }), "–");
  });

  test("zeigt andere Uhrzeiten als 4 Uhr mit Minuten", () => {
    assert.match(formatReleaseMoment(new Date("2026-12-19T12:34:00Z")), /13:34 Uhr$/);
    assert.match(formatReleaseMoment(new Date("2026-12-19T03:00:00Z")), /um 4 Uhr$/);
  });

  test("hat im Testmodus eine Warteliste mit neuem Song und Änderung", () => {
    assert.equal(demoReference.is_release_delay_active, false);
    assert.deepEqual(demoReference.pending_releases.map((pendingRelease) => pendingRelease.is_new_song), [false, true]);
  });

  test("erkennt nur neue Songs der Warteliste als wartend", () => {
    const pendingReleases = [{ song_id: 1, is_new_song: false }, { song_id: 2, is_new_song: true }];
    assert.deepEqual([1, 2, 3].map((songId) => isNewSongPending(pendingReleases, songId)), [false, true, false]);
  });

  test("hat im Testmodus bestehende Songs passend zur Warteliste", () => {
    const [changedSong, newSong] = demoExistingSongs;
    const [pendingChange, pendingSong] = demoReference.pending_releases;
    assert.deepEqual([changedSong.song_id, changedSong.pending_release_at], [pendingChange.song_id, pendingChange.release_at]);
    assert.deepEqual([newSong.song_id, newSong.release_at, newSong.pending_release_at], [pendingSong.song_id, pendingSong.release_at, null]);
    assert.deepEqual([newSong.sheet_music.length, newSong.playbacks.length, newSong.count_ins.length], [pendingSong.sheet_music, pendingSong.playbacks, pendingSong.count_ins]);
  });
});
