/*
 * Local mode (PC offline build) — the local dataset.
 *
 * Design doc §7: the dataset is the ONLY source of truth and lives in its
 * own IndexedDB database `tweb-local-mode`, fully separate from tweb's
 * per-account caches (`tweb-account-N`). tweb's state/storages can be reset
 * by version migration or the CHANGED_USER step in loadState; the dataset
 * must never be collateral damage, and anything in the render caches can be
 * rebuilt from here (getDialogs / getHistory handlers do exactly that).
 *
 * This is a deliberately small raw-IndexedDB wrapper instead of tweb's IDB
 * class (src/lib/files/idb.ts): that class is bound to tweb's own Database
 * config types and upgrade/reload machinery, which the local dataset must
 * stay independent from.
 *
 * Stores (DB version 2; version 1 had only the first four):
 * - users:    TL User objects, keyPath 'id'
 * - chats:    TL Chat objects, keyPath 'id'
 * - dialogs:  local dialog records {peerId, topMessageId, unreadCount, date,
 *             readInboxMaxId?, readOutboxMaxId?}, keyPath 'peerId'
 *             (TL Dialog objects are built from these by the dialog handlers)
 * - messages: {key: `${peerId}:${id}`, peerId, id, randomId?, message},
 *             keyPath 'key', index 'byPeer' on 'peerId'
 * - meta:     small keyed records, keyPath 'key' — the id/pts counters
 *             ({key: 'counters', userSeq, chatSeq, fileSeq, pts}) and the
 *             contact id set ({key: 'contactIds', ids: number[]}). The
 *             counters moved here in phase 2: the handlers run in the
 *             SharedWorker, which has no localStorage; the phase-1
 *             localStorage counters in seed.ts only ever served the main
 *             thread's first-run seed and are not read by the worker.
 * - files:    local file bodies {id, mime, bytes: ArrayBuffer, size, mtime},
 *             keyPath 'id' — avatar originals served by the upload.getFile
 *             handler (design doc §4, scheme A)
 */

const DB_NAME = 'tweb-local-mode';
const DB_VERSION = 2;

export const LOCAL_STORES = {
  users: 'users',
  chats: 'chats',
  dialogs: 'dialogs',
  messages: 'messages',
  meta: 'meta',
  files: 'files'
} as const;

export type LocalStoreName = typeof LOCAL_STORES[keyof typeof LOCAL_STORES];

export type LocalDialogRecord = {
  peerId: number,
  topMessageId: number,
  unreadCount: number,
  date: number,
  readInboxMaxId?: number,
  readOutboxMaxId?: number
};

export type LocalMessageRecord = {
  key: string,
  peerId: number,
  id: number,
  randomId?: string,
  message: any
};

export type LocalFileRecord = {
  id: number,
  mime: string,
  bytes: ArrayBuffer,
  size: number,
  mtime: number
};

/** The single counters record in the meta store. pts starts at 1 so it
 * matches the phase-1 updates.getState answer and stays in lockstep with
 * apiUpdatesManager's updatesState.pts (see localApi.ts). */
export type LocalCountersRecord = {
  key: 'counters',
  userSeq: number,
  chatSeq: number,
  fileSeq: number,
  pts: number
};

export type LocalContactIdsRecord = {
  key: 'contactIds',
  ids: number[]
};

let dbPromise: Promise<IDBDatabase> | undefined;

function openDb(): Promise<IDBDatabase> {
  return dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if(!db.objectStoreNames.contains(LOCAL_STORES.users)) {
        db.createObjectStore(LOCAL_STORES.users, {keyPath: 'id'});
      }
      if(!db.objectStoreNames.contains(LOCAL_STORES.chats)) {
        db.createObjectStore(LOCAL_STORES.chats, {keyPath: 'id'});
      }
      if(!db.objectStoreNames.contains(LOCAL_STORES.dialogs)) {
        db.createObjectStore(LOCAL_STORES.dialogs, {keyPath: 'peerId'});
      }
      if(!db.objectStoreNames.contains(LOCAL_STORES.messages)) {
        const messagesStore = db.createObjectStore(LOCAL_STORES.messages, {keyPath: 'key'});
        messagesStore.createIndex('byPeer', 'peerId', {unique: false});
      }
      if(!db.objectStoreNames.contains(LOCAL_STORES.meta)) {
        db.createObjectStore(LOCAL_STORES.meta, {keyPath: 'key'});
      }
      if(!db.objectStoreNames.contains(LOCAL_STORES.files)) {
        db.createObjectStore(LOCAL_STORES.files, {keyPath: 'id'});
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function runRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(
  storeName: LocalStoreName,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => Promise<T> | T
): Promise<T> {
  const db = await openDb();
  const tx = db.transaction(storeName, mode);
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });

  const result = await fn(tx.objectStore(storeName));
  await done;
  return result;
}

export const LocalDb = {
  put(storeName: LocalStoreName, value: any): Promise<void> {
    return withStore(storeName, 'readwrite', (store) => runRequest(store.put(value))).then(() => undefined);
  },

  putAll(storeName: LocalStoreName, values: any[]): Promise<void> {
    return withStore(storeName, 'readwrite', async(store) => {
      await Promise.all(values.map((value) => runRequest(store.put(value))));
    });
  },

  get<T = any>(storeName: LocalStoreName, key: IDBValidKey): Promise<T | undefined> {
    return withStore(storeName, 'readonly', (store) => runRequest<T | undefined>(store.get(key) as IDBRequest<T | undefined>));
  },

  getAll<T = any>(storeName: LocalStoreName): Promise<T[]> {
    return withStore(storeName, 'readonly', (store) => runRequest<T[]>(store.getAll() as IDBRequest<T[]>));
  },

  delete(storeName: LocalStoreName, key: IDBValidKey): Promise<void> {
    return withStore(storeName, 'readwrite', (store) => runRequest(store.delete(key))).then(() => undefined);
  },

  clear(storeName: LocalStoreName): Promise<void> {
    return withStore(storeName, 'readwrite', (store) => runRequest(store.clear())).then(() => undefined);
  },

  getMessagesByPeer(peerId: number): Promise<LocalMessageRecord[]> {
    return withStore(LOCAL_STORES.messages, 'readonly', (store) => {
      const index = store.index('byPeer');
      return runRequest<LocalMessageRecord[]>(index.getAll(IDBKeyRange.only(peerId)) as IDBRequest<LocalMessageRecord[]>);
    });
  },

  messageKey(peerId: number, messageId: number): string {
    return `${peerId}:${messageId}`;
  }
};
