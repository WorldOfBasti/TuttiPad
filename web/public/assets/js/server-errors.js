export const maxFileBytes = 10 * 1024 * 1024;

// Both servers return English text. Keep the German UI independent of the backend.
const messages = new Map([
  ['File too large.', 'Datei zu groß.'],
  ['Choose a PDF, PNG or JPEG file.', 'PDF, PNG oder JPEG wählen.'],
  ['Missing file or file name.', 'Datei oder Dateiname fehlt.'],
  ['Maximum file size is 10 MiB.', 'Maximal 10 MiB pro Datei.'],
  ['Choose between 1 and 32 parts.', '1 bis 32 Stimmen wählen.'],
  ['Missing file.', 'Datei fehlt.'],
  ['Maximum size per piece is 50 MiB.', 'Maximal 50 MiB pro Stück.'],
  ['Only the leader can change this.', 'Nur die Leitung kann das ändern.'],
  ['The piece has changed.', 'Das Stück wurde gewechselt.'],
  ['No file available.', 'Keine Datei.'],
  ['Unknown action.', 'Unbekannte Aktion.'],
  ['Join the rehearsal first.', 'Zuerst der Probe beitreten.'],
  ['This rehearsal already has a leader.', 'Die Probe hat bereits eine Leitung.'],
  ['Rejoin the rehearsal.', 'Erneut beitreten.'],
  ['Unknown role.', 'Unbekannte Rolle.'],
  ['The piece title is too long.', 'Der Stücktitel ist zu lang.'],
  ['Invalid page position.', 'Ungültige Seitenposition.'],
  ['Could not read the file.', 'Lesefehler.'],
  ['Invalid file name.', 'Ungültiger Dateiname.'],
  ['File is empty.', 'Datei ist leer.'],
  ['Maximum size is 10 MiB per file and 50 MiB per piece.', 'Maximal 10 MiB pro Datei und 50 MiB pro Stück.'],
  ['Invalid file selection.', 'Ungültige Dateiauswahl.'],
  ['Upload in progress.', 'Übertragung läuft.'],
  ['Invalid piece title.', 'Ungültiger Stücktitel.'],
  ['Piece too large.', 'Stück zu groß.'],
  ['Could not write the file. Check the USB drive.', 'Schreibfehler. USB-Stick prüfen.'],
  ['The leader has changed.', 'Leitung hat gewechselt.'],
  ['Only available on the local rehearsal network.', 'Nur im lokalen Probennetz.'],
  ['Invalid tab ID.', 'Ungültige Tab-ID.'],
  ['Rehearsal is full.', 'Probe voll.'],
  ['Invalid request.', 'Ungültige Anfrage.'],
  ['You are not the leader.', 'Keine Leitung.'],
]);

export async function responseError(response) {
  const message = (await response.text()).trim();
  const error = new Error(messages.get(message) ?? 'Die Anfrage ist fehlgeschlagen.');
  error.status = response.status;
  return error;
}
