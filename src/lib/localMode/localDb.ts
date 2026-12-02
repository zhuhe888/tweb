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
 * Stores (DB version 3; version 1 had only the first four, version 2
 * added files/meta as documented in the phase-2 reports):
 * - users:    TL User objects, keyPath 'id'
 * - chats:    TL Chat objects, keyPath 'id'
 * - dialogs:  local dialog records {peerId, topMessageId, unreadCount, date,
 *             readInboxMaxId?, readOutboxMaxId?}, keyPath 'peerId'
 *             (TL Dialog objects are built from these by the dialog handlers)
 * - messages: {key: `${peerId}:${id}`, peerId, id, randomId?, message},
 *             keyPath 'key', index 'byPeer' on 'peerId'
 * - meta:     small keyed records, keyPath 'key' — the id/pts counters
 *             ({key: 'counters', userSeq, chatSeq, fileSeq, msgSeq, pts})
 *             and the contact id set ({key: 'contactIds', ids: number[]}).
 *             The counters moved here in phase 2: the handlers run in the
 *             SharedWorker, which has no localStorage; the phase-1
 *             localStorage counters in seed.ts only ever served the main
 *             thread's first-run seed and are not read by the worker.
 * - files:    local file bodies {id, mime, bytes: ArrayBuffer, size, mtime},
 *             keyPath 'id' — avatar originals served by the upload.getFile
 *             handler (design doc §4, scheme A)
 * - stories:  phase 3 — local story items {key: `${peerId}:${id}`, peerId,
 *             id, item}, keyPath 'key', index 'byPeer' on 'peerId'. The
 *             item is a TL StoryItem built by the local layer; the profile
 *             stories path (stories.getPeerStories) serves them back.
 *             DB version 3 adds only this store; the upgrade branch below
 *             creates any missing store, so v1/v2 profiles keep every
 *             existing record untouched.
 *
 * Open hardening (phase-2A fix): the open request carries an onblocked
 * logger and a hard timeout, and every connection we hand out closes
 * itself on versionchange. An IndexedDB upgrade (v1 -> v2 here) waits
 * for every older-version connection to close; a connection opened by
 * an older build — e.g. a phase-1 tab of the same origin still alive in
 * the browser, whose localDb set no versionchange handler — therefore
 * blocked the v2 open forever, the cached open promise never settled,
 * and every dataset-backed handler hung with it (the add-contact popup
 * sat grey and silent: no resolve, no reject, no write). Now a blocked
 * open fails loudly after DB_OPEN_TIMEOUT_MS with a plain 400-shaped
 * error (never 401/406 — see the red line in localApi.ts), the cached
 * promise is forgotten so the next call retries, and our own
 * connections can never block the next build's upgrade the same way.
 */

import makeError from '@helpers/makeError';
import {logger} from '@lib/logger';

const log = logger('LOCAL-DB');

/** A healthy local open (create or upgrade) settles in milliseconds;
 * anything beyond this is a blocked versionchange, not a slow disk. */
const DB_OPEN_TIMEOUT_MS = 5000;

function dbBlockedError() {
  const error = makeError('LOCAL_DB_BLOCKED' as ErrorType, 'Local mode: the local database could not be opened (blocked or timed out)');
  // * a plain 400: ApiManager's rejectPromise must never mistake a local
  // * storage problem for a dead session (401/406 would log the seed out)
  error.code = 400;
  return error;
}

const DB_NAME = 'tweb-local-mode';
const DB_VERSION = 3;

export const LOCAL_STORES = {
  users: 'users',
  chats: 'chats',
  dialogs: 'dialogs',
  messages: 'messages',
  meta: 'meta',
  files: 'files',
  stories: 'stories'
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
  message: any,
  /** phase 3: this account's own quick reactions (Reaction objects), replaced wholesale by messages.sendReaction */
  ownReactions?: any[]
};

export type LocalFileRecord = {
  id: number,
  mime: string,
  bytes: ArrayBuffer,
  size: number,
  mtime: number
};

/** Phase 3: one local story. `item` is the TL StoryItem.storyItem the
 * stories handlers hand back; the media inside it references the files
 * store like any other local photo. */
export type LocalStoryRecord = {
  key: string,
  peerId: number,
  id: number,
  item: any
};

/** The single counters record in the meta store. pts starts at 1 so it
 * matches the phase-1 updates.getState answer and stays in lockstep with
 * apiUpdatesManager's updatesState.pts (see localApi.ts). */
export type LocalCountersRecord = {
  key: 'counters',
  userSeq: number,
  chatSeq: number,
  fileSeq: number,
  /** fix3: account-wide message id sequence (see localApi.ts
   * nextMessageId). Absent on profiles created before fix3; localApi
   * seeds it once from the highest stored message id. */
  msgSeq?: number,
  pts: number
};

export type LocalContactIdsRecord = {
  key: 'contactIds',
  ids: number[]
};

let dbPromise: Promise<IDBDatabase> | undefined;

function openDb(): Promise<IDBDatabase> {
  if(dbPromise) {
    return dbPromise;
  }

  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;

    const forget = () => {
      if(dbPromise === promise) {
        dbPromise = undefined;
      }
    };

    const fail = (err: any) => {
      if(settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      forget();
      reject(err);
    };

    // * The watchdog for the blocked-upgrade case described in the file
    // * header: onblocked alone does not settle anything (the blocker
    // * may still close in time), so the timeout is what turns an
    // * endless silent wait into a loud, retryable failure.
    const timer = setTimeout(() => {
      log.error('opening the local database timed out — a stale connection from another tab or an older build is probably blocking the upgrade');
      fail(dbBlockedError());
    }, DB_OPEN_TIMEOUT_MS);

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onblocked = () => {
      log.warn('opening the local database is blocked by another connection (version upgrade pending)');
    };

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
      if(!db.objectStoreNames.contains(LOCAL_STORES.stories)) {
        const storiesStore = db.createObjectStore(LOCAL_STORES.stories, {keyPath: 'key'});
        storiesStore.createIndex('byPeer', 'peerId', {unique: false});
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      if(settled) {
        // * this attempt already timed out and was forgotten; do not
        // * leak a connection nobody is waiting for (an idle open
        // * connection is exactly what blocks future upgrades)
        db.close();
        return;
      }
      settled = true;
      clearTimeout(timer);

      // * Never be the connection that blocks the NEXT upgrade (the
      // * phase-1 build was, for this one): when another tab or worker
      // * asks for a higher version, close and forget this connection
      // * so its open can proceed — and so our next call reopens at the
      // * new version instead of running on a dead handle.
      db.onversionchange = () => {
        db.close();
        forget();
      };

      resolve(db);
    };

    request.onerror = () => fail(request.error);
  });

  dbPromise = promise;
  return promise;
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

  getStoriesByPeer(peerId: number): Promise<LocalStoryRecord[]> {
    return withStore(LOCAL_STORES.stories, 'readonly', (store) => {
      const index = store.index('byPeer');
      return runRequest<LocalStoryRecord[]>(index.getAll(IDBKeyRange.only(peerId)) as IDBRequest<LocalStoryRecord[]>);
    });
  },

  storyKey(peerId: number, storyId: number): string {
    return `${peerId}:${storyId}`;
  },

  messageKey(peerId: number, messageId: number): string {
    return `${peerId}:${messageId}`;
  }
};
