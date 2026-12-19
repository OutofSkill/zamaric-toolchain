// Freigabe
export const berlinTimeZone = "Europe/Berlin"; // Zeitzone der Freigaben
export const releaseHour = 4; // Stunde der Freigabe in Berliner Zeit
const releaseDelayMilliseconds = 24 * 60 * 60 * 1000; // Mindestwartezeit bis zur Freigabe, solange sie an ist
const clockToleranceMilliseconds = 10 * 60 * 1000; // Erlaubte Abweichung zwischen Browser- und Serveruhr

// Freigabetage
/** Gibt den ersten Freigabetag nach [uploadedAt] zurück, bei aktiver Wartezeit mindestens 24 Stunden später */
export function findEarliestReleaseDay(isDelayActive, uploadedAt = new Date()) {
  return findReleaseDayAtOrAfter(isDelayActive ? new Date(uploadedAt.getTime() + releaseDelayMilliseconds) : uploadedAt);
}

function findReleaseDayAtOrAfter(earliestMoment) {
  const berlinDate = splitBerlinDate(earliestMoment);
  const sameDay = formatDay(berlinDate.year, berlinDate.month, berlinDate.day);
  if (createBerlinDate(sameDay, releaseHour) >= earliestMoment) return sameDay;
  return formatDay(berlinDate.year, berlinDate.month, berlinDate.day + 1);
}

export function splitBerlinDate(date) {
  const dateParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: berlinTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const readPart = (partType) => Number(dateParts.find((datePart) => datePart.type === partType).value);
  return { year: readPart("year"), month: readPart("month"), day: readPart("day"), hour: readPart("hour"), minute: readPart("minute") };
}

/** Formatiert einen Kalendertag als „JJJJ-MM-TT“; Überläufe wie Tag 32 rollen in den nächsten Monat */
export function formatDay(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.toISOString().slice(0, 10);
}

export function createBerlinDate(day, hour) {
  const [year, month, dayOfMonth] = day.split("-").map(Number);
  const guessedTime = Date.UTC(year, month - 1, dayOfMonth, hour);
  const berlinDate = splitBerlinDate(new Date(guessedTime));
  const shownTime = Date.UTC(berlinDate.year, berlinDate.month - 1, berlinDate.day, berlinDate.hour, berlinDate.minute);
  return new Date(guessedTime - (shownTime - guessedTime));
}

// Texte
export function formatReleaseMoment(moment) {
  const berlinDate = splitBerlinDate(moment);
  if (berlinDate.hour === releaseHour && berlinDate.minute === 0) return formatReleaseDay(formatDay(berlinDate.year, berlinDate.month, berlinDate.day));
  const text = new Intl.DateTimeFormat("de-DE", {
    timeZone: berlinTimeZone,
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(moment);
  return `${text} Uhr`;
}

export function formatReleaseDay(day) {
  const text = new Intl.DateTimeFormat("de-DE", {
    timeZone: berlinTimeZone,
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(createBerlinDate(day, releaseHour));
  return `${text} um ${releaseHour} Uhr`;
}

/** Beschreibt, wann „Frühestmöglich“ freigibt: sofort oder am nächsten möglichen Freigabetag */
export function describeEarliestRelease(isDelayActive) {
  return isDelayActive ? formatReleaseDay(findEarliestReleaseDay(true)) : "sofort nach dem Upload";
}

export function describeUploadOutcome(upload, songName, isSongPending) {
  if (!upload.isUpdate) {
    const isImmediate = upload.releaseAt ? isReleased(upload.releaseAt) : !upload.releaseDay;
    if (isImmediate) return `„${songName}“ ist sofort freigegeben und erscheint beim nächsten Abgleich in der App.`;
    return `„${songName}“ erscheint am ${upload.releaseAt ? formatReleaseMoment(upload.releaseAt) : formatReleaseDay(upload.releaseDay)} in der App.`;
  }
  if (!upload.hasRowChanges) return `Verlag und Link von „${songName}“ sind geändert und gelten sofort.`;
  if (!upload.releaseAt) return `Die Änderungen an „${songName}“ sind gespeichert.`;
  if (isSongPending) return `Die Änderungen gelten sofort. „${songName}“ erscheint am ${formatReleaseMoment(upload.releaseAt)} in der App.`;
  if (isReleased(upload.releaseAt)) return `Die Änderungen an „${songName}“ sind sofort freigegeben und erscheinen beim nächsten Abgleich in der App.`;
  return `Die Änderungen an „${songName}“ erscheinen am ${formatReleaseMoment(upload.releaseAt)} in der App. Bis dahin bleibt der alte Stand sichtbar.`;
}

/** Prüft, ob [releaseAt] erreicht ist, mit Spielraum für eine falsch gehende Browseruhr */
function isReleased(releaseAt) {
  return releaseAt.getTime() <= Date.now() + clockToleranceMilliseconds;
}

export function describePendingSong(songName, releaseAt, isDelayActive) {
  const dateRule = isDelayActive
    ? "Ändern sich Noten, Playbacks oder Einzähler, rückt die Freigabe auf frühestens 24 Stunden danach, ein späterer Termin bleibt."
    : "Der Termin bleibt.";
  return `„${songName}“ wartet noch auf seine Freigabe am ${formatReleaseMoment(releaseAt)}. Die Änderungen gelten deshalb sofort. ${dateRule}`;
}

// Warteliste
/** Prüft, ob der Song mit [songId] laut Warteliste noch auf seine erste Freigabe wartet, unabhängig von der Browseruhr */
export function isNewSongPending(pendingReleases, songId) {
  return pendingReleases.some((pendingRelease) => pendingRelease.is_new_song && pendingRelease.song_id === songId);
}

export function describeReleaseContents(pendingRelease) {
  const contents = [
    [pendingRelease.sheet_music, "Noten", "Noten"],
    [pendingRelease.playbacks, "Playback", "Playbacks"],
    [pendingRelease.count_ins, "Einzähler", "Einzähler"],
  ];
  const texts = contents.filter(([count]) => count > 0).map(([count, singular, pluralForm]) => `${count} ${count === 1 ? singular : pluralForm}`);
  return texts.length > 0 ? texts.join(" · ") : "–";
}
