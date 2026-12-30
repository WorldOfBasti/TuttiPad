const db = new Promise((resolve, reject) => {
  // Keep the original database name so existing scores, setlists and annotations stay accessible.
  const request = indexedDB.open('dokumentsync', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('documents');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function read(key) {
  const database = await db;
  return new Promise((resolve, reject) => {
    const req = database.transaction('documents').objectStore('documents').get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function write(key, value) {
  const database = await db;
  return new Promise((resolve, reject) => {
    const tx = database.transaction('documents', 'readwrite');
    const records = tx.objectStore('documents');
    let result, failure;
    function save(next) {
      try {
        result = next();
        records.put(result, key);
      } catch (error) {
        failure = error;
        tx.abort();
      }
    }
    if (typeof value === 'function') {
      const request = records.get(key);
      request.onsuccess = () => save(() => value(request.result || [], records));
    } else save(() => value);
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure || tx.error || new Error('Speichern abgebrochen'));
  });
}

export const readDocument = () => read('current');
export const saveDocument = value => write('current', value);
export const readSetlist = async () => await read('setlist') || [];
export const editSetlist = edit => write('setlist', edit);
export const readPieceFiles = id => read('setlist:' + id);
export const addPiece = (piece, files) => write('setlist', (list, records) => {
  records.put(files, 'setlist:' + piece.id);
  return [...list, piece];
});
export const removePiece = id => write('setlist', (list, records) => {
  records.delete('setlist:' + id);
  return list.filter(piece => piece.id !== id);
});
export const readAnnotations = async fingerprint => await read('annotations:' + fingerprint) || [];
export const editAnnotations = (fingerprint, edit) => write('annotations:' + fingerprint, edit);
export const readLibraries = async () => await read('libraries') || [];
export const editLibraries = edit => write('libraries', edit);
