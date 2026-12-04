/*
 * Local mode (PC offline build) — the invokeApi interception layer.
 *
 * ApiManager.invokeApi (src/lib/appManagers/apiManager.ts) is the single
 * funnel for every MTProto call (design doc §2.1: invokeApiSingle /
 * SingleProcess / Cacheable / Hashable / After all end up there, and the
 * managers live in the SharedWorker, so intercepting in the worker-side
 * ApiManager covers the whole app). When the account is a local one, calls
 * are dispatched here and answered from the local dataset (localDb.ts);
 * no networker is ever created and the authorizer never runs.
 *
 * How the worker side knows the account is local: createManagers.ts calls
 * apiManager.setUserAuth(userId) for a restored session, which dispatches
 * 'user_auth' and sets rootScope.myId (rootScope.ts). ApiManager.invokeApi
 * therefore gates on `isLocalUserId(this.rootScope.myId)` — a real account's
 * id is never in the local segment, so real accounts are untouched.
 *
 * RED LINE (design doc §2.2): a local handler must NEVER produce a 401/406
 * error — ApiManager's rejectPromise treats 401 SESSION_REVOKED / 406
 * AUTH_KEY_DUPLICATED as a dead session and calls logOut(), which would
 * wipe the seed. Unhandled methods reject with a plain 400 and are logged
 * loudly; the workflow is to boot, read those logs, and add handlers
 * (risk R1 in the design doc).
 *
 * Phase 2 additions on top of the phase-1 boot set:
 * - The dataset becomes writable: contacts (getContacts / importContacts /
 *   addContact / deleteContacts), dialogs assembled from the dialogs store
 *   (getDialogs with offset pagination, getPeerDialogs), history
 *   (getHistory), sending (sendMessage -> updateShortSentMessage),
 *   readHistory, basic groups (messages.createChat) and avatar downloads
 *   (upload.getFile for inputPeerPhotoFileLocation).
 * - Every local write lands in the dataset FIRST and is then pushed through
 *   the native pipeline (design doc §3.4 — the structural fix for the
 *   Android build's "created but never shown" bug): sendMessage relies on
 *   the manager's own updateShortSentMessage handling, peer replies go
 *   through processLocalUpdate(updateNewMessage), and brand-new dialogs
 *   are materialized with the same reloadConversation -> getPeerDialogs
 *   path the real client uses for a message from an unknown dialog.
 * - Pipeline access: this module is a leaf and cannot import the managers;
 *   ApiManager hands over the two entry points via setLocalModeHooks()
 *   from inside the local branch of invokeApi, before delegating the call,
 *   so the hooks are always set by the time any handler runs.
 * - pts coherence: apiUpdatesManager's processUpdate drops an
 *   updateNewMessage whose pts does not continue updatesState.pts (a hole
 *   defers it to a difference that will never contain it). All local pts
 *   values therefore come from ONE counter in the dataset's meta store:
 *   updates.getState returns it, every message-producing handler takes
 *   ++counter with pts_count 1, getPeerDialogs reports it as state.pts
 *   (reloadConversation retries forever if it differs), readHistory
 *   echoes it with pts_count 0. The counter is cached in memory after the
 *   first read so increments are synchronous and race-free; the meta
 *   store is the persistent copy.
 * - Pseudo-methods in the `localMode.*` namespace (NOT real MTProto
 *   methods): the phase-2B UI reaches them through a manager wrapper with
 *   a cast, the same invokeApi funnel and local branch serve them:
 *   localMode.createContact, localMode.setUserPremium,
 *   localMode.injectPeerMessage. See the phase-2 report.
 *
 * Phase 2B additions:
 * - The bundled Simplified Chinese pack is served locally (langpack.
 *   getLangPack / getLanguages / getLanguage / getStrings, plus
 *   help.getCountriesList which loadLangPack asks for alongside) — design
 *   doc §6; the first-run default language is set main-thread side in
 *   I18n.loadLocalLangPack.
 * - The native Settings -> Edit Profile save path works: account.
 *   updateProfile / updateUsername / checkUsername update the stored
 *   self object (the bio is kept in the meta store, see getFullUser).
 *
 * Phase 2B fix3 (group history after reload):
 * - Message ids are ACCOUNT-WIDE unique (one counter in the meta store,
 *   nextMessageId), NOT per-peer. The client keeps every legacy server id
 *   (mid < 2^32) in ONE global history storage keyed by mid alone
 *   (isGlobalHistoryMessageId + setMessageToStorage's global mirror, and
 *   getMessageFromStorage redirects history reads there), because real
 *   Telegram server ids for private chats and basic groups are unique
 *   account-wide. Per-peer ids (both peers starting at 1) made two
 *   different messages share mid 1 and mid 2: whichever peer's history
 *   was saved last won the global slot, so the other peer's bubbles
 *   showed the wrong message (or nothing) after a reload, and dialog
 *   previews crossed the same way. See PHASE2B-FIX3-REPORT.md.
 *
 * Phase 3 additions (see PHASE3-REPORT.md for the per-item account):
 * - Media: upload.saveFilePart / saveBigFilePart assemble parts in
 *   memory; messages.sendMedia / sendMultiMedia turn them into local
 *   Photo / Document objects whose ids ARE files-store ids, and
 *   upload.getFile serves inputPhotoFileLocation /
 *   inputDocumentFileLocation from the same store — one id space for
 *   every local file (avatars already used it). The peer side can send
 *   media too (localMode.injectPeerMessage with a media descriptor).
 * - Channels: channels.createChannel (broadcast + megagroup),
 *   inviteToChannel, getFullChannel, getParticipants; member lists live
 *   in the meta store.
 * - Search: messages.search / searchGlobal over the dataset.
 * - Reactions: messages.getAvailableReactions (icons = the built-in
 *   emoji documents) and messages.sendReaction persisted on the message
 *   record (ownReactions) and answered with updateMessageReactions.
 * - Wallpapers: account.getWallPapers / getWallPaper serve built-in
 *   solid/gradient wallpapers (no document needed); messages.
 *   setChatWallPaper persists the choice per peer in the meta store and
 *   the full-object handlers (users.getFullUser, messages.getFullChat,
 *   channels.getFullChannel) surface it as `wallpaper` (fix5: the layer
 *   field name — the original `chat_wallpaper` was read by nothing).
 * - Stickers: one bundled pack built from the same built-in assets
 *   (messages.getAllStickers / getStickerSet); sending a sticker is
 *   sendMedia with inputMediaDocument, resolved through the document
 *   registry every locally built document is recorded in.
 * - Emoji status: messages.getCustomEmojiDocuments serves registered
 *   documents (built-ins seeded from builtinEmoji.ts, packs imported
 *   through localMode.importEmojiPack after the assistant fetches them
 *   with the user's own Bot token); localMode.setEmojiStatus points a
 *   user's emoji_status at one.
 * - Presence: localMode.setUserStatus writes user.status (online /
 *   offline / recently) — subtitles and the dialog list read it natively.
 * - Sender switch: localMode.setSenderSwitch / getSenderSwitch keep a
 *   per-peer flag in the meta store; appMessagesManager.sendText checks
 *   it and reroutes through the inject channel (see its patch).
 * - Calls: localMode.addCallRecord writes a messageActionPhoneCall
 *   service message; the call UI itself is a local popup (the native
 *   VoIP stack is never engaged).
 * - Stories (minimal): localMode.postStory stores a photo story;
 *   stories.getPeerStories / getStoriesByID / getAllStories serve it.
 * - Contact upsert: re-creating a contact with an existing phone now
 *   OVERWRITES name / premium / avatar on the stored user (phase 3
 *   spec item 8) instead of returning it untouched.
 */

import type {Chat, Config, LangPackLanguage, Update, User} from '@layer';
import deferredPromise, {CancellablePromise} from '@helpers/cancellablePromise';
import makeError from '@helpers/makeError';
import tsNow from '@helpers/tsNow';
import App from '@config/app';
import LIMIT_DEFAULTS from '@config/limitDefaults';
import Countries from '../../countries';
import {logger} from '@lib/logger';
import {
  ZH_HANS_LANG_CODE,
  buildZhHansLangPackDifference,
  getZhHansString,
  zhHansLangPackStrings
} from '@lib/localMode/zhHansLangPack';
import {
  LOCAL_CHAT_ID_BASE,
  LOCAL_FILE_ID_BASE,
  LOCAL_FILE_SEQ_START,
  LOCAL_CHAT_SEQ_START,
  LOCAL_ID_BASE,
  LOCAL_SELF_USER_ID,
  LOCAL_USER_SEQ_START,
  isLocalUserId
} from '@lib/localMode/constants';
import {
  LocalDb,
  LocalContactIdsRecord,
  LocalCountersRecord,
  LocalDialogRecord,
  LocalMessageRecord,
  LocalStoryRecord
} from '@lib/localMode/localDb';
import {buildLocalChannel, buildLocalChat, buildLocalUser, buildSelfUser, buildUserFull, buildUserStatus, channelAccessHash, LocalUserStatusKind} from '@lib/localMode/selfUser';
import {BUILTIN_EMOJI_ASSETS} from '@lib/localMode/builtinEmoji';
import {BUILTIN_STICKER_SET} from '@lib/localMode/builtinStickers';
import {SEED_PACKS} from '@lib/localMode/seedPacks';
import {ConnectionStatus} from '@lib/mtproto/connectionStatus';

const log = logger('LOCAL-API');

/** Gate used by ApiManager.invokeApi: is this account a local-mode account? */
export function isLocalModeId(id: number | string | undefined | null): boolean {
  return isLocalUserId(id);
}

// * --- pipeline hooks (registered by ApiManager, see the header) ---

export type LocalModeHooks = {
  processLocalUpdate: (update: Update) => void,
  reloadConversation: (peerId: number) => Promise<any> | void,
  /** fix5: feed a whole Updates container through processUpdateMessage.
   * Needed by handlers whose RPC answer the managers do NOT process
   * (messages.deleteChat returns a bare Bool) but whose effect the
   * frontend only learns from updates — the same push the real server
   * sends alongside the answer. */
  processUpdateMessage?: (updates: any) => void,
  /** fix6: drop a peer from the account's persisted recentlyClosedChats
   * list (appUsersManager). Deleting a chat locally clears the backend
   * stores, but the chat-tips carousel rebuilds a row for every peer in
   * that list from its shell in the peers storage — a deleted group or
   * channel resurfaced there after reload (twtest11 item 2). */
  forgetRecentlyClosedChat?: (peerId: number) => void,
  /** phase 3: dispatch a 'connection_status_change' payload on rootScope
   * (see announceLocalConnected) */
  dispatchConnectionStatus?: (status: any) => void
};

let localHooks: LocalModeHooks | undefined;

export function setLocalModeHooks(hooks: LocalModeHooks) {
  localHooks = hooks;
}

function notImplementedError(method: string) {
  const error = makeError('LOCAL_MODE_NOT_IMPLEMENTED' as ErrorType, `Local mode: unhandled method ${method}`);
  error.code = 400;
  return error;
}

function badRequestError(type: string, message: string) {
  const error = makeError(type as ErrorType, message);
  error.code = 400;
  return error;
}

// * --- counters: in-memory runtime copy over the meta store record ---

let countersPromise: Promise<LocalCountersRecord> | undefined;
let countersCache: LocalCountersRecord | undefined;

function ensureCounters(): Promise<LocalCountersRecord> {
  return countersPromise ??= (async() => {
    const stored = await LocalDb.get<LocalCountersRecord>('meta', 'counters');
    countersCache = stored || {
      key: 'counters',
      userSeq: LOCAL_USER_SEQ_START,
      chatSeq: LOCAL_CHAT_SEQ_START,
      fileSeq: LOCAL_FILE_SEQ_START,
      msgSeq: 0,
      pts: 1
    };
    if(!stored) {
      await LocalDb.put('meta', countersCache);
    } else {
      // * fix7 (A1): heal a counters record that lags the stored
      // * messages. persistCounters used to be fire-and-forget, so an
      // * app close (or a swallowed put failure) between taking an id
      // * and the counters write landing left the stored counters
      // * BELOW ids already persisted in the messages store; the next
      // * launch then re-issued those ids and new sends overwrote /
      // * collided with existing messages — the "second or third send
      // * after a restart dies like the network is gone" defect. The
      // * stored messages are the ground truth: never let msgSeq sit
      // * below their max id, and keep pts ahead of it too (pts was
      // * issued alongside those ids; a forward jump is the standard
      // * difference-recovery shape and is harmless).
      const records = await LocalDb.getAll<LocalMessageRecord>('messages');
      const maxId = records.reduce((acc, record) => Math.max(acc, record.id), 0);
      if(maxId > (countersCache.msgSeq || 0)) {
        countersCache.msgSeq = maxId;
        if(countersCache.pts <= maxId) {
          countersCache.pts = maxId + 1;
        }
        await LocalDb.put('meta', {...countersCache});
      }
    }
    return countersCache;
  })().catch((err) => {
    countersPromise = undefined;
    throw err;
  });
}

/** fix7 (A1): the counters write is awaited by every id-taking path
 * BEFORE the id is used (persist-before-use). A crash can now only
 * waste an id (a harmless gap), never re-issue one: a stored message
 * can no longer carry an id above the stored counters. Failures are
 * still swallowed — a failed counters write must not fail the send
 * itself; the ensureCounters heal above repairs the lag on the next
 * launch instead. */
function persistCounters(): Promise<void> {
  if(!countersCache) {
    return Promise.resolve();
  }
  return LocalDb.put('meta', {...countersCache}).catch(() => {});
}

async function nextUserId(): Promise<number> {
  const counters = await ensureCounters();
  const seq = counters.userSeq;
  counters.userSeq = seq + 1;
  await persistCounters();
  return LOCAL_ID_BASE + seq;
}

async function nextChatId(): Promise<number> {
  const counters = await ensureCounters();
  const seq = counters.chatSeq;
  counters.chatSeq = seq + 1;
  await persistCounters();
  return LOCAL_CHAT_ID_BASE + seq;
}

async function nextFileId(): Promise<number> {
  const counters = await ensureCounters();
  const seq = counters.fileSeq;
  counters.fileSeq = seq + 1;
  await persistCounters();
  return LOCAL_FILE_ID_BASE + seq;
}

/** Advance the shared pts sequence (see the header for why it is shared). */
async function nextPts(): Promise<number> {
  const counters = await ensureCounters();
  counters.pts += 1;
  await persistCounters();
  return counters.pts;
}

async function currentPts(): Promise<number> {
  const counters = await ensureCounters();
  return counters.pts;
}

// * --- contact id set (meta store, in-memory cached) ---

let contactIdsPromise: Promise<Set<number>> | undefined;
let contactIdsCache: Set<number> | undefined;

function ensureContactIds(): Promise<Set<number>> {
  return contactIdsPromise ??= (async() => {
    const stored = await LocalDb.get<LocalContactIdsRecord>('meta', 'contactIds');
    contactIdsCache = new Set(stored?.ids || []);
    return contactIdsCache;
  })().catch((err) => {
    contactIdsPromise = undefined;
    throw err;
  });
}

function persistContactIds() {
  if(contactIdsCache) {
    const record: LocalContactIdsRecord = {key: 'contactIds', ids: [...contactIdsCache]};
    LocalDb.put('meta', record).catch(() => {});
  }
}

// * --- self seed ---

let selfSeededPromise: Promise<void> | undefined;

/** Make sure the self user exists in the dataset (idempotent).
 * Phase 3 reconciliation: an existing record is kept (name / photo /
 * premium are user state), but the structural `pFlags.self` marker is
 * restored if a pre-phase-2 record somehow lacks it — several native
 * paths (the account menu, premium propagation) key off it, and its
 * absence is never a deliberate user choice, unlike the premium flag,
 * which the assistant toggles and which is therefore left exactly as
 * stored. */
function ensureSelfInDb(): Promise<void> {
  return selfSeededPromise ??= (async() => {
    const existing = await LocalDb.get<any>('users', LOCAL_SELF_USER_ID);
    if(!existing) {
      await LocalDb.put('users', buildSelfUser());
    } else if(!existing.pFlags?.self) {
      existing.pFlags = {...existing.pFlags, self: true};
      await LocalDb.put('users', existing);
    }
  })().catch((err) => {
    selfSeededPromise = undefined;
    throw err;
  });
}

function nowDate(): number {
  return tsNow(true);
}

// * --- fake config (phase 1, unchanged) ---

function buildConfig(): Config.config {
  const now = nowDate();
  return {
    _: 'config',
    pFlags: {},
    date: now,
    expires: now + 86400,
    test_mode: false,
    this_dc: 2,
    dc_options: [],
    dc_txt_domain_name: 'apv2.stel.com',
    chat_size_max: 200,
    megagroup_size_max: 200000,
    forwarded_count_max: 100,
    online_update_period_ms: 210000,
    offline_blur_timeout_ms: 5000,
    offline_idle_timeout_ms: 30000,
    online_cloud_timeout_ms: 300000,
    notify_cloud_delay_ms: 30000,
    notify_default_delay_ms: 1500,
    push_chat_period_ms: 60000,
    push_chat_limit: 2,
    edit_time_limit: 172800,
    revoke_time_limit: 2147483647,
    revoke_pm_time_limit: 2147483647,
    rating_e_decay: 2419200,
    stickers_recent_limit: 30,
    channels_read_media_period: 86400,
    call_receive_timeout_ms: 20000,
    call_ring_timeout_ms: 90000,
    call_connect_timeout_ms: 30000,
    call_packet_timeout_ms: 10000,
    me_url_prefix: 'https://t.me/',
    gif_search_username: 'gif',
    venue_search_username: 'foursquare',
    img_search_username: 'bing',
    caption_length_max: 1024,
    message_length_max: 4096,
    webfile_dc_id: 4,
    // * fix5: appReactionsManager.getQuickReaction reads
    // * reactions_default off the config and casts the result straight
    // * to a Reaction; with the field absent it returned undefined and
    // * unshiftQuickReactionInner crashed reading `._` of it whenever a
    // * context menu asked for the quick reaction (twtest10 pageerror).
    reactions_default: {_: 'reactionEmoji', emoticon: '👍'}
  };
}

// * --- peer conversion (mirrors appPeersManager.getOutputPeer / getPeerId) ---

function inputUserToId(input: any): number | undefined {
  if(!input) return undefined;
  if(input._ === 'inputUserSelf') return LOCAL_SELF_USER_ID;
  if(input.user_id !== undefined) return +input.user_id;
  return undefined;
}

/** InputPeer -> peerId, following getPeerId: users positive, chats negative. */
function inputPeerToPeerId(input: any): number | undefined {
  if(!input) return undefined;
  switch(input._) {
    case 'inputPeerSelf':
      return LOCAL_SELF_USER_ID;
    case 'inputPeerUser':
    case 'inputPeerUserFromMessage':
      return +input.user_id;
    case 'inputPeerChat':
      return -Math.abs(+input.chat_id);
    case 'inputPeerChannel':
    case 'inputPeerChannelFromMessage':
      return -Math.abs(+input.channel_id);
    default:
      return undefined;
  }
}

/** peerId -> output Peer; a negative peerId is a peerChannel only when the
 * stored chat object is a channel (getOutputPeer decides the same way). */
async function outputPeer(peerId: number): Promise<any> {
  if(peerId >= 0) {
    return {_: 'peerUser', user_id: peerId};
  }

  const chatId = Math.abs(peerId);
  const chat = await LocalDb.get<any>('chats', chatId);
  return chat?._ === 'channel' ?
    {_: 'peerChannel', channel_id: chatId} :
    {_: 'peerChat', chat_id: chatId};
}

function peerUserPeer(userId: number): any {
  return {_: 'peerUser', user_id: userId};
}

// * --- dataset access helpers ---

async function resolveUser(id: number | undefined): Promise<User.user | undefined> {
  if(id === undefined) return undefined;
  // * the stored object wins (phase 2B may have set a photo / premium on
  // * self); the canonical builder is only the first-run fallback
  const stored = await LocalDb.get<User.user>('users', id);
  if(stored) {
    return stored;
  }
  return id === LOCAL_SELF_USER_ID ? buildSelfUser() : undefined;
}

/** Heal a stored channel record in place (fix4): channels created before
 * the access_hash / pts fix carry access_hash 0 (which collapses every
 * InputChannel to inputChannelEmpty in appChatsManager.getChannelInput)
 * and no pts (which makes apiUpdatesManager.addChannelState throw).
 * Both fields are derived deterministically from the id, so healing on
 * read is exact — no migration pass needed. Returns true when the record
 * changed and should be persisted. */
function healLocalChannel(chat: any): boolean {
  if(!chat || chat._ !== 'channel') {
    return false;
  }
  let dirty = false;
  if(!chat.access_hash) {
    chat.access_hash = channelAccessHash(chat.id);
    dirty = true;
  }
  if(!chat.pts) {
    chat.pts = 1;
    dirty = true;
  }
  return dirty;
}

async function resolveChat(id: number | undefined): Promise<Chat.chat | Chat.channel | undefined> {
  if(id === undefined) return undefined;
  const chat = await LocalDb.get<any>('chats', id);
  if(healLocalChannel(chat)) {
    await LocalDb.put('chats', chat).catch(() => {});
  }
  return chat;
}

/** All dataset peers; the local dataset is small by construction, and
 * saveApiResult dedups — handlers attach these to composite results so the
 * native pipeline can resolve every referenced peer. */
async function datasetPeers(): Promise<{users: User.user[], chats: any[]}> {
  const [users, chats] = await Promise.all([
    LocalDb.getAll<User.user>('users'),
    LocalDb.getAll<any>('chats')
  ]);
  // * in-memory heal is enough here: every response rebuilds the objects,
  // * and resolveChat persists the fix on the record itself (fix4)
  for(const chat of chats) {
    healLocalChannel(chat);
  }
  return {users, chats};
}

function phoneDigits(phone: string | undefined): string {
  return (phone || '').replace(/\D/g, '');
}

async function findUserByPhone(phone: string): Promise<User.user | undefined> {
  const digits = phoneDigits(phone);
  if(!digits) return undefined;
  const users = await LocalDb.getAll<User.user>('users');
  return users.find((user) => user.id !== LOCAL_SELF_USER_ID && phoneDigits(user.phone) === digits);
}

// * --- messages & dialogs in the dataset ---

/** Account-wide monotonically increasing message id (fix3). It MUST be
 * global, not per-peer: the client stores every legacy server id in one
 * global history storage keyed by mid alone (see the header note), so
 * two peers handing out the same ids made their messages overwrite each
 * other there. One counter in the meta store, same pattern as userSeq /
 * chatSeq / fileSeq. Profiles created before fix3 have no msgSeq field:
 * it is seeded once from the highest id already stored, so new ids never
 * collide with stored ones (stored colliding pairs from the old per-peer
 * scheme stay colliding — only fresh profiles are fully clean).
 * The seeding runs behind a single-flight promise so concurrent callers
 * cannot allocate the same first id; after that the increment is
 * synchronous on the cached counters object, like nextChatId. */
let msgSeqSeedPromise: Promise<void> | undefined;

async function nextMessageId(): Promise<number> {
  const counters = await ensureCounters();
  if(counters.msgSeq === undefined) {
    msgSeqSeedPromise ??= (async() => {
      const records = await LocalDb.getAll<LocalMessageRecord>('messages');
      const max = records.reduce((acc, record) => Math.max(acc, record.id), 0);
      counters.msgSeq = max;
      await persistCounters();
    })();
    await msgSeqSeedPromise;
  }
  counters.msgSeq += 1;
  await persistCounters();
  return counters.msgSeq;
}

async function ensureDialogRecord(peerId: number, date: number): Promise<LocalDialogRecord> {
  const existing = await LocalDb.get<LocalDialogRecord>('dialogs', peerId);
  if(existing) {
    return existing;
  }

  const record: LocalDialogRecord = {
    peerId,
    topMessageId: 0,
    unreadCount: 0,
    date,
    readInboxMaxId: 0,
    readOutboxMaxId: 0
  };
  await LocalDb.put('dialogs', record);
  // * fix7 (C2): a live dialog means the peer exists again — lift its
  // * deletion tombstone so a later close can legitimately re-enter
  // * the recently-closed list
  updateRegistry<boolean>('deletedPeers', (entries) => {
    delete entries[String(peerId)];
  }).catch(() => {});
  return record;
}

/** Server-side mention detection (atfix): on the real service a plain
 * @username in the text comes back with a messageEntityMention — the
 * composer inserts a picked member's @username as plain text (the fix7
 * spec) and no client code attaches an entity. localApi plays the
 * server: before a message is stored, every @token that resolves to a
 * dataset user's username gains the entity, skipping spans an existing
 * entity already covers. Offsets are UTF-16 code units, as in TL. */
async function addDetectedMentions(message: any): Promise<void> {
  const text: string = message?.message || '';
  if(!text.includes('@')) {
    return;
  }

  const users = await LocalDb.getAll<User.user>('users');
  const byUsername = new Set<string>();
  for(const user of users) {
    if(user.username) {
      byUsername.add(user.username.toLowerCase());
    }
  }
  if(!byUsername.size) {
    return;
  }

  const entities: any[] = message.entities ? [...message.entities] : [];
  const covered = (offset: number, length: number) =>
    entities.some((entity) => offset < entity.offset + entity.length && entity.offset < offset + length);

  const pattern = /(^|[^\w@])@([A-Za-z0-9_]+)/g;
  let match: RegExpExecArray | null;
  let added = false;
  while((match = pattern.exec(text)) !== null) {
    const username = match[2];
    if(!byUsername.has(username.toLowerCase())) {
      continue;
    }

    const offset = match.index + match[1].length;
    const length = username.length + 1;
    if(covered(offset, length)) {
      continue;
    }

    entities.push({_: 'messageEntityMention', offset, length});
    added = true;
  }

  if(added) {
    entities.sort((a, b) => a.offset - b.offset || b.length - a.length);
    message.entities = entities;
  }
}

/** Persist a message and advance its dialog record in the same step — the
 * two must never drift apart (that drift was the Android build's bug). */
async function saveLocalMessage(
  peerId: number,
  message: any,
  options?: {randomId?: string, countUnread?: boolean}
): Promise<void> {
  const prev = await ensureDialogRecord(peerId, message.date);
  await addDetectedMentions(message);

  const record: LocalMessageRecord = {
    key: LocalDb.messageKey(peerId, message.id),
    peerId,
    id: message.id,
    message
  };
  if(options?.randomId !== undefined) {
    record.randomId = options.randomId;
  }
  await LocalDb.put('messages', record);

  // * channel messages advance the channel's pts sequence (fix4): the
  // * updates manager tracks per-channel state by pts and throws for a
  // * channel that has none; createChannel's updateNewChannelMessage
  // * reports the value after this bump
  if(peerId < 0) {
    const chat = await resolveChat(-peerId);
    if(chat && chat._ === 'channel') {
      (chat as any).pts = ((chat as any).pts || 1) + 1;
      await LocalDb.put('chats', chat);
    }
  }

  const dialog: LocalDialogRecord = {
    peerId,
    topMessageId: message.id,
    unreadCount: (prev.unreadCount || 0) + (options?.countUnread ? 1 : 0),
    date: message.date,
    readInboxMaxId: prev.readInboxMaxId || 0,
    // * a peer that answers has seen our previous top message
    readOutboxMaxId: options?.countUnread ?
      Math.max(prev.readOutboxMaxId || 0, prev.topMessageId || 0) :
      (prev.readOutboxMaxId || 0)
  };
  await LocalDb.put('dialogs', dialog);
}

/** The client sends API-input entities (appMessagesManager.getInputEntities
 * rewrites messageEntityMentionName into inputMessageEntityMentionName
 * with an InputUser object); the real server answers with output
 * entities. localApi is the server here, so stored messages must carry
 * the output form: wrapRichText has no case for the input constructor
 * and renders such a mention as plain text — the name loses its mention
 * styling in every bubble, live and from history alike (atfix). */
function toOutputEntities(entities: any[] | undefined): any[] | undefined {
  if(!entities?.length) {
    return entities;
  }

  return entities.map((entity) => {
    if(entity?._ === 'inputMessageEntityMentionName') {
      const userId = entity.user_id?.user_id ?? entity.user_id;
      return {
        _: 'messageEntityMentionName',
        offset: entity.offset,
        length: entity.length,
        user_id: userId
      };
    }

    return entity;
  });
}

/** Build a TL Message.message for the dataset. `peer` is the output Peer of
 * the conversation; `fromId` the author's user id. */
function buildTextMessage(options: {
  id: number,
  peer: any,
  fromId: number,
  out: boolean,
  date: number,
  text: string,
  entities?: any[],
  replyTo?: any,
  silent?: boolean
}): any {
  const pFlags: any = {};
  if(options.out) pFlags.out = true;
  if(options.silent) pFlags.silent = true;

  const message: any = {
    _: 'message',
    pFlags,
    id: options.id,
    from_id: peerUserPeer(options.fromId),
    peer_id: options.peer,
    date: options.date,
    message: options.text
  };

  if(options.entities?.length) {
    message.entities = toOutputEntities(options.entities);
  }

  if(options.replyTo) {
    message.reply_to = options.replyTo;
  }

  return message;
}

/** Convert the API-level InputReplyTo of a send call into the
 * MessageReplyHeader stored on the message itself. fix13: any shape
 * carrying a reply_to_msg_id is accepted (the inject channel passes a
 * bare {reply_to_msg_id} object), and a quote selection rides along —
 * the real server echoes quote_text/quote_entities in the header, and
 * the bubble's quote block renders from them. */
function inputReplyToHeader(replyTo: any): any {
  if(!replyTo || !replyTo.reply_to_msg_id) return undefined;
  if(replyTo._ === 'inputReplyToStory') return undefined;
  const header: any = {
    _: 'messageReplyHeader',
    pFlags: {},
    reply_to_msg_id: replyTo.reply_to_msg_id
  };
  if(replyTo.quote_text !== undefined) header.quote_text = replyTo.quote_text;
  if(replyTo.quote_entities !== undefined) header.quote_entities = replyTo.quote_entities;
  if(replyTo.quote_offset !== undefined) header.quote_offset = replyTo.quote_offset;
  return header;
}

// * --- TL Dialog assembly from dialog records ---

function buildTlDialog(record: LocalDialogRecord, peer: any, channelPts?: number): any {
  const topMessageId = record.topMessageId || 0;
  const dialog: any = {
    _: 'dialog',
    pFlags: {},
    peer,
    top_message: topMessageId,
    read_inbox_max_id: record.readInboxMaxId ?? Math.max(0, topMessageId - (record.unreadCount || 0)),
    read_outbox_max_id: record.readOutboxMaxId || 0,
    unread_count: record.unreadCount || 0,
    unread_mentions_count: 0,
    unread_reactions_count: 0,
    unread_poll_votes_count: 0,
    notify_settings: {_: 'peerNotifySettings'}
  };
  // * fix6: a channel dialog carries the channel's pts, like the real
  // * server's — dialogsStorage seeds the channel's updates state from
  // * it on load (`dialog.pts` -> addChannelState). Without it the
  // * state was never seeded after a reload, and the first
  // * updateReadChannelInbox (readHistory on open, which carries
  // * `pts: undefined`) died in processUpdate with "Add channel state
  // * without pts" (twtest11 pageerror family, last holdout).
  if(channelPts !== undefined) {
    dialog.pts = channelPts;
  }
  return dialog;
}

async function loadDialogEntries(): Promise<{record: LocalDialogRecord, dialog: any, topMessage?: any}[]> {
  const records = await LocalDb.getAll<LocalDialogRecord>('dialogs');
  records.sort((a, b) => (b.date - a.date) || (b.topMessageId - a.topMessageId) || (a.peerId - b.peerId));

  const entries = await Promise.all(records.map(async(record) => {
    const peer = await outputPeer(record.peerId);
    let channelPts: number | undefined;
    if(peer?._ === 'peerChannel') {
      const chat = await resolveChat(-record.peerId);
      channelPts = (chat as any)?.pts || 1;
    }
    let topMessage: any;
    if(record.topMessageId) {
      const stored = await LocalDb.get<LocalMessageRecord>('messages', LocalDb.messageKey(record.peerId, record.topMessageId));
      topMessage = stored?.message;
    }
    return {record, dialog: buildTlDialog(record, peer, channelPts), topMessage};
  }));

  return entries;
}

/** fix6: tell the frontend a peer is gone for good, so it also leaves
 * the persisted recentlyClosedChats list (see the hook's note). Every
 * full-delete path calls this; clear-history paths deliberately do
 * not — the chat still exists there. */
function forgetDeletedPeer(peerId: number) {
  // * fix7 (C2): record the deletion in the tombstone registry FIRST.
  // * The fix6 hook alone lost a race (twtest12): removing the peer
  // * from recentlyClosedChats is a read-modify-write on the app
  // * state, and the chat-close flow's pushRecentlyClosedChat — whose
  // * own read started before the delete — landed its stale write
  // * AFTER the removal and resurrected the tip tile. The tombstone
  // * is the deletion's durable claim: appUsersManager's
  // * pushRecentlyClosedChat consults isLocalPeerDeleted and refuses
  // * to re-add a tombstoned peer, so the delete wins regardless of
  // * write order. ensureDialogRecord clears the tombstone when a
  // * dialog for the peer exists again (contact re-created, chat
  // * re-opened after an undo-style restore).
  updateRegistry<boolean>('deletedPeers', (entries) => {
    entries[String(peerId)] = true;
  }).catch(() => {});

  if(!localHooks?.forgetRecentlyClosedChat) {
    return;
  }

  try {
    localHooks.forgetRecentlyClosedChat(peerId);
  } catch(err) {
    log.warn('forgetRecentlyClosedChat failed', peerId, err);
  }
}

/** fix7 (C2): read by appUsersManager.pushRecentlyClosedChat (local
 * accounts only) — true when the peer was fully deleted locally and
 * not re-created since. */
export async function isLocalPeerDeleted(peerId: number): Promise<boolean> {
  const entries = await readRegistry<boolean>('deletedPeers');
  return !!entries[String(peerId)];
}

/** Push a dataset dialog into the open chat list through the native path
 * (reloadConversation -> messages.getPeerDialogs -> applyDialogs) — the
 * same thing that happens when a message arrives from an unknown dialog. */
function materializeDialog(peerId: number) {
  if(!localHooks?.reloadConversation) {
    return;
  }

  try {
    const result = localHooks.reloadConversation(peerId);
    if(result && typeof (result as any).catch === 'function') {
      (result as any).catch(() => {});
    }
  } catch(err) {
    log.warn('reloadConversation failed', peerId, err);
  }
}

// * --- contact creation core (importContacts + localMode.createContact) ---

/**
 * Create a local contact: user object in the users store, membership in
 * the contact id set, and an (empty) dialog record — the three writes
 * that together make the contact real. Materializing the dialog in the
 * open chat list is the caller's job (materializeDialog), because only
 * some entry points want it.
 *
 * fix10 (A1): creation is ALWAYS a new record. The phase-3 upsert
 * semantics (same phone overwrites the old contact; an explicit user
 * id edits it in place) are revoked by the user: the assistant's Add
 * button silently rewrote the previously added contact whenever a
 * chat was open behind the popup (the form was prefilled with that
 * contact and saved over it) or when a phone number repeated. Editing
 * an existing contact lives in localMode.updateContact now, reached
 * from the profile card's pencil — never from the create path.
 */
async function createLocalContact(options: {
  firstName: string,
  lastName?: string,
  phone?: string,
  username?: string,
  premium?: boolean,
  photoFileId?: number
}): Promise<{user: User.user, created: boolean}> {
  await ensureSelfInDb();
  // * fix7 (D2): usernames are stored bare — a leading @ typed into
  // * the form is punctuation, not part of the name.
  const username = options.username !== undefined ?
    options.username.replace(/^@+/, '').trim() || undefined : undefined;

  const id = await nextUserId();
  const user = buildLocalUser({
    id,
    firstName: options.firstName,
    lastName: options.lastName,
    phone: options.phone,
    username,
    premium: options.premium,
    photoFileId: options.photoFileId
  });
  await LocalDb.put('users', user);

  const contactIds = await ensureContactIds();
  contactIds.add(id);
  persistContactIds();

  await ensureDialogRecord(id, nowDate());
  return {user, created: true};
}

// * --- the peer-reply channel (design doc §3.3) ---

/**
 * The shared tail of every injection: persist first, reload the
 * conversation once so every referenced peer sits in the render caches
 * (processUpdate drops an update whose author/peer it does not know),
 * then feed updateNewMessage — the exact path a real incoming message
 * takes, so the bubble, the dialog's top message and the unread counter
 * all move natively. The reload is raced against a timeout so an
 * injection can never hang.
 */
async function dispatchInjectedMessage(peerId: number, message: any, countUnread: boolean): Promise<any> {
  await saveLocalMessage(peerId, message, {countUnread});

  if(localHooks?.reloadConversation) {
    try {
      await Promise.race([
        Promise.resolve(localHooks.reloadConversation(peerId)).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1500))
      ]);
    } catch(err) {}
  }

  const pts = await nextPts();
  const update: any = {
    _: 'updateNewMessage',
    message,
    pts,
    pts_count: 1
  };
  // * fix8 (defect 6a): the message is already saved and the
  // * conversation was reloaded above, so by the time the manager
  // * processes this update the mid can already sit in the history
  // * slice — an empty chat's slice reports it as existing — and
  // * onUpdateNewMessage early-returns on an existing mid without
  // * emitting the append event: the open chat never renders the
  // * message live (twtest13). ignoreExisting is the same flag the
  // * manager's own after-reload replay sets for exactly this
  // * situation; with it the handler runs its side effects (dialog
  // * top message, unread count, history_multiappend) and skips
  // * only the duplicate insertion.
  update.ignoreExisting = true;
  localHooks?.processLocalUpdate(update as Update.updateNewMessage);

  return message;
}

/**
 * Inject a message as if the peer sent it (design doc §3.3).
 *
 * For a group peer (peerId < 0) `options.fromId` must name the authoring
 * member; for a user peer it defaults to the peer itself. Phase 3: with
 * `options.media` the message carries that prebuilt MessageMedia instead
 * of (or alongside) the text, which then becomes the caption.
 */
export async function injectPeerMessage(
  peerId: number,
  text: string,
  options?: {fromId?: number, date?: number, entities?: any[], media?: any, replyTo?: any}
): Promise<any> {
  await ensureSelfInDb();

  const fromId = options?.fromId ?? (peerId > 0 ? peerId : undefined);
  if(fromId === undefined) {
    throw badRequestError('LOCAL_MODE_FROM_REQUIRED', 'Local mode: a group message needs an author (options.fromId)');
  }

  const peer = await outputPeer(peerId);
  const base = {
    id: await nextMessageId(),
    peer,
    fromId,
    out: false,
    date: options?.date ?? nowDate(),
    text,
    entities: options?.entities,
    // * fix13: a reply made while speaking as the peer / a group
    // * member lands through this channel — the stored header names
    // * the ORIGINAL message, never the speaking identity
    replyTo: options?.replyTo
  };

  const message = options?.media ?
    buildMediaMessage({...base, media: options.media}) :
    buildTextMessage(base);

  return dispatchInjectedMessage(peerId, message, fromId !== LOCAL_SELF_USER_ID);
}

// * --- avatar file data layer (design doc §4; the picking UI is phase 2B) ---

/** Store a local file body and return its file id (files store key). */
export async function putLocalFile(bytes: ArrayBuffer | Uint8Array, mime: string): Promise<number> {
  const id = await nextFileId();
  const copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes.slice(0));
  await LocalDb.put('files', {
    id,
    mime,
    bytes: copy.buffer,
    size: copy.byteLength,
    mtime: nowDate()
  });
  return id;
}

/** Point a peer's stored photo at a local file (or clear it with
 * `undefined`). Only the dataset changes here; refreshing the rendered
 * peer object afterwards is the caller's job (a getUsers/getDialogs round
 * or saveApiUser via the pipeline — phase 2B). */
export async function setPeerPhotoFile(peerId: number, fileId: number | undefined): Promise<void> {
  if(peerId >= 0) {
    const user = await resolveUser(peerId);
    if(!user) return;

    if(fileId === undefined) {
      delete user.photo;
    } else {
      user.photo = {
        _: 'userProfilePhoto',
        pFlags: {},
        photo_id: fileId,
        dc_id: 2
      };
    }
    await LocalDb.put('users', user);
    return;
  }

  const chat = await resolveChat(Math.abs(peerId));
  if(!chat) return;

  chat.photo = fileId === undefined ? {
    _: 'chatPhotoEmpty'
  } : {
    _: 'chatPhoto',
    pFlags: {},
    photo_id: fileId,
    dc_id: 2
  };
  await LocalDb.put('chats', chat);
}

function storageFileType(mime: string): any {
  switch(mime) {
    case 'image/jpeg':
      return {_: 'storage.fileJpeg'};
    case 'image/png':
      return {_: 'storage.filePng'};
    case 'image/gif':
      return {_: 'storage.fileGif'};
    case 'image/webp':
      return {_: 'storage.fileWebp'};
    default:
      return {_: 'storage.fileUnknown'};
  }
}

// * --- bundled languages (design doc §6) ---
// * The client ships exactly two languages offline: English (the source
// * pack in src/lang.ts, applied locally) and Simplified Chinese (the
// * bundled platform export in zhHansLangPack.ts). strings_count is the
// * client's key count when the pack was built (lang.ts + langSign.ts);
// * the Settings language list only displays name / native_name, the
// * counts are informational.
const LOCAL_LANG_PACK_STRINGS_COUNT = 5972;

function buildLangPackLanguages(): LangPackLanguage[] {
  return [{
    _: 'langPackLanguage',
    pFlags: {official: true},
    name: 'English',
    native_name: 'English',
    lang_code: 'en',
    plural_code: 'en',
    strings_count: LOCAL_LANG_PACK_STRINGS_COUNT,
    translated_count: LOCAL_LANG_PACK_STRINGS_COUNT,
    translations_url: 'https://translations.telegram.org/en/webk/'
  }, {
    _: 'langPackLanguage',
    pFlags: {official: true},
    name: 'Chinese (Simplified)',
    native_name: '简体中文',
    lang_code: ZH_HANS_LANG_CODE,
    base_lang_code: 'zh',
    plural_code: 'zh',
    strings_count: LOCAL_LANG_PACK_STRINGS_COUNT,
    translated_count: zhHansLangPackStrings.length,
    translations_url: 'https://translations.telegram.org/zh-hans/webk/'
  }];
}

// * --- handler table ---

type LocalHandler = (params: any) => Promise<any> | any;

const handlers: {[method: string]: LocalHandler} = {
  // * --- boot-critical: config (design doc §2.3) ---
  // * getConfig's processResult stores the object and dispatches 'config';
  // * the ApiManager constructor re-calls it on a ~9970s interval — same fake is fine.
  'help.getConfig': () => buildConfig(),

  // * getAppConfig's processResult reads `.config` and `.hash`. The config
  // * carries the repo's own LIMIT_DEFAULTS (tdesktop values): getLimit
  // * falls back to them, but setPartLimits reads upload_max_fileparts_*
  // * straight off the config, so an empty object would leave
  // * maxDownloadParts undefined and break file downloads.
  // * fix2: was `config: {}` — the empty config also hid the pre-auth
  // * poisoned request (see apiManager.ts), it did not cause it.
  'help.getAppConfig': () => ({
    _: 'help.appConfig',
    hash: 0,
    config: {...LIMIT_DEFAULTS}
  }),

  'help.getNearestDc': () => ({
    _: 'nearestDc',
    country: 'US',
    this_dc: 2,
    nearest_dc: 2
  }),

  // * getPeerColors/getPeerProfileColors are consumed through
  // * invokeApiCacheable and cast straight to help.peerColors
  // * (apiManagerMethods.ts) — an empty color set is the whole contract.
  'help.getPeerColors': () => ({
    _: 'help.peerColors',
    hash: 0,
    colors: []
  }),

  'help.getPeerProfileColors': () => ({
    _: 'help.peerColors',
    hash: 0,
    colors: []
  }),

  // * --- boot-critical: updates sync (design doc §2.3) ---
  // * attach() adopts seq/pts/date from getState wholesale when no state
  // * was persisted, so returning the dataset's pts counter here re-aligns
  // * the two after any state wipe (see the header's pts note).
  'updates.getState': async() => ({
    _: 'updates.state',
    pts: await currentPts(),
    qts: 0,
    date: nowDate(),
    seq: 0,
    unread_count: 0
  }),

  // * differenceEmpty is a terminal shape for the sync loop: it just adopts
  // * date/seq and stops (apiUpdatesManager.getDifference).
  'updates.getDifference': () => ({
    _: 'updates.differenceEmpty',
    date: nowDate(),
    seq: 0
  }),

  // * channelDifferenceEmpty adopts the returned pts and stops; `final`
  // * keeps it from re-entering the non-final continuation branch.
  'updates.getChannelDifference': (params) => ({
    _: 'updates.channelDifferenceEmpty',
    pFlags: {final: true},
    pts: params?.pts || 1,
    timeout: 30
  }),

  // * --- dialog list (design doc §3.1) ---
  // * Assembled from the dataset's dialog records; users/chats ride along
  // * so saveApiResult seeds the render caches (design doc §1.3). Offset
  // * pagination follows the request's offset_peer: everything strictly
  // * after that dialog in (date, topMessageId) order.
  'messages.getDialogs': async(params) => {
    await ensureSelfInDb();
    const {users, chats} = await datasetPeers();

    if(params?.folder_id === 1) {
      // * nothing is ever archived locally
      return {
        _: 'messages.dialogsSlice',
        count: 0,
        dialogs: [],
        messages: [],
        chats,
        users
      };
    }

    const entries = await loadDialogEntries();

    let start = 0;
    const offsetPeerId = inputPeerToPeerId(params?.offset_peer);
    if(offsetPeerId) {
      const idx = entries.findIndex((entry) => entry.record.peerId === offsetPeerId);
      if(idx >= 0) {
        start = idx + 1;
      }
    }

    const limit = params?.limit || 100;
    const page = entries.slice(start, start + limit);

    return {
      _: 'messages.dialogsSlice',
      count: entries.length,
      dialogs: page.map((entry) => entry.dialog),
      messages: page.map((entry) => entry.topMessage).filter(Boolean),
      chats,
      users
    };
  },

  // * Single-dialog reloads (reloadConversation). The returned state.pts
  // * MUST equal apiUpdatesManager's current pts — reloadConversation
  // * retries forever when it does not; the shared counter guarantees it.
  'messages.getPeerDialogs': async(params) => {
    await ensureSelfInDb();
    const entries = await loadDialogEntries();
    const byPeerId = new Map(entries.map((entry) => [entry.record.peerId, entry]));

    const dialogs: any[] = [];
    const messages: any[] = [];
    for(const input of params?.peers || []) {
      if(input?._ !== 'inputDialogPeer') {
        continue;
      }

      const peerId = inputPeerToPeerId(input.peer);
      const entry = peerId !== undefined ? byPeerId.get(peerId) : undefined;
      if(entry) {
        dialogs.push(entry.dialog);
        if(entry.topMessage) {
          messages.push(entry.topMessage);
        }
      }
    }

    const {users, chats} = await datasetPeers();
    const unreadTotal = entries.reduce((acc, entry) => acc + (entry.record.unreadCount || 0), 0);

    return {
      _: 'messages.peerDialogs',
      dialogs,
      messages,
      chats,
      users,
      state: {
        _: 'updates.state',
        pts: await currentPts(),
        qts: 0,
        date: nowDate(),
        seq: 0,
        unread_count: unreadTotal
      }
    };
  },

  'messages.getSavedDialogs': () => ({
    _: 'messages.savedDialogsNotModified',
    count: 0
  }),

  // * Layer 233 has a single dialogFilters variant; the filters storage
  // * reads `.filters` and `pFlags.tags_enabled` (storages/filters.ts).
  'messages.getDialogFilters': () => ({
    _: 'messages.dialogFilters',
    pFlags: {},
    filters: []
  }),

  // * --- contacts (design doc §2.3) ---
  // * fillContacts (appUsersManager.ts) checks `result._ ===
  // * 'contacts.contacts'`, saves result.users and pushes every
  // * result.contacts[].user_id into the contacts list.
  'contacts.getContacts': async() => {
    await ensureSelfInDb();
    const contactIds = await ensureContactIds();

    const contacts: any[] = [];
    const users: User.user[] = [];
    for(const id of contactIds) {
      if(id === LOCAL_SELF_USER_ID) {
        continue;
      }

      const user = await resolveUser(id);
      if(!user) {
        continue;
      }

      contacts.push({_: 'contact', user_id: id, mutual: false});
      users.push(user);
    }

    return {
      _: 'contacts.contacts',
      contacts,
      saved_count: contacts.length,
      users
    };
  },

  // * The native "New Contact" popup (components/popups/createContact.tsx)
  // * goes appUsersManager.importContact -> importContacts -> here, with
  // * inputPhoneContact entries; the manager saves result.users and marks
  // * every result.imported[].user_id as a contact. Local semantics: any
  // * phone creates a contact (there is no server to be registered with);
  // * re-importing the same phone re-uses the existing user.
  'contacts.importContacts': async(params) => {
    const imported: any[] = [];
    const users: User.user[] = [];
    const newPeerIds: number[] = [];

    for(const input of params?.contacts || []) {
      const {user, created} = await createLocalContact({
        firstName: input.first_name || '',
        lastName: input.last_name || undefined,
        phone: input.phone || undefined
      });

      imported.push({_: 'importedContact', user_id: user.id, client_id: input.client_id});
      users.push(user);
      if(created) {
        newPeerIds.push(user.id);
      }
    }

    // * make the new dialogs appear in the already-open chat list
    newPeerIds.forEach((peerId) => materializeDialog(peerId));

    return {
      _: 'contacts.importedContacts',
      imported,
      popular_invites: [],
      retry_contacts: [],
      users
    };
  },

  // * appUsersManager.addContact (the edit-contact tab for an existing
  // * peer) feeds the result through processUpdateMessage and then marks
  // * the contact itself — an empty `updates` carrying the renamed user
  // * is the whole contract. seq stays 0 so processUpdate never sees a
  // * seq hole (see the header's pts note).
  'contacts.addContact': async(params) => {
    const userId = inputUserToId(params?.id);
    const user = await resolveUser(userId);
    if(userId === undefined || !user) {
      throw badRequestError('USER_ID_INVALID', 'Local mode: addContact for an unknown user');
    }

    if(params.first_name) {
      user.first_name = params.first_name;
    }
    if(params.last_name !== undefined) {
      user.last_name = params.last_name || undefined;
    }
    if(params.phone) {
      user.phone = params.phone;
    }
    await LocalDb.put('users', user);

    const contactIds = await ensureContactIds();
    contactIds.add(userId);
    persistContactIds();

    await ensureDialogRecord(userId, nowDate());
    materializeDialog(userId);

    return {
      _: 'updates',
      updates: [],
      users: [user],
      chats: [],
      date: nowDate(),
      seq: 0
    };
  },

  // * appProfileManager.updateUserNote (the edit-contact tab's save
  // * chain tail) expects a Bool back and then patches its cached
  // * userFull itself; without a handler here the invoke rejected and
  // * the tab reported a failed save ("发生错误，请稍后再试。") even
  // * though the rename had already landed (twtest16 A3). The note is
  // * not part of the TL user object: like the self bio it is kept in
  // * the meta store and surfaced by users.getFullUser below.
  'contacts.updateContactNote': async(params) => {
    const userId = inputUserToId(params?.id);
    const user = await resolveUser(userId);
    if(userId === undefined || !user) {
      throw badRequestError('USER_ID_INVALID', 'Local mode: updateContactNote for an unknown user');
    }

    const note = params?.note;
    await LocalDb.put('meta', {
      key: 'contactNote:' + userId,
      note: note && note.text ? note : undefined
    });

    return true;
  },

  // * Only the contact membership goes away; the dialog and its history
  // * stay, exactly like the real deleteContacts.
  'contacts.deleteContacts': async(params) => {
    const contactIds = await ensureContactIds();
    let changed = false;
    for(const input of params?.id || []) {
      const id = inputUserToId(input);
      if(id !== undefined && contactIds.delete(id)) {
        changed = true;
      }
    }
    if(changed) {
      persistContactIds();
    }

    return {
      _: 'updates',
      updates: [],
      users: [],
      chats: [],
      date: nowDate(),
      seq: 0
    };
  },

  // * --- users (design doc §1.3 / §2.3) ---
  // * getApiUsers maps params through getUserInput: self arrives as
  // * {_: 'inputUserSelf'}, others as {_: 'inputUser', user_id, access_hash}.
  // * Unknown ids answer userEmpty, which saveApiUser skips silently.
  'users.getUsers': async(params) => {
    await ensureSelfInDb();
    const inputs: any[] = params?.id || [];
    return Promise.all(inputs.map(async(input) => {
      const id = inputUserToId(input);
      const user = await resolveUser(id);
      return user || {_: 'userEmpty', id: id ?? 0};
    }));
  },

  'users.getFullUser': async(params) => {
    await ensureSelfInDb();
    const id = inputUserToId(params?.id);
    const user = await resolveUser(id);
    if(!user) {
      throw badRequestError('USER_ID_INVALID', 'Local mode: unknown user');
    }

    const fullUser = buildUserFull(user);
    // * the contact note set through contacts.updateContactNote lives
    // * in the meta store (see that handler)
    const noteRecord = await LocalDb.get<{note?: any}>('meta', 'contactNote:' + user.id);
    if(noteRecord?.note?.text) {
      (fullUser as any).note = noteRecord.note;
    }
    const wallPaper = await chatWallPaperFor(user.id);
    if(wallPaper) {
      // * fix5: the full peer's field is `wallpaper` — the old
      // * `chat_wallpaper` name is read by nothing, so an applied
      // * wallpaper survived in the registry but never came back on
      // * reload (twtest10 item 10)
      (fullUser as any).wallpaper = wallPaper;
    }
    if(user.id === LOCAL_SELF_USER_ID) {
      // * the bio set through account.updateProfile lives in the meta store
      const aboutRecord = await LocalDb.get<{about?: string}>('meta', 'selfAbout');
      if(aboutRecord?.about) {
        fullUser.about = aboutRecord.about;
      }
    }

    return {
      _: 'users.userFull',
      full_user: fullUser,
      users: [user],
      chats: []
    };
  },

  // * --- history (design doc §3.2) ---
  // * Offset semantics as the real server (derived from
  // * appMessagesManager.isHistoryResultEnd / mergeHistoryResult): the
  // * anchor message sits at desc-index `idx`; the page starts at
  // * idx + 1 + add_offset, so add_offset 0 excludes the anchor, -1 makes
  // * it the first message of the page, and a negative add_offset pulls
  // * that many newer messages in. offset_id_offset reports the page's
  // * start index, which is what the end-detection math expects.
  'messages.getHistory': async(params) => {
    await ensureSelfInDb();
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: getHistory without a peer');
    }

    const records = await LocalDb.getMessagesByPeer(peerId);
    const all = records.map((record) => record.message).sort((a, b) => b.id - a.id);
    const total = all.length;

    const offsetId = params?.offset_id || 0;
    const addOffset = params?.add_offset || 0;
    const limit = params?.limit || 50;

    let start: number;
    if(offsetId) {
      const idx = all.findIndex((message) => message.id === offsetId);
      let pos: number;
      if(idx >= 0) {
        pos = idx + 1;
      } else {
        const insertion = all.findIndex((message) => message.id < offsetId);
        pos = insertion >= 0 ? insertion : total;
      }
      start = pos + addOffset;
    } else {
      start = addOffset;
    }
    start = Math.min(Math.max(start, 0), total);

    const {users, chats} = await datasetPeers();
    return {
      _: 'messages.messagesSlice',
      pFlags: {},
      count: total,
      offset_id_offset: start,
      messages: all.slice(start, start + limit),
      topics: [],
      chats,
      users
    };
  },

  // * --- sending (design doc §3.3) ---
  // * The message is persisted first; the returned updateShortSentMessage
  // * makes appMessagesManager convert its own pending bubble and feed
  // * updateMessageID + updateNewMessage through processLocalUpdate, so
  // * the bubble, the history and the dialog top all move natively.
  // * A repeated random_id (a retried send) answers with the already
  // * stored message instead of writing a duplicate.
  'messages.sendMessage': async(params) => {
    await ensureSelfInDb();
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: sendMessage without a peer');
    }

    const randomId = params?.random_id !== undefined ? String(params.random_id) : undefined;
    if(randomId !== undefined) {
      const records = await LocalDb.getMessagesByPeer(peerId);
      const existing = records.find((record) => record.randomId === randomId);
      if(existing) {
        return {
          _: 'updateShortSentMessage',
          pFlags: {out: true},
          id: existing.id,
          date: existing.message.date,
          pts: await currentPts(),
          pts_count: 1,
          entities: existing.message.entities
        };
      }
    }

    const message = buildTextMessage({
      id: await nextMessageId(),
      peer: await outputPeer(peerId),
      fromId: LOCAL_SELF_USER_ID,
      out: true,
      // * fix13: sends always carry the current time — the fix7 (D1)
      // * per-peer send-time override is gone by the user's word;
      // * changing a message's moment happens on the SENT message
      // * (localMode.setMessageDate), never on future ones
      date: nowDate(),
      text: params?.message || '',
      entities: params?.entities,
      replyTo: inputReplyToHeader(params?.reply_to),
      silent: !!params?.silent
    });
    await saveLocalMessage(peerId, message, {randomId});

    return {
      _: 'updateShortSentMessage',
      pFlags: {out: true},
      id: message.id,
      date: message.date,
      pts: await nextPts(),
      pts_count: 1,
      // * the stored (output-form) entities, not the raw input ones
      entities: message.entities
    };
  },

  // * appMessagesManager.readHistory feeds the result into an updatePts
  // * local update; echoing the current counter with pts_count 0 keeps it
  // * a no-op for the pts machine while the record is marked read here.
  'messages.readHistory': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId !== undefined) {
      const record = await LocalDb.get<LocalDialogRecord>('dialogs', peerId);
      if(record) {
        record.unreadCount = 0;
        record.readInboxMaxId = Math.max(record.readInboxMaxId || 0, params?.max_id || record.topMessageId || 0);
        await LocalDb.put('dialogs', record);
      }
    }

    return {
      _: 'messages.affectedMessages',
      pts: await currentPts(),
      pts_count: 0
    };
  },

  // * --- fix2: group-open path (build #6 blocker, 4x 400 on create/open) ---
  // * appProfileManager.getChatFull calls this for every basic-group open
  // * (onChangePeer + getAutoDeletePeriod + topbar); without it the group
  // * never mounts. Members are not stored on the chat record — they are
  // * derived from the chat-create service message (action.users) plus
  // * self, so no new store is needed. participants.version tracks
  // * chat.version, so the manager's cache check hits next time.
  'messages.getFullChat': async(params) => {
    const chatId = params?.chat_id;
    const chat = await resolveChat(chatId);
    if(!chat || chat._ !== 'chat') {
      throw badRequestError('CHAT_ID_INVALID', 'Local mode: unknown chat');
    }

    const peerId = -chatId;
    const memberIds: number[] = [LOCAL_SELF_USER_ID];
    const records = await LocalDb.getMessagesByPeer(peerId);
    const createMessage = records.map((record) => record.message).find((message: any) => message?._ === 'messageService' && message?.action?._ === 'messageActionChatCreate');
    if(createMessage) {
      for(const id of (createMessage as any).action.users || []) {
        if(id !== LOCAL_SELF_USER_ID && !memberIds.includes(id)) {
          memberIds.push(id);
        }
      }
    }

    const users: User.user[] = [];
    for(const id of memberIds) {
      const user = await resolveUser(id);
      if(user) {
        users.push(user);
      }
    }

    const abouts = await readRegistry<string>('chatAbout');
    const groupWallPaper = await chatWallPaperFor(peerId);
    return {
      _: 'messages.chatFull',
      full_chat: {
        _: 'chatFull',
        pFlags: {},
        id: chatId,
        about: abouts[String(chatId)] || '',
        // * fix7 (C1): without available_reactions the reactions
        // * manager reads chatReactionsNone and the message context
        // * menu renders an EMPTY reaction row for every chat/channel
        // * peer (user peers short-circuit to chatReactionsAll, which
        // * is why private chats worked). chatReactionsAll without
        // * allow_custom is narrowed by the manager to the active
        // * reaction set — the same set private chats offer.
        available_reactions: {_: 'chatReactionsAll', pFlags: {}},
        ...(groupWallPaper ? {wallpaper: groupWallPaper} : {}),
        participants: {
          _: 'chatParticipants',
          chat_id: chatId,
          participants: memberIds.map((id) => ({
            _: 'chatParticipant',
            user_id: id,
            inviter_id: LOCAL_SELF_USER_ID,
            date: chat.date
          })),
          version: chat.version
        },
        notify_settings: {
          _: 'peerNotifySettings'
        }
      },
      chats: [chat],
      users
    };
  },

  // * --- fix2: scheduled-messages shells (chat-open path) ---
  // * input.finishPeerChange awaits getScheduledMessages on every open;
  // * it first awaits canSendToPeer -> getAppConfig (see apiManager.ts),
  // * then calls messages.getScheduledHistory. Local mode has no scheduled
  // * messages: an empty messages.messages answers both calls and the
  // * manager returns an empty mid list.
  'messages.getScheduledHistory': () => ({
    _: 'messages.messages',
    messages: [],
    topics: [],
    chats: [],
    users: []
  }),

  'messages.getScheduledMessages': () => ({
    _: 'messages.messages',
    messages: [],
    topics: [],
    chats: [],
    users: []
  }),

  // * --- basic groups (design doc §3; newGroup.tsx's default path is
  // * appChatsManager.createChat -> messages.createChat) ---
  // * The manager reads result.updates, processes it (which saves the
  // * chat from updates.chats first) and takes chats[0].id as the new
  // * chat id. The chatCreate service message is message #1 of the group,
  // * written to the dataset like any other message; the dialog itself
  // * materializes when onUpdateNewMessage finds no dialog and reloads
  // * the conversation through getPeerDialogs.
  'messages.createChat': async(params) => {
    await ensureSelfInDb();

    const memberUsers: User.user[] = [];
    for(const input of params?.users || []) {
      const id = inputUserToId(input);
      if(id === undefined || id === LOCAL_SELF_USER_ID) {
        continue;
      }

      const user = await resolveUser(id);
      if(user) {
        memberUsers.push(user);
      }
    }

    const chatId = await nextChatId();
    const chat = buildLocalChat({
      id: chatId,
      title: params?.title || '',
      participantsCount: memberUsers.length + 1
    });
    await LocalDb.put('chats', chat);

    const peerId = -chatId;
    const date = nowDate();
    const serviceMessage: any = {
      _: 'messageService',
      pFlags: {out: true},
      id: await nextMessageId(),
      from_id: peerUserPeer(LOCAL_SELF_USER_ID),
      peer_id: {_: 'peerChat', chat_id: chatId},
      date,
      action: {
        _: 'messageActionChatCreate',
        title: chat.title,
        users: memberUsers.map((user) => user.id)
      }
    };
    await saveLocalMessage(peerId, serviceMessage);

    const self = await resolveUser(LOCAL_SELF_USER_ID);
    return {
      _: 'messages.invitedUsers',
      updates: {
        _: 'updates',
        updates: [{
          _: 'updateNewMessage',
          message: serviceMessage,
          pts: await nextPts(),
          pts_count: 1
        }],
        users: [self, ...memberUsers],
        chats: [chat],
        date,
        seq: 0
      },
      missing_invitees: []
    };
  },

  // * --- avatar downloads (design doc §4, scheme A) ---
  // * apiFileManager asks for offset/limit slices and concatenates them;
  // * for peer photos the size is unknown to it, so the first slice
  // * (512KB part) is already treated as the whole file. Slicing strictly
  // * by offset/limit is therefore the complete contract here. Other
  // * location kinds (documents, photo messages) belong to the media
  // * phase and stay unimplemented for now.
  'upload.getFile': async(params) => {
    const location = params?.location;
    if(location?._ === 'inputPeerPhotoFileLocation') {
      const file = await LocalDb.get<any>('files', +location.photo_id);
      if(!file) {
        throw badRequestError('FILE_ID_INVALID', 'Local mode: unknown local file');
      }

      const offset = params?.offset || 0;
      const limit = params?.limit || file.size;
      const bytes = new Uint8Array(file.bytes).subarray(offset, offset + limit);
      return {
        _: 'upload.file',
        type: storageFileType(file.mime),
        mtime: file.mtime,
        bytes
      };
    }

    log.warn('unhandled getFile location', location?._);
    throw notImplementedError('upload.getFile');
  },

  // * --- second-line shells (design doc §2.3, last row) ---
  'account.getNotifySettings': () => ({
    _: 'peerNotifySettings'
  }),

  // * --- fix2: chat-open path shells (build #6 blocker) ---
  // * ChatInput.finishPeerChange awaits a Promise.all on every chat-open;
  // * namedPromises does not swallow rejections, so ONE unhandled method
  // * aborts the whole mount and leaves the list row selected with an
  // * empty middle column. All three below were 400s on that path:
  // * - account.getGlobalPrivacySettings: the gift-button entry
  // *   (btnSendGift is created unconditionally). The manager caches the
  // *   answer and shouldShowGiftButton only reads
  // *   pFlags.display_gifts_button, so an empty pFlags hides the gift
  // *   button — gifts are not implemented locally anyway.
  // * - account.getContentSettings: preloaded on every user_auth
  // *   (appPrivacyManager.after); a 400 there is auth-time noise.
  // * - payments.getStarsStatus: the stars-balance read (apiUpdatesManager
  // *   + stores/stars); local balance is 0, no subscriptions/history.
  'account.getGlobalPrivacySettings': () => ({
    _: 'globalPrivacySettings',
    pFlags: {}
  }),

  'account.getContentSettings': () => ({
    _: 'account.contentSettings',
    pFlags: {}
  }),

  // * fix11 (A3): the Edit Contact tab (sidebarRight/tabs/editContact)
  // * awaits appPrivacyManager.getPrivacy for two keys inside the
  // * Promise.all its init() starts with — with no handler here the
  // * local dispatcher threw LOCAL_MODE_NOT_IMPLEMENTED, the tab's
  // * open() swallowed the rejection ('open tab error') and the whole
  // * tab rendered blank (twtest15). Rules persist per privacy key in
  // * the meta store, defaulting to allow-all; setPrivacy maps the
  // * input rules into output shape so getPrivacy returns them
  // * verbatim.
  'account.getPrivacy': async(params) => {
    const key = params?.key?._ || 'privacyKeyStatusTimestamp';
    const stored = await LocalDb.get<any>('meta', 'privacy:' + key);
    return {
      _: 'account.privacyRules',
      rules: stored?.rules?.length ? stored.rules : [{_: 'privacyValueAllowAll'}],
      users: [],
      chats: []
    };
  },

  'account.setPrivacy': async(params) => {
    const key = params?.key?._ || 'privacyKeyStatusTimestamp';
    const rules = (params?.rules || []).map((rule: any) => {
      const out: any = {_: String(rule?._ || '').replace(/^inputPrivacyValue/, 'privacyValue')};
      if(Array.isArray(rule?.users)) {
        out.users = rule.users
          .map((u: any) => inputPeerToPeerId(u))
          .filter((id: any) => id !== undefined);
      }
      return out;
    });
    await LocalDb.put('meta', {key: 'privacy:' + key, rules});
    return {
      _: 'account.privacyRules',
      rules: rules.length ? rules : [{_: 'privacyValueAllowAll'}],
      users: [],
      chats: []
    };
  },

  'payments.getStarsStatus': () => ({
    _: 'payments.starsStatus',
    balance: {
      _: 'starsAmount',
      amount: 0,
      nanos: 0
    },
    history: [],
    subscriptions: [],
    chats: [],
    users: []
  }),

  'messages.getPeerSettings': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    const user = peerId !== undefined && peerId >= 0 ? await resolveUser(peerId) : undefined;
    const chat = peerId !== undefined && peerId < 0 ? await resolveChat(Math.abs(peerId)) : undefined;
    return {
      _: 'messages.peerSettings',
      settings: {_: 'peerSettings', pFlags: {}},
      chats: chat ? [chat] : [],
      users: user ? [user] : []
    };
  },

  'account.updateStatus': () => true,

  // * --- own profile (the native Settings -> Edit Profile save path) ---
  // * appProfileManager.updateProfile saves the returned user itself, so
  // * updating the stored self object and handing it back is the whole
  // * contract. The bio is not part of the TL user object: it is kept in
  // * the meta store and surfaced by users.getFullUser below.
  'account.updateProfile': async(params) => {
    await ensureSelfInDb();
    const self = await resolveUser(LOCAL_SELF_USER_ID);
    if(!self) {
      throw badRequestError('USER_ID_INVALID', 'Local mode: no self user');
    }

    if(typeof params?.first_name === 'string' && params.first_name) {
      self.first_name = params.first_name;
    }
    if(params?.last_name !== undefined) {
      self.last_name = params.last_name || undefined;
    }
    await LocalDb.put('users', self);

    if(params?.about !== undefined) {
      await LocalDb.put('meta', {key: 'selfAbout', about: params.about || undefined});
    }

    return self;
  },

  'account.updateUsername': async(params) => {
    await ensureSelfInDb();
    const self = await resolveUser(LOCAL_SELF_USER_ID);
    if(!self) {
      throw badRequestError('USER_ID_INVALID', 'Local mode: no self user');
    }

    const username = (params?.username || '').replace(/^@/, '');
    if(username) {
      self.username = username;
    } else {
      delete self.username;
    }
    await LocalDb.put('users', self);
    return self;
  },

  // * checkUsername answers a plain Bool (available). Locally a name is
  // * available when it is well-formed and no other dataset user holds it
  // * (dataset users never carry usernames, so this is the validity check).
  'account.checkUsername': async(params) => {
    const username = params?.username || '';
    if(!/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(username)) {
      return false;
    }

    const users = await LocalDb.getAll<User.user>('users');
    return !users.some((user) => user.id !== LOCAL_SELF_USER_ID && user.username === username);
  },

  // * Web Push registration (pushSingleManager) — locally a no-op success
  'account.registerDevice': () => true,
  'account.unregisterDevice': () => true,

  // * a stray logOut must not explode; it never gets a 401 from us either
  'auth.logOut': () => true,

  // * --- language packs (design doc §6): two bundled languages, served
  // * locally. Layer 233 has a single LangPackDifference variant (no
  // * Empty / NotModified), so an empty difference is strings: [].
  // * getLangPackAndApply merges the bundled English source strings UNDER
  // * whatever this returns, so the English answer can be an empty
  // * difference and the Chinese one the platform export — untranslated
  // * keys fall back to English natively, like the real client.
  'langpack.getLangPack': (params) => {
    if(params?.lang_code === ZH_HANS_LANG_CODE) {
      return buildZhHansLangPackDifference(App.langPackVersion);
    }

    if(params?.lang_code === 'en') {
      return {
        _: 'langPackDifference',
        lang_code: 'en',
        from_version: 0,
        version: App.langPackVersion,
        strings: []
      };
    }

    throw badRequestError('LANG_CODE_INVALID', `Local mode: no bundled language pack for ${params?.lang_code}`);
  },

  'langpack.getLanguages': () => buildLangPackLanguages(),

  'langpack.getLanguage': (params) => {
    const language = buildLangPackLanguages().find((candidate) => candidate.lang_code === params?.lang_code);
    if(!language) {
      throw badRequestError('LANG_CODE_INVALID', `Local mode: unknown language ${params?.lang_code}`);
    }
    return language;
  },

  'langpack.getStrings': (params) => {
    if(params?.lang_code !== ZH_HANS_LANG_CODE) {
      return [];
    }

    return (params?.keys || []).map((key: string) => getZhHansString(key)).filter(Boolean);
  },

  'langpack.getDifference': (params) => ({
    _: 'langPackDifference',
    lang_code: params?.lang_code,
    from_version: params?.from_version || 0,
    version: params?.from_version || 0,
    strings: []
  }),

  // * loadLangPack asks for the countries list alongside the pack; the
  // * bundled object in src/countries.ts IS a help.countriesList.
  'help.getCountriesList': () => Countries,

  // * --- localMode.* pseudo-methods (phase-2B UI surface, see header) ---
  'localMode.createContact': async(params) => {
    let photoFileId: number | undefined = params?.photo_file_id;
    if(params?.photo && photoFileId === undefined) {
      photoFileId = await putLocalFile(params.photo.bytes, params.photo.mime || 'image/jpeg');
    }

    const {user, created} = await createLocalContact({
      firstName: params?.first_name || '',
      lastName: params?.last_name || undefined,
      phone: params?.phone || undefined,
      // * fix7 (D2): the username field — passed through whenever the
      // * caller provides the key
      username: params?.username !== undefined ? String(params.username) : undefined,
      premium: !!params?.premium,
      photoFileId
    });

    if(created) {
      materializeDialog(user.id);
    }

    return user;
  },

  /** fix10 (A3): edit an EXISTING dataset user in place — the profile
   * card pencil's save path (and the self-profile phone / username
   * fields). This is the only in-place editor left; the create path
   * above never touches an existing record. An explicitly provided
   * username is stored bare (leading @ stripped) and an empty one
   * clears the stored username; an absent phone leaves the stored
   * one alone, an empty phone string clears it. Premium flips only
   * when the key is provided. */
  'localMode.updateContact': async(params) => {
    const userId = params?.user_id !== undefined ? +params.user_id : undefined;
    const user = await resolveUser(userId);
    if(userId === undefined || !user) {
      throw badRequestError('USER_ID_INVALID', 'Local mode: updateContact for an unknown user');
    }

    if(params?.first_name) {
      user.first_name = String(params.first_name);
    }
    if(params?.last_name !== undefined) {
      user.last_name = String(params.last_name) || undefined;
    }
    if(params?.phone !== undefined) {
      (user as any).phone = String(params.phone).replace(/[\s-]/g, '') || undefined;
    }
    if(params?.username !== undefined) {
      (user as any).username = String(params.username).replace(/^@+/, '').trim() || undefined;
    }
    if(params?.premium !== undefined) {
      if(params.premium) {
        user.pFlags = {...user.pFlags, premium: true};
      } else if(user.pFlags?.premium) {
        const pFlags = {...user.pFlags};
        delete pFlags.premium;
        user.pFlags = pFlags;
      }
    }
    await LocalDb.put('users', user);

    // * the pencil is also the save path for a not-yet-contact user
    // * (the tab's Add shape) — membership + dialog come with the edit
    const contactIds = await ensureContactIds();
    if(!contactIds.has(userId)) {
      contactIds.add(userId);
      persistContactIds();
    }
    await ensureDialogRecord(userId, nowDate());
    return user;
  },

  'localMode.setUserPremium': async(params) => {
    const user = await resolveUser(params?.user_id !== undefined ? +params.user_id : undefined);
    if(!user) {
      throw badRequestError('USER_ID_INVALID', 'Local mode: setUserPremium for an unknown user');
    }

    if(params?.premium) {
      user.pFlags.premium = true;
    } else {
      delete user.pFlags.premium;
    }
    await LocalDb.put('users', user);
    return user;
  },

  'localMode.setPeerPhoto': async(params) => {
    const peerId = params?.peer_id !== undefined ? +params.peer_id : undefined;
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: setPeerPhoto without a peer');
    }

    let fileId: number | undefined;
    if(params?.photo) {
      fileId = await putLocalFile(params.photo.bytes, params.photo.mime || 'image/jpeg');
    }
    await setPeerPhotoFile(peerId, fileId);
    return fileId ?? 0;
  },

  'localMode.injectPeerMessage': async(params) => {
    const peerId = params?.peer_id !== undefined ? +params.peer_id : undefined;
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: injectPeerMessage without a peer');
    }

    const media = params?.media ? await mediaFromDescriptor(params.media) : undefined;
    return injectPeerMessage(peerId, params?.message || '', {
      fromId: params?.from_id !== undefined ? +params.from_id : undefined,
      // * fix13: an explicit date wins, otherwise now — the fix7 (D1)
      // * send-time override no longer applies to injections either
      date: params?.date !== undefined ? +params.date : undefined,
      entities: params?.entities,
      media,
      // * fix13: a reply composed while switched arrives here — the
      // * header names the original message (see inputReplyToHeader)
      replyTo: inputReplyToHeader(params?.reply_to)
    });
  }
};

async function handleLocalApiCall(method: string, params: any): Promise<any> {
  const handler = handlers[method];
  if(handler) {
    return handler(params);
  }

  // * Fallback (design doc §2.3): log loudly, reject with a plain 400 —
  // * NEVER 401/406, see the red line in the header.
  log.warn('unhandled method', method, params ? Object.keys(params) : params);
  throw notImplementedError(method);
}

/**
 * Entry point called from ApiManager.invokeApi when the account is local.
 * Returns a CancellablePromise like the real invokeApi; the local answer is
 * produced without any networker, so cancellation is a no-op concept here.
 */
/** A local call is answered from the on-device dataset and must settle
 * almost immediately; one that is still pending after this long is a
 * defect (the phase-2A add-contact hang), so it is logged loudly. The
 * watchdog only logs — rejecting here could double-apply a call that
 * completes a moment later; the hard failure for the one known hang
 * source lives in localDb's open timeout. */
const LOCAL_CALL_WATCHDOG_MS = 10000;

/** fix11 (F): send-class calls get a hard settle deadline on top of
 * the log-only watchdog. A send whose handler never settles leaves
 * its bubble in the sending state forever — and on the real machine
 * one stuck media send wedged every send queued behind it. When the
 * deadline hits, the call rejects with a plain 400 (never 401/406):
 * the manager marks that one message failed (retryable) and the
 * queue behind it proceeds. A handler that completes after the
 * deadline still lands in the store — its updates are dropped with
 * the rejected promise, so the message appears on the next history
 * load instead of spinning eternally. 30s is far beyond any healthy
 * local send (they settle in well under a second). */
const LOCAL_SEND_SETTLE_MS = 30000;
const LOCAL_SEND_METHODS = new Set([
  'messages.sendMessage',
  'messages.sendMedia',
  'messages.sendMultiMedia',
  'localMode.injectPeerMessage'
]);

export function invokeLocalApi(method: string, params: any, options?: any): CancellablePromise<any> {
  const deferred = deferredPromise<any>();
  let settled = false;
  const watchdog = setTimeout(() => {
    if(!settled) {
      log.error('local call has not settled', method);
    }
  }, LOCAL_CALL_WATCHDOG_MS);

  const settleGuard = LOCAL_SEND_METHODS.has(method) ? setTimeout(() => {
    if(!settled) {
      settled = true;
      clearTimeout(watchdog);
      log.error('local send call exceeded the settle deadline, failing it', method);
      deferred.reject(badRequestError(
        'LOCAL_MODE_SEND_TIMEOUT',
        'Local mode: the send did not complete in time and was marked failed'
      ));
    }
  }, LOCAL_SEND_SETTLE_MS) : undefined;

  handleLocalApiCall(method, params).then(
    (result) => {
      if(settled) return;
      settled = true;
      clearTimeout(watchdog);
      if(settleGuard) clearTimeout(settleGuard);
      deferred.resolve(result);
    },
    (err) => {
      if(settled) return;
      settled = true;
      clearTimeout(watchdog);
      if(settleGuard) clearTimeout(settleGuard);
      deferred.reject(err);
    }
  );
  return deferred;
}


// * ======================================================================
// * Phase 3 (2026-12-02): media, channels, search, simulated calls,
// * wallpapers, sticker/emoji packs, reactions, stories, sender switch,
// * group profile editing. Everything below is additive: new handlers are
// * merged into the same table at the bottom of this section, and the two
// * pre-existing handlers that had to grow (upload.getFile) are replaced
// * through the same merge. The red line still holds: every failure is a
// * plain 400 — never 401/406.
// * ======================================================================

// * --- connection state (item 9: kill the "waiting for network" banner
// * at its source) ---
// * The banner component (components/connectionStatus.ts) shows whenever
// * rootScope.getConnectionStatus()['NET-' + baseDcId] is missing or not
// * Connected. That map is filled ONLY by real networkers dispatching
// * 'connection_status_change' — local mode never creates one, so the map
// * stayed empty forever. The fix announces Connected through the exact
// * same event with the exact same payload a real networker sends, once,
// * from the ApiManager local branch. rootScope stores it under the
// * networker name and every consumer of the connection state (the
// * banner, online-gated logic) sees a normally connected client; no CSS
// * or component condition is touched.
let localConnectedAnnounced = false;

export function announceLocalConnected() {
  if(localConnectedAnnounced) {
    return;
  }
  localConnectedAnnounced = true;

  const dcId = App.baseDcId || 2;
  localHooks?.dispatchConnectionStatus?.({
    _: 'networkerStatus',
    status: ConnectionStatus.Connected,
    dcId,
    name: 'NET-' + dcId,
    isFileNetworker: false,
    isFileDownload: false,
    isFileUpload: false
  });
}

// * --- meta registries ---
// * Whole-table records in the meta store: {key: 'registry:<name>',
// * entries: {[id: string]: T}}. Writes are serialized through a promise
// * chain so two handlers can never read-modify-write over each other.
async function readRegistry<T>(name: string): Promise<{[id: string]: T}> {
  const record = await LocalDb.get<any>('meta', 'registry:' + name);
  return (record && record.entries) || {};
}

let registryChain: Promise<any> = Promise.resolve();

function updateRegistry<T>(name: string, fn: (entries: {[id: string]: T}) => void): Promise<{[id: string]: T}> {
  const run = async() => {
    const entries = await readRegistry<T>(name);
    fn(entries);
    await LocalDb.put('meta', {key: 'registry:' + name, entries});
    return entries;
  };
  const result = registryChain.then(run, run);
  registryChain = result.catch(() => {});
  return result;
}

/** One id space for every local file (design decision, phase 3): a
 * document/photo id IS the files-store id of its bytes. */
type LocalDocumentReg = {
  fileId: number,
  mime: string,
  size: number,
  width?: number,
  height?: number,
  /** emoji char for stickers / custom emoji */
  alt?: string,
  /** 'stickers' (plural) is the SET kind, carried by every document of
   * a sticker set (built-in seed packs and imported packs alike) */
  kind: 'file' | 'sticker' | 'stickers' | 'emoji' | 'audio' | 'video',
  fileName?: string,
  duration?: number,
  voice?: boolean,
  animated?: boolean,
  setName?: string
};

type LocalStickerSetReg = {
  title: string,
  kind: 'stickers' | 'emoji',
  docIds: number[],
  official?: boolean
};

async function registerDocument(reg: LocalDocumentReg): Promise<number> {
  await updateRegistry<LocalDocumentReg>('documents', (entries) => {
    entries[String(reg.fileId)] = reg;
  });
  return reg.fileId;
}

async function getDocumentReg(docId: number): Promise<LocalDocumentReg | undefined> {
  const entries = await readRegistry<LocalDocumentReg>('documents');
  return entries[String(docId)];
}

/** fix10 (A5): content hash for pack-merge dedupe. putLocalFile is
 * NOT content-addressed (every call mints a fresh file id), so
 * "is this exact file already in the set" can only be answered by
 * hashing bytes — the incoming item's bytes directly, and the stored
 * file bodies of the set's existing documents. SHA-256 via
 * crypto.subtle, available in the worker and in the diag harness. */
async function hashBytesHex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest('SHA-256', view.slice().buffer as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hashLocalFileHex(fileId: number): Promise<string | undefined> {
  const record = await LocalDb.get<any>('files', fileId);
  if(!record?.bytes) {
    return undefined;
  }
  return hashBytesHex(record.bytes);
}

/** fix10 (A5): the single-file imports set — a plain registry set
 * like any imported pack (so listing / deletion share one path),
 * filled one file at a time by localMode.importSingleIcon. */
const LOCAL_SINGLE_FILES_SET = 'LocalSingleFiles';

function buildDocumentObject(docId: number, reg: LocalDocumentReg): any {
  const attributes: any[] = [];
  if(reg.width && reg.height) {
    attributes.push({_: 'documentAttributeImageSize', w: reg.width, h: reg.height});
  }
  // * fix10 (C3): set documents carry the set kind 'stickers' (plural)
  // * and must still become real stickers — through fix9 they got NO
  // * sticker attribute at all, so a "sticker" sent from an imported
  // * pack (or from the built-in Hot Cherry / starter sets) was stored
  // * as a bare document and rendered as an "Unknown.file" bubble
  // * instead of a sticker bubble
  if(reg.kind === 'sticker' || reg.kind === 'stickers' || reg.kind === 'emoji') {
    attributes.push({
      _: 'documentAttributeSticker',
      pFlags: {},
      alt: reg.alt || '',
      stickerset: {_: 'inputStickerSetEmpty'}
    });
  }
  if(reg.kind === 'emoji') {
    attributes.push({
      _: 'documentAttributeCustomEmoji',
      pFlags: {},
      alt: reg.alt || '',
      stickerset: {_: 'inputStickerSetEmpty'}
    });
  }
  if(reg.kind === 'audio' || reg.voice) {
    attributes.push({
      _: 'documentAttributeAudio',
      pFlags: reg.voice ? {voice: true} : {},
      duration: reg.duration || 0
    });
  }
  if(reg.kind === 'video') {
    attributes.push({
      _: 'documentAttributeVideo',
      pFlags: {},
      duration: reg.duration || 0,
      w: reg.width || 0,
      h: reg.height || 0
    });
  }
  if(reg.animated) {
    attributes.push({_: 'documentAttributeAnimated'});
  }
  if(reg.fileName) {
    attributes.push({_: 'documentAttributeFilename', file_name: reg.fileName});
  }
  // * fix11 (C3): a .tgs sticker document must carry the canonical
  // * 'AnimatedSticker.tgs' filename — appDocsManager.saveDoc only
  // * types a document as a Lottie sticker when its mime is
  // * application/x-tgsticker AND its filename is exactly that;
  // * without it the doc fell through to the plain-document branch
  // * and rendered as an "Unknown.file" bubble even though the
  // * sticker attribute was present (twtest15, g1 message id 5)
  if(reg.mime === 'application/x-tgsticker' &&
    (reg.kind === 'sticker' || reg.kind === 'stickers' || reg.kind === 'emoji') &&
    !reg.fileName) {
    attributes.push({_: 'documentAttributeFilename', file_name: 'AnimatedSticker.tgs'});
  }

  const document: any = {
    _: 'document',
    pFlags: {},
    id: docId,
    access_hash: 0,
    file_reference: new Uint8Array(0),
    date: nowDate(),
    mime_type: reg.mime,
    size: reg.size,
    dc_id: App.baseDcId || 2,
    attributes
  };

  // * a thumb entry pointing at the document itself (the getFile handler
  // * ignores thumb_size and serves the whole body, which for webp
  // * stickers / small images is exactly what the panel wants)
  if(reg.width && reg.height) {
    document.thumbs = [{_: 'photoSize', type: 's', w: reg.width, h: reg.height, size: reg.size}];
  }

  return document;
}

async function registerPhoto(fileId: number, width: number, height: number): Promise<void> {
  await updateRegistry<{width: number, height: number}>('photos', (entries) => {
    entries[String(fileId)] = {width, height};
  });
}

async function buildPhotoObject(photoId: number): Promise<any | undefined> {
  const file = await LocalDb.get<any>('files', photoId);
  if(!file) {
    return undefined;
  }
  const photos = await readRegistry<{width: number, height: number}>('photos');
  const dims = photos[String(photoId)] || {width: 800, height: 600};
  const size = {w: dims.width, h: dims.height, size: file.size};
  return {
    _: 'photo',
    pFlags: {},
    id: photoId,
    access_hash: 0,
    file_reference: new Uint8Array(0),
    date: nowDate(),
    sizes: [
      {_: 'photoSize', type: 's', ...size},
      {_: 'photoSize', type: 'y', ...size}
    ],
    dc_id: App.baseDcId || 2
  };
}

/** buildTextMessage + a MessageMedia — the shape injectPeerMessage's
 * media branch and every sendMedia answer share. */
function buildMediaMessage(options: {
  id: number,
  peer: any,
  fromId: number,
  out: boolean,
  date: number,
  text: string,
  entities?: any[],
  replyTo?: any,
  silent?: boolean,
  media: any,
  groupedId?: string
}): any {
  const message = buildTextMessage(options);
  message.media = options.media;
  if(options.groupedId !== undefined) {
    message.grouped_id = options.groupedId;
  }
  return message;
}

// * --- upload assembly ---
// * apiFileManager.upload() sends the body in slices keyed by a random
// * file_id; the parts live in worker memory until a sendMedia /
// * editChatPhoto / uploadProfilePhoto call consumes them.
const uploadParts = new Map<string, Map<number, Uint8Array>>();

function saveUploadPart(params: any): any {
  const key = String(params?.file_id);
  let parts = uploadParts.get(key);
  if(!parts) {
    parts = new Map();
    uploadParts.set(key, parts);
  }
  const bytes = params?.bytes instanceof Uint8Array ? params.bytes : new Uint8Array(params?.bytes || []);
  parts.set(params?.file_part || 0, bytes);
  return {_: 'boolTrue'};
}

function takeUploadedFile(inputFile: any): Uint8Array {
  const key = String(inputFile?.id);
  const parts = uploadParts.get(key);
  if(!parts || !inputFile?.parts) {
    throw badRequestError('FILE_PARTS_MISSING', 'Local mode: uploaded file parts are missing');
  }
  uploadParts.delete(key);

  let total = 0;
  const ordered: Uint8Array[] = [];
  for(let i = 0; i < inputFile.parts; i++) {
    const part = parts.get(i);
    if(!part) {
      throw badRequestError('FILE_PARTS_MISSING', 'Local mode: an uploaded file part is missing');
    }
    ordered.push(part);
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for(const part of ordered) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function mimeFromName(name: string | undefined, fallback: string): string {
  const ext = (name || '').split('.').pop()?.toLowerCase();
  switch(ext) {
    case 'jpg': case 'jpeg': return 'image/jpeg';
    case 'png': return 'image/png';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    case 'mp3': return 'audio/mpeg';
    case 'ogg': case 'opus': return 'audio/ogg';
    case 'm4a': return 'audio/mp4';
    case 'mp4': return 'video/mp4';
    case 'webm': return 'video/webm';
    case 'pdf': return 'application/pdf';
    default: return fallback;
  }
}

/** Pixel size from raw image bytes (PNG/JPEG/GIF/WebP); undefined when
 * the format is not recognized — callers fall back to 800x600. */
function imageSizeFromBytes(bytes: Uint8Array): {width: number, height: number} | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    // PNG
    if(bytes.length > 24 && view.getUint32(0) === 0x89504E47) {
      return {width: view.getUint32(16), height: view.getUint32(20)};
    }
    // GIF
    if(bytes.length > 10 && view.getUint32(0) === 0x47494638) {
      return {width: view.getUint16(6, true), height: view.getUint16(8, true)};
    }
    // WebP
    if(bytes.length > 30 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250) {
      const kind = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
      if(kind === 'VP8 ') {
        return {width: view.getUint16(26, true) & 0x3FFF, height: view.getUint16(28, true) & 0x3FFF};
      }
      if(kind === 'VP8L') {
        const bits = view.getUint32(21, true);
        return {width: (bits & 0x3FFF) + 1, height: ((bits >> 14) & 0x3FFF) + 1};
      }
      if(kind === 'VP8X') {
        return {
          width: (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1,
          height: (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1
        };
      }
    }
    // JPEG: scan for a SOF marker
    if(bytes.length > 4 && view.getUint16(0) === 0xFFD8) {
      let offset = 2;
      while(offset + 9 < bytes.length) {
        if(bytes[offset] !== 0xFF) {
          offset++;
          continue;
        }
        const marker = bytes[offset + 1];
        if(marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
          return {width: view.getUint16(offset + 7), height: view.getUint16(offset + 5)};
        }
        const length = view.getUint16(offset + 2);
        if(length < 2) break;
        offset += 2 + length;
      }
    }
  } catch(err) {}
  return undefined;
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for(let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// * --- built-in + seeded packs ---
// * Seeding is idempotent: the registries persist, and a seeded flag in
// * the meta store keeps restarts from duplicating documents.
// * single-flight (fix4): several first-run flows call this concurrently
// * (getAllStickers, getStickerSet, the emoji panel), and the seeded flag
// * is only written at the very end — without the guard each caller
// * re-registers the same packs, minting duplicate file ids for identical
// * bytes (twtest9 saw the seed files registered three apiece)
let builtinSetsPromise: Promise<void> | undefined;

function ensureBuiltinSets(): Promise<void> {
  if(!builtinSetsPromise) {
    builtinSetsPromise = ensureBuiltinSetsInner().catch((err) => {
      builtinSetsPromise = undefined;
      throw err;
    });
  }
  return builtinSetsPromise;
}

async function ensureBuiltinSetsInner(): Promise<void> {
  const flag = await LocalDb.get<any>('meta', 'builtinSetsSeeded');
  if(flag?.done) {
    return;
  }

  const sets = await readRegistry<LocalStickerSetReg>('stickerSets');
  const registerSetDocs = async(
    shortName: string,
    title: string,
    kind: 'stickers' | 'emoji',
    items: {alt: string, width: number, height: number, mime: string, bytes: Uint8Array}[],
    official: boolean
  ) => {
    const docIds: number[] = [];
    for(const item of items) {
      const fileId = await putLocalFile(item.bytes, item.mime);
      await registerDocument({
        fileId,
        mime: item.mime,
        size: item.bytes.length,
        width: item.width,
        height: item.height,
        alt: item.alt,
        kind,
        animated: item.mime === 'application/x-tgsticker',
        setName: shortName
      });
      docIds.push(fileId);
    }
    sets[shortName] = {title, kind, docIds, official};
  };

  // * built-in custom emoji (status icons + reactions + emoji panel)
  await registerSetDocs('LocalEmoji', '本地常用表情', 'emoji',
    BUILTIN_EMOJI_ASSETS.map((asset) => ({
      alt: asset.alt, width: 128, height: 128, mime: asset.mime, bytes: base64ToBytes(asset.bytesBase64)
    })), true);

  // * built-in starter stickers (panel works offline out of the box)
  await registerSetDocs(BUILTIN_STICKER_SET.shortName, BUILTIN_STICKER_SET.title, 'stickers',
    BUILTIN_STICKER_SET.stickers.map((sticker) => ({
      alt: sticker.alt, width: sticker.width, height: sticker.height, mime: 'image/webp', bytes: base64ToBytes(sticker.base64)
    })), true);

  // * packs poured in before the build (seed-packs/, see its README)
  for(const pack of SEED_PACKS) {
    await registerSetDocs(pack.shortName, pack.title, pack.kind,
      pack.items.map((item) => ({
        alt: item.alt, width: item.width, height: item.height, mime: item.mime, bytes: base64ToBytes(item.base64)
      })), true);
  }

  await updateRegistry<LocalStickerSetReg>('stickerSets', (entries) => {
    Object.assign(entries, sets);
  });
  await LocalDb.put('meta', {key: 'builtinSetsSeeded', done: true});
}

/** Stable numeric id for a sticker set (the TL StickerSet.id). */
function stickerSetId(shortName: string): number {
  let hash = 0;
  for(let i = 0; i < shortName.length; i++) {
    hash = ((hash * 31) + shortName.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) + 1;
}

async function buildStickerSetObject(shortName: string, reg: LocalStickerSetReg): Promise<any> {
  return {
    _: 'stickerSet',
    pFlags: {
      official: !!reg.official,
      emojis: reg.kind === 'emoji' ? true : undefined
    },
    id: stickerSetId(shortName),
    access_hash: 0,
    title: reg.title,
    short_name: shortName,
    count: reg.docIds.length,
    hash: 0
  };
}

async function documentsOf(docIds: number[]): Promise<any[]> {
  const out: any[] = [];
  for(const docId of docIds) {
    const reg = await getDocumentReg(docId);
    if(reg) {
      out.push(buildDocumentObject(docId, reg));
    }
  }
  return out;
}


// * --- sender switch (item 10) ---
// * Per-peer record of who the composer currently speaks as. Absent (or
// * self) means "myself". The data layer consults it in sendMedia /
// * sendMultiMedia; text is rerouted one level up in appMessagesManager
// * because sendText never reaches a sendMedia-style handler.
async function getSenderSwitch(peerId: number): Promise<{fromId: number} | undefined> {
  const entries = await readRegistry<{fromId: number}>('senderSwitch');
  const entry = entries[String(peerId)];
  return entry && entry.fromId && entry.fromId !== LOCAL_SELF_USER_ID ? {fromId: entry.fromId} : undefined;
}

async function setSenderSwitch(peerId: number, fromId: number): Promise<void> {
  await updateRegistry<{fromId: number}>('senderSwitch', (entries) => {
    if(fromId && fromId !== LOCAL_SELF_USER_ID) {
      entries[String(peerId)] = {fromId};
    } else {
      delete entries[String(peerId)];
    }
  });
}

// * --- message time override (fix7, D1): REMOVED by fix13 ---
// * The per-peer "future messages carry this time" registry is gone
// * by the user's word (2026-12-04): sends always carry the current
// * time, and the only way to change a moment is rewriting a SENT
// * message (retimeLocalMessage below). A 'messageTimeOverride'
// * registry record left in an old profile is simply never read
// * again — inert data, no migration needed.

// * --- fix7 (D4): the group online-count override registry --------
// * The group profile editor's "online count" field. Upstream computes
// * a group's online count by counting userStatusOnline members (or
// * an RPC for big megagroups) — a fabricated roster cannot produce
// * the number the user wants to show, so the profile manager's
// * getOnlines short-circuits to this registry for local chats.
// * Stored per chat id (positive), 0/absent = no override.
async function getChatOnlineOverride(chatId: number): Promise<number | undefined> {
  const entries = await readRegistry<number>('chatOnlineOverride');
  const value = entries[String(chatId)];
  return value !== undefined && value > 0 ? value : undefined;
}

async function setChatOnlineOverride(chatId: number, count: number): Promise<void> {
  await updateRegistry<number>('chatOnlineOverride', (entries) => {
    if(count > 0) {
      entries[String(chatId)] = count;
    } else {
      delete entries[String(chatId)];
    }
  });
}

// * --- InputMedia -> MessageMedia (upload assembly lands here) ---
async function mediaFromInputMedia(inputMedia: any): Promise<any> {
  switch(inputMedia?._) {
    case 'inputMediaUploadedPhoto': {
      const bytes = takeUploadedFile(inputMedia.file);
      const mime = mimeFromName(inputMedia.file?.name, 'image/jpeg');
      const fileId = await putLocalFile(bytes, mime);
      const dims = imageSizeFromBytes(bytes) || {width: 800, height: 600};
      await registerPhoto(fileId, dims.width, dims.height);
      const photo = await buildPhotoObject(fileId);
      return {_: 'messageMediaPhoto', pFlags: {}, photo};
    }

    case 'inputMediaUploadedDocument': {
      const bytes = takeUploadedFile(inputMedia.file);
      const attrs: any[] = inputMedia.attributes || [];
      const fileNameAttr = attrs.find((attr) => attr._ === 'documentAttributeFilename');
      const audioAttr = attrs.find((attr) => attr._ === 'documentAttributeAudio');
      const videoAttr = attrs.find((attr) => attr._ === 'documentAttributeVideo');
      const stickerAttr = attrs.find((attr) => attr._ === 'documentAttributeSticker');
      const imageSizeAttr = attrs.find((attr) => attr._ === 'documentAttributeImageSize');
      const fileName = fileNameAttr?.file_name || inputMedia.file?.name || 'file';
      const mime = inputMedia.mime_type || mimeFromName(fileName, 'application/octet-stream');
      const fileId = await putLocalFile(bytes, mime);

      let kind: LocalDocumentReg['kind'] = 'file';
      if(audioAttr) kind = 'audio';
      else if(videoAttr) kind = 'video';
      else if(stickerAttr) kind = 'sticker';

      const reg: LocalDocumentReg = {
        fileId,
        mime,
        size: bytes.length,
        kind,
        fileName: kind === 'file' || kind === 'audio' || kind === 'video' ? fileName : undefined,
        duration: audioAttr?.duration ?? videoAttr?.duration,
        voice: audioAttr ? !!audioAttr.pFlags?.voice : undefined,
        width: imageSizeAttr?.w ?? videoAttr?.w,
        height: imageSizeAttr?.h ?? videoAttr?.h,
        alt: stickerAttr?.alt,
        animated: attrs.some((attr) => attr._ === 'documentAttributeAnimated') || mime === 'application/x-tgsticker'
      };
      if(kind === 'file' && mime.startsWith('image/')) {
        const dims = imageSizeFromBytes(bytes);
        if(dims) {
          reg.width = dims.width;
          reg.height = dims.height;
        }
      }

      await registerDocument(reg);
      return {_: 'messageMediaDocument', pFlags: {}, document: buildDocumentObject(fileId, reg)};
    }

    case 'inputMediaPhoto': {
      const photo = await buildPhotoObject(+inputMedia.id?.id);
      if(!photo) {
        throw badRequestError('PHOTO_INVALID', 'Local mode: unknown local photo');
      }
      return {_: 'messageMediaPhoto', pFlags: {}, photo};
    }

    case 'inputMediaDocument': {
      const docId = +inputMedia.id?.id;
      const reg = await getDocumentReg(docId);
      if(!reg) {
        throw badRequestError('DOCUMENT_INVALID', 'Local mode: unknown local document');
      }
      return {_: 'messageMediaDocument', pFlags: {}, document: buildDocumentObject(docId, reg)};
    }

    default:
      throw badRequestError('INPUT_MEDIA_INVALID', 'Local mode: unsupported input media ' + inputMedia?._);
  }
}

/** Media descriptor coming from the assistant / sender-switch inject
 * path (raw bytes, not an upload) -> MessageMedia. */
async function mediaFromDescriptor(desc: any): Promise<any> {
  // * references to already-stored media (sticker/document resends and
  // * the sender-switch reroute of panel picks)
  if(desc.kind === 'documentRef') {
    const reg = await getDocumentReg(+desc.document_id);
    if(!reg) {
      throw badRequestError('DOCUMENT_INVALID', 'Local mode: unknown local document');
    }
    return {_: 'messageMediaDocument', pFlags: {}, document: buildDocumentObject(+desc.document_id, reg)};
  }
  if(desc.kind === 'photoRef') {
    const photo = await buildPhotoObject(+desc.photo_id);
    if(!photo) {
      throw badRequestError('PHOTO_INVALID', 'Local mode: unknown local photo');
    }
    return {_: 'messageMediaPhoto', pFlags: {}, photo};
  }

  const bytes: Uint8Array = desc.bytes instanceof Uint8Array ? desc.bytes : new Uint8Array(desc.bytes || []);
  const mime = desc.mime || 'application/octet-stream';
  const fileId = await putLocalFile(bytes, mime);

  if(desc.kind === 'photo') {
    const dims = (desc.width && desc.height) ?
      {width: desc.width, height: desc.height} :
      imageSizeFromBytes(bytes) || {width: 800, height: 600};
    await registerPhoto(fileId, dims.width, dims.height);
    return {_: 'messageMediaPhoto', pFlags: {}, photo: await buildPhotoObject(fileId)};
  }

  const kind: LocalDocumentReg['kind'] =
    desc.kind === 'voice' || desc.kind === 'audio' ? 'audio' :
    desc.kind === 'video' ? 'video' :
    desc.kind === 'sticker' ? 'sticker' :
    desc.kind === 'emoji' ? 'emoji' : 'file';
  const reg: LocalDocumentReg = {
    fileId,
    mime,
    size: bytes.length,
    kind,
    fileName: desc.file_name,
    duration: desc.duration,
    voice: desc.kind === 'voice',
    width: desc.width,
    height: desc.height,
    alt: desc.alt,
    animated: mime === 'application/x-tgsticker'
  };
  await registerDocument(reg);
  return {_: 'messageMediaDocument', pFlags: {}, document: buildDocumentObject(fileId, reg)};
}

/** The Updates answer for a media send: the manager feeds it through
 * processUpdateMessage exactly like a real server answer, which is what
 * reconciles the pending bubble with the stored message. Channel peers
 * get updateNewChannelMessage, everything else updateNewMessage. */
async function buildUpdatesForSent(peerId: number, messages: any[], randomIds?: (any | undefined)[]): Promise<any> {
  const chat = peerId < 0 ? await resolveChat(-peerId) : undefined;
  const isChannel = chat?._ === 'channel';
  const updates: any[] = [];
  // * fix7 (D7): an updateMessageID per message, FIRST in the list
  // * (apiUpdatesManager: "should be first because of
  // * updateMessageID"). It is the only link between the composer's
  // * pending bubble (keyed by random_id) and the stored message;
  // * without it the pending bubble never reconciles and stays on
  // * screen as a stuck "sending" ghost next to the real bubble —
  // * the one-photo-two-bubbles defect. Text sends don't need it:
  // * their updateShortSentMessage answer makes the manager
  // * synthesize the mapping itself.
  if(randomIds) {
    for(let i = 0; i < messages.length; i++) {
      if(randomIds[i] !== undefined) {
        updates.push({_: 'updateMessageID', id: messages[i].id, random_id: randomIds[i]});
      }
    }
  }
  for(let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if(isChannel) {
      // * fix5: a channel update must carry the CHANNEL's pts, not the
      // * shared counter. saveLocalMessage has already bumped chat.pts
      // * once per saved message by the time this runs, so the batch
      // * reports ascending values ending at chat.pts. The global value
      // * made processUpdate see a pts hole against the channel state
      // * on every send and answer with a spurious difference fetch
      // * (twtest10 pageerror family: channel pts incoherence).
      const pts = ((chat as any).pts || messages.length) - (messages.length - 1 - i);
      updates.push({_: 'updateNewChannelMessage', message, pts, pts_count: 1});
    } else {
      const pts = await nextPts();
      updates.push({_: 'updateNewMessage', message, pts, pts_count: 1});
    }
  }
  const {users, chats} = await datasetPeers();
  return {_: 'updates', updates, users, chats, date: nowDate(), seq: 0};
}

// * --- search (item 4) ---
function messageMatchesFilter(message: any, filter: any): boolean {
  const media = message.media;
  const docAttrs: any[] = media?.document?.attributes || [];
  switch(filter?._ || 'inputMessagesFilterEmpty') {
    case 'inputMessagesFilterEmpty':
      return true;
    case 'inputMessagesFilterPhotos':
      return media?._ === 'messageMediaPhoto';
    case 'inputMessagesFilterPhotoVideo':
      return media?._ === 'messageMediaPhoto' ||
        (media?._ === 'messageMediaDocument' && (media.document?.mime_type || '').startsWith('video/'));
    case 'inputMessagesFilterDocument':
      return media?._ === 'messageMediaDocument';
    case 'inputMessagesFilterVoice':
      return media?._ === 'messageMediaDocument' &&
        docAttrs.some((attr) => attr._ === 'documentAttributeAudio' && attr.pFlags?.voice);
    case 'inputMessagesFilterMusic':
      return media?._ === 'messageMediaDocument' &&
        docAttrs.some((attr) => attr._ === 'documentAttributeAudio' && !attr.pFlags?.voice);
    case 'inputMessagesFilterPhoneCalls':
      return message._ === 'messageService' && message.action?._ === 'messageActionPhoneCall';
    case 'inputMessagesFilterPinned':
      // * fix7 (D5): the pinned bar's data source — this case was
      // * missing entirely, so a pinned search fell into the default
      // * pass-through and returned every message in the chat
      return !!message?.pFlags?.pinned;
    default:
      // * unmodelled filters (round video, GIFs, URLs, ...) degrade to a
      // * plain pass so the tab still shows its text matches
      return true;
  }
}

function filterMessages(messages: any[], params: any): any[] {
  const q = (params?.q || '').toLowerCase();
  let out = messages.filter((message) =>
    messageMatchesFilter(message, params?.filter) &&
    (!q || (message.message || '').toLowerCase().includes(q)));
  const fromId = params?.from_id ? inputUserToId(params.from_id) : undefined;
  if(fromId !== undefined) {
    out = out.filter((message) => message.from_id?.user_id === fromId);
  }
  if(params?.min_date) {
    out = out.filter((message) => message.date >= params.min_date);
  }
  if(params?.max_date) {
    out = out.filter((message) => message.date <= params.max_date);
  }
  return out.sort((a, b) => b.id - a.id);
}

async function searchGlobalDataset(params: any): Promise<any> {
  const dialogs = await LocalDb.getAll<LocalDialogRecord>('dialogs');
  let all: any[] = [];
  for(const dialog of dialogs) {
    const records = await LocalDb.getMessagesByPeer(dialog.peerId);
    all = all.concat(records.map((record) => record.message));
  }
  const matched = filterMessages(all, params);
  const total = matched.length;

  let start = params?.offset_rate || 0;
  if(params?.offset_id) {
    const idx = matched.findIndex((message) => message.id === params.offset_id &&
      (!params.offset_peer || inputPeerToPeerId(params.offset_peer) === undefined ||
        message.peer_id?.user_id === inputPeerToPeerId(params.offset_peer) ||
        message.peer_id?.chat_id === -(inputPeerToPeerId(params.offset_peer) || 0) ||
        message.peer_id?.channel_id === -(inputPeerToPeerId(params.offset_peer) || 0)));
    if(idx >= 0) {
      start = idx + 1 + (params?.add_offset || 0);
    }
  }
  const limit = params?.limit || 50;
  const page = matched.slice(start, start + limit);
  const {users, chats} = await datasetPeers();

  const result: any = {
    _: 'messages.messagesSlice',
    pFlags: {},
    count: total,
    messages: page,
    topics: [],
    chats,
    users
  };
  if(start + page.length < total) {
    result.next_rate = start + page.length;
  }
  return result;
}

// * --- wallpapers (item 6) ---
const LOCAL_WALLPAPERS: {id: number, slug: string, background: number, second?: number, rotation?: number}[] = [
  {id: 1000001, slug: 'local-midnight', background: 0x1B273B, second: 0x0E1622},
  {id: 1000002, slug: 'local-forest', background: 0x1E3A2F, second: 0x12241C},
  {id: 1000003, slug: 'local-wine', background: 0x3B1E24, second: 0x241116},
  {id: 1000004, slug: 'local-violet', background: 0x2A1B3D, second: 0x4A2B6D, rotation: 45},
  {id: 1000005, slug: 'local-sunset', background: 0x3D2A1B, second: 0x6D4A2B, rotation: 45},
  {id: 1000006, slug: 'local-paper', background: 0xE8EAED, second: 0xD5D9DE}
];

function buildWallPaperObject(def: typeof LOCAL_WALLPAPERS[number]): any {
  const settings: any = {
    _: 'wallPaperSettings',
    pFlags: {},
    background_color: def.background
  };
  if(def.second !== undefined) {
    settings.second_background_color = def.second;
  }
  if(def.rotation !== undefined) {
    settings.rotation = def.rotation;
  }
  // * fix4: these are pure gradient backgrounds, so the object must be
  // * wallPaperNoFile. The old wallPaper shape carried a slug but no
  // * document: chatBackground's getWallPaperUrl only treats a wallpaper
  // * as color-only when it has colors AND no slug, so the preview tried
  // * to download a pattern document that does not exist and rendered
  // * blank; appThemesManager.saveWallPaper also calls saveDoc on
  // * wallPaper.document (undefined) for the non-NoFile shape. NoFile
  // * objects carry no slug field — the defs keep theirs for lookup.
  return {
    _: 'wallPaperNoFile',
    pFlags: {default: true},
    id: def.id,
    settings
  };
}

function findLocalWallPaper(input: any): any | undefined {
  if(!input) {
    return undefined;
  }
  const def = LOCAL_WALLPAPERS.find((wp) =>
    (input.slug && wp.slug === input.slug) ||
    (input.id !== undefined && wp.id === +input.id));
  return def ? buildWallPaperObject(def) : undefined;
}

async function chatWallPaperFor(peerId: number): Promise<any | undefined> {
  const entries = await readRegistry<any>('chatWallPapers');
  const stored = entries[String(peerId)];
  if(stored && stored._ === 'wallPaper') {
    // * pre-fix4 records hold the old document-less wallPaper shape;
    // * rebuild the same id as wallPaperNoFile (fix4, see above)
    return findLocalWallPaper({id: stored.id});
  }
  return stored;
}


// * --- phase 3 handler table (merged into `handlers` below) ---
const phase3Handlers: {[method: string]: LocalHandler} = {
  // * --- uploads: parts are assembled in memory and consumed by the
  // * send / photo calls (see takeUploadedFile) ---
  'upload.saveFilePart': async(params) => saveUploadPart(params),
  'upload.saveBigFilePart': async(params) => saveUploadPart(params),

  // * --- downloads: every local location kind resolves to a files-store
  // * id (peer photos already did; photo/document locations join them —
  // * a document/photo id IS its file id, see LocalDocumentReg) ---
  'upload.getFile': async(params) => {
    const location = params?.location;
    let fileId: number | undefined;
    if(location?._ === 'inputPeerPhotoFileLocation' || location?._ === 'inputProfilePhotoFileLocation') {
      fileId = +location.photo_id;
    } else if(location?._ === 'inputPhotoFileLocation' || location?._ === 'inputDocumentFileLocation') {
      fileId = +location.id;
    }

    if(fileId === undefined || Number.isNaN(fileId)) {
      log.warn('unhandled getFile location', location?._);
      throw notImplementedError('upload.getFile');
    }

    const file = await LocalDb.get<any>('files', fileId);
    if(!file) {
      throw badRequestError('FILE_ID_INVALID', 'Local mode: unknown local file');
    }

    const offset = params?.offset || 0;
    const limit = params?.limit || file.size;
    const bytes = new Uint8Array(file.bytes).subarray(offset, offset + limit);
    return {
      _: 'upload.file',
      type: storageFileType(file.mime),
      mtime: file.mtime,
      bytes
    };
  },

  // * --- sending media (item 1) ---
  // * fix8 (defect 2): the album path (sendGrouped) converts every
  // * uploaded item through messages.uploadMedia before it can build
  // * the sendMultiMedia batch — without a handler here the local
  // * dispatcher threw notImplementedError, the batch aborted as a
  // * whole and the album vanished without a bubble or a stored
  // * message (twtest13). The conversion is exactly what
  // * mediaFromInputMedia already does for sendMedia: an uploaded
  // * photo/document becomes its stored MessageMedia, and an
  // * already-stored inputMediaPhoto resolves back to the same
  // * photo, so the returned media's id lines up with the
  // * inputMediaPhoto the manager builds from it.
  'messages.uploadMedia': async(params) => {
    await ensureSelfInDb();
    return mediaFromInputMedia(params?.media);
  },

  'messages.sendMedia': async(params) => {
    await ensureSelfInDb();
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: sendMedia without a peer');
    }

    // * sender switch: media sent while switched is authored by the
    // * selected member, same as text
    const switched = await getSenderSwitch(peerId);
    const randomId = params?.random_id !== undefined ? String(params.random_id) : undefined;
    // * channels keep the Updates-container answer with the channel's
    // * own pts sequence (fix5). Since fix8 (defect 1) EVERY branch
    // * answers with that container — see the note at the bottom of
    // * this handler for why the short answer had to go.
    const chatRecord = peerId < 0 ? await resolveChat(-peerId) : undefined;
    const isChannelPeer = chatRecord?._ === 'channel';

    // * fix7 (D7): a retried send carries the same random_id — answer
    // * with the already stored message instead of writing a second
    // * one (the dedup messages.sendMessage always had; sendMedia
    // * lacked it, so a retry duplicated the photo outright)
    if(randomId !== undefined && !switched) {
      const records = await LocalDb.getMessagesByPeer(peerId);
      const existing = records.find((record) => record.randomId === randomId);
      if(existing) {
        if(isChannelPeer) {
          return buildUpdatesForSent(peerId, [existing.message]);
        }
        // * fix8 (defect 1): the dedup answer takes the same
        // * Updates-container shape as a fresh send (below) — the
        // * fix7 short answer is discarded by the manager's update
        // * dispatcher, so a retried photo's pending bubble never
        // * retired either.
        return buildUpdatesForSent(peerId, [existing.message], [params?.random_id]);
      }
    }

    const media = await mediaFromInputMedia(params?.media);
    const message = buildMediaMessage({
      id: await nextMessageId(),
      peer: await outputPeer(peerId),
      fromId: switched ? switched.fromId : LOCAL_SELF_USER_ID,
      out: !switched,
      // * fix13: the current time (the fix7 (D1) override is gone)
      date: nowDate(),
      text: params?.message || '',
      entities: params?.entities,
      replyTo: inputReplyToHeader(params?.reply_to),
      silent: !!params?.silent,
      media
    });
    await saveLocalMessage(peerId, message, {randomId});

    if(switched || isChannelPeer) {
      // * the pending bubble is mine, the stored message is the
      // * member's: the container + updateMessageID pairing is what
      // * lets the manager retire the pending bubble onto it.
      // * Channels take the same container (their own pts sequence)
      // * in the exact fix5 shape — no updateMessageID prefix.
      return buildUpdatesForSent(peerId, [message], isChannelPeer ? undefined : [params?.random_id]);
    }

    // * fix8 (defect 1): answer with the Updates container, like
    // * the switched/channel branches above. fix7's
    // * updateShortSentMessage experiment was wrong for sendMedia:
    // * apiUpdatesManager.processUpdateMessage has NO
    // * updateShortSentMessage case (only the composer's own text
    // * path synthesizes that shape for itself), so the answer fell
    // * into the default branch and was discarded — the pending
    // * bubble never retired, stayed "sending" for the whole
    // * session, its context menu stayed empty, and because the
    // * discarded answer still carried a pts the manager never
    // * applied, every later message in the chat hit a pts hole
    // * and parked behind it (twtest13: a photo wedged the whole
    // * chat until reload). The container's updateMessageID (first)
    // * + updateNewMessage pair is what sendFile's invokeSend feeds
    // * processUpdateMessage on the real client too, and its pts
    // * comes from nextPts() inside buildUpdatesForSent, keeping
    // * the local counter and the manager in lockstep.
    return buildUpdatesForSent(peerId, [message], [params?.random_id]);
  },

  'messages.sendMultiMedia': async(params) => {
    await ensureSelfInDb();
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: sendMultiMedia without a peer');
    }

    const switched = await getSenderSwitch(peerId);
    const peer = await outputPeer(peerId);
    const messages: any[] = [];
    const randomIds: (any | undefined)[] = [];
    // * fix13: one current-time date for the whole album (the fix7
    // * (D1) send-time override is gone)
    const albumDate = nowDate();
    let groupedId: string | undefined;
    // * fix8 (defect 2): the items live in `multi_media` — that is
    // * the field sendGrouped actually sends (and the only one the
    // * real API defines). This handler read `media` instead, so
    // * every real album iterated an empty list, stored nothing and
    // * answered an empty container: the album vanished without a
    // * trace (twtest13). The handler-level diag shared the wrong
    // * field name, which is why it never caught this — it now
    // * calls with `multi_media`, like the manager does.
    for(const item of params?.multi_media || []) {
      const media = await mediaFromInputMedia(item.media);
      const id = await nextMessageId();
      if(groupedId === undefined) {
        groupedId = String(id);
      }
      const message = buildMediaMessage({
        id,
        peer,
        fromId: switched ? switched.fromId : LOCAL_SELF_USER_ID,
        out: !switched,
        date: albumDate,
        text: item.message || '',
        entities: item.entities,
        media,
        groupedId
      });
      await saveLocalMessage(peerId, message, {
        randomId: item.random_id !== undefined ? String(item.random_id) : undefined
      });
      messages.push(message);
      randomIds.push(item.random_id);
    }
    // * fix7 (D7): the album path only ever processes the container —
    // * the per-item updateMessageID updates inside it are what pair
    // * each pending album bubble with its stored message. Channels
    // * keep the pre-fix7 container shape (no prefix), as in sendMedia.
    const albumChat = peerId < 0 ? await resolveChat(-peerId) : undefined;
    return buildUpdatesForSent(peerId, messages, albumChat?._ === 'channel' ? undefined : randomIds);
  },

  // * --- search (item 4): same messagesSlice shape as getHistory, so
  // * the native result list + jump-to-message pipeline just works ---
  'messages.search': async(params) => {
    await ensureSelfInDb();
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId === undefined || params?.peer?._ === 'inputPeerEmpty') {
      return searchGlobalDataset(params);
    }

    const records = await LocalDb.getMessagesByPeer(peerId);
    const matched = filterMessages(records.map((record) => record.message), params);
    const total = matched.length;
    let start = 0;
    if(params?.offset_id) {
      const idx = matched.findIndex((message) => message.id === params.offset_id);
      start = idx >= 0 ? idx + 1 + (params?.add_offset || 0) : 0;
    }
    const limit = params?.limit || 50;
    const {users, chats} = await datasetPeers();
    return {
      _: 'messages.messagesSlice',
      pFlags: {},
      count: total,
      offset_id_offset: start,
      messages: matched.slice(start, start + limit),
      topics: [],
      chats,
      users
    };
  },

  'messages.searchGlobal': async(params) => {
    await ensureSelfInDb();
    return searchGlobalDataset(params);
  },

  // * --- quick reactions (item 6): the available set is backed by the
  // * built-in emoji documents; sendReaction replaces the own set on the
  // * stored message and answers with updateMessageReactions ---
  'messages.getAvailableReactions': async() => {
    await ensureBuiltinSets();
    const documents = await readRegistry<LocalDocumentReg>('documents');
    const reactions: any[] = [];
    for(const alt of ['👍', '❤️', '🔥', '🎉', '😂', '⭐', '💎', '👑', '🚀', '🐸']) {
      const entry = Object.entries(documents).find(([, reg]) => reg.kind === 'emoji' && reg.alt === alt);
      if(!entry) {
        continue;
      }
      const doc = buildDocumentObject(+entry[0], entry[1]);
      // * fix5: the layer-233 availableReaction shape — the emoticon
      // * lives in `reaction` (not `emoticon`) and the animations are
      // * *_animation (not *_icon). The old field names left
      // * select_animation undefined, and reactionsMenu.renderReactions
      // * crashed reading `.id` of it on every right-click (twtest10
      // * item 9, a fix4-exposed regression: fix4's reaction reads made
      // * the menu reach renderReactions for the first time).
      reactions.push({
        _: 'availableReaction',
        pFlags: {},
        reaction: alt,
        title: alt,
        static_icon: doc,
        appear_animation: doc,
        select_animation: doc,
        activate_animation: doc,
        effect_animation: doc,
        around_animation: doc,
        center_icon: doc
      });
    }
    return {_: 'messages.availableReactions', hash: 0, reactions};
  },

  'messages.sendReaction': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: sendReaction without a peer');
    }
    const record = await LocalDb.get<LocalMessageRecord>('messages', LocalDb.messageKey(peerId, params?.msg_id));
    if(!record) {
      throw badRequestError('MESSAGE_ID_INVALID', 'Local mode: sendReaction for an unknown message');
    }

    const reactions: any[] = params?.reaction || [];
    record.ownReactions = reactions.length ? reactions : undefined;
    const messageReactions = {
      _: 'messageReactions',
      pFlags: {},
      min: false,
      results: reactions.map((reaction) => ({
        _: 'reactionCount',
        reaction,
        count: 1,
        chosen_order: 0
      })),
      recent_reactions: reactions.map((reaction) => ({
        _: 'messagePeerReaction',
        // * fix6: pFlags must be present — the chat renderer reads
        // * `reaction.pFlags.unread` unguarded (reactions.ts), so a
        // * stored entry without it killed the whole reactions element
        // * on reload and the chip never came back (twtest11 item 1).
        // * The optimistic objects appReactionsManager builds live all
        // * carry pFlags, which is why it only broke after a refresh.
        pFlags: {},
        peer_id: peerUserPeer(LOCAL_SELF_USER_ID),
        date: nowDate(),
        reaction
      }))
    };
    if(reactions.length) {
      record.message.reactions = messageReactions;
    } else {
      delete record.message.reactions;
    }
    await LocalDb.put('messages', record);

    return {
      _: 'updates',
      updates: [{
        _: 'updateMessageReactions',
        peer: record.message.peer_id,
        msg_id: record.id,
        reactions: messageReactions
      }],
      users: [],
      chats: [],
      date: nowDate(),
      seq: 0
    };
  },

  // * --- sticker / emoji packs (items 6+7 merged): built-in sets,
  // * build-time seeded packs and runtime-imported packs all live in the
  // * same registries, so the panel shows them side by side and they
  // * survive restarts ---
  'messages.getAllStickers': async() => {
    await ensureBuiltinSets();
    const sets = await readRegistry<LocalStickerSetReg>('stickerSets');
    const objects: any[] = [];
    for(const [shortName, reg] of Object.entries(sets)) {
      objects.push(await buildStickerSetObject(shortName, reg));
    }
    return {_: 'messages.allStickers', hash: 0, sets: objects};
  },

  'messages.getStickerSet': async(params) => {
    await ensureBuiltinSets();
    const sets = await readRegistry<LocalStickerSetReg>('stickerSets');
    const input = params?.stickerset;
    let shortName: string | undefined;
    if(input?._ === 'inputStickerSetShortName') {
      shortName = input.short_name;
    } else if(input?._ === 'inputStickerSetID') {
      shortName = Object.keys(sets).find((name) => stickerSetId(name) === +input.id);
    }
    const reg = shortName ? sets[shortName] : undefined;
    if(!shortName || !reg) {
      throw badRequestError('STICKERSET_INVALID', 'Local mode: unknown sticker set');
    }

    const documents: any[] = [];
    const packs: any[] = [];
    for(const docId of reg.docIds) {
      const docReg = await getDocumentReg(docId);
      if(!docReg) {
        continue;
      }
      documents.push(buildDocumentObject(docId, docReg));
      packs.push({_: 'stickerPack', emoticon: docReg.alt || '', documents: [docId]});
    }
    return {
      _: 'messages.stickerSet',
      set: await buildStickerSetObject(shortName, reg),
      packs,
      keywords: [],
      documents
    };
  },

  'messages.getRecentStickers': async() => {
    const record = await LocalDb.get<any>('meta', 'recentStickers');
    const docIds: number[] = record?.docIds || [];
    return {_: 'messages.recentStickers', hash: 0, stickers: await documentsOf(docIds)};
  },

  'messages.saveRecentSticker': async(params) => {
    const docId = +params?.id?.id;
    if(docId) {
      const record = await LocalDb.get<any>('meta', 'recentStickers');
      const docIds: number[] = [docId, ...((record?.docIds || []) as number[]).filter((id) => id !== docId)].slice(0, 20);
      await LocalDb.put('meta', {key: 'recentStickers', docIds});
    }
    return {_: 'boolTrue'};
  },

  // * fix11 (F): sticker suggestions by emoticon — renderMessage
  // * asks for these whenever a message carries emoji; unhandled it
  // * logged a LOCAL_MODE_NOT_IMPLEMENTED renderMessage error on
  // * every such bubble. There are no server suggestions locally.
  'messages.getStickers': async() => ({_: 'messages.stickers', hash: 0, stickers: []}),

  'messages.getFavedStickers': async() => ({_: 'messages.favedStickers', hash: 0, stickers: []}),

  'messages.getArchivedStickers': async() => ({_: 'messages.archivedStickers', count: 0, sets: []}),

  // * --- custom emoji documents (item 7): status icons, message emoji
  // * and reaction icons all resolve through here ---
  'messages.getCustomEmojiDocuments': async(params) => {
    await ensureBuiltinSets();
    const out: any[] = [];
    for(const id of params?.document_id || []) {
      // * fix11 (C3): ids are DocId strings and can exceed the safe
      // * integer range (the premium group's 5269590556232664327) —
      // * +id ROUNDS those, and appEmojiManager matches the answer
      // * by exact id string, so a rounded id resolved to undefined
      // * and the panel crashed on wrapSticker({doc: undefined}).
      // * Keep the raw string form for registry keys and the
      // * returned document's id; only the files copy below uses
      // * the numeric form, because upload.getFile looks files up
      // * with +location.id as well.
      const rawId = String(id);
      const docId: any = String(+id) === rawId ? +id : rawId;
      const reg = await getDocumentReg(rawId as any) ?? await getDocumentReg(+id);
      if(reg) {
        out.push(buildDocumentObject(docId, reg));
        continue;
      }
      // * fix11 (C3): appEmojiManager.getEmojiGroups appends its own
      // * "premium" group with a hard-coded server emoji id that can
      // * never exist locally. The emoticons dropdown renders every
      // * group's icon through wrapSticker({doc}) with NO undefined
      // * guard, so a missing document here became a TypeError
      // * pageerror on every panel open (twtest15). Answer unknown
      // * ids with the built-in star document re-keyed to the
      // * requested id, and register that alias so upload.getFile
      // * can serve its bytes too.
      const sets = await readRegistry<LocalStickerSetReg>('stickerSets');
      const starId = sets['LocalEmoji']?.docIds?.[0];
      const star = starId !== undefined ? await getDocumentReg(starId) : undefined;
      if(star) {
        await updateRegistry<LocalDocumentReg>('documents', (entries) => {
          entries[rawId] = {...star};
        });
        // * upload.getFile resolves a document location by using the
        // * document id AS the files-store key, so the alias needs
        // * the star's bytes under the requested id as well
        const starFile = await LocalDb.get<any>('files', star.fileId);
        if(starFile) {
          await LocalDb.put('files', {...starFile, id: +id});
        }
        out.push(buildDocumentObject(docId, star));
      }
    }
    return out;
  },

  // * --- wallpapers (item 6) ---
  'account.getWallPapers': async() => ({
    _: 'account.wallPapers',
    hash: 0,
    wallpapers: LOCAL_WALLPAPERS.map(buildWallPaperObject)
  }),

  'account.getWallPaper': async(params) => {
    const wallPaper = findLocalWallPaper(params?.wallpaper);
    if(!wallPaper) {
      throw badRequestError('WALLPAPER_INVALID', 'Local mode: unknown wallpaper');
    }
    // * layer 233 declares this method's result as WallPaper itself —
    // * appThemesManager.getWallPaper passes the invoke result straight
    // * to saveWallPaper. The old account.wallPaper wrapper made the
    // * manager save a wrapper object with no settings (fix4).
    return wallPaper;
  },

  'messages.setChatWallPaper': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: setChatWallPaper without a peer');
    }

    let wallPaper: any | undefined;
    if(!params?.revert) {
      wallPaper = findLocalWallPaper(params?.wallpaper);
      if(!wallPaper) {
        throw badRequestError('WALLPAPER_INVALID', 'Local mode: unknown wallpaper');
      }
    }
    await updateRegistry<any>('chatWallPapers', (entries) => {
      if(wallPaper) {
        entries[String(peerId)] = wallPaper;
      } else {
        delete entries[String(peerId)];
      }
    });

    const update: any = {_: 'updatePeerWallpaper', pFlags: {}, peer: await outputPeer(peerId)};
    if(wallPaper) {
      update.wallpaper = wallPaper;
    }
    const {users, chats} = await datasetPeers();
    return {_: 'updates', updates: [update], users, chats, date: nowDate(), seq: 0};
  }
};


function channelIdFromInput(input: any): number | undefined {
  if(!input) {
    return undefined;
  }
  if(input.channel_id !== undefined) {
    return +input.channel_id;
  }
  if(input._ === 'inputPeerChannel') {
    return +input.channel_id;
  }
  return undefined;
}

async function channelMemberIds(chatId: number): Promise<number[]> {
  const entries = await readRegistry<number[]>('channelMembers');
  return entries[String(chatId)] || [LOCAL_SELF_USER_ID];
}

/** Shared by messages.editChatPhoto / channels.editPhoto: consume the
 * uploaded photo (or an earlier local photo, or empty) and set it as the
 * chat's photo through the same setPeerPhotoFile the assistant uses, so
 * list rows, headers and profile pages all read the same record. A
 * service message announces the change, like the real client shows. */
async function applyChatPhoto(chatId: number, inputPhoto: any): Promise<any | undefined> {
  const peerId = -chatId;
  if(!inputPhoto || inputPhoto._ === 'inputChatPhotoEmpty') {
    await setPeerPhotoFile(peerId, undefined);
    return undefined;
  }

  let fileId: number | undefined;
  if(inputPhoto._ === 'inputChatUploadedPhoto') {
    const bytes = takeUploadedFile(inputPhoto.file);
    fileId = await putLocalFile(bytes, mimeFromName(inputPhoto.file?.name, 'image/jpeg'));
    const dims = imageSizeFromBytes(bytes) || {width: 800, height: 600};
    await registerPhoto(fileId, dims.width, dims.height);
  } else if(inputPhoto._ === 'inputChatPhoto') {
    fileId = +inputPhoto.id?.id;
  }
  if(fileId === undefined) {
    return undefined;
  }

  await setPeerPhotoFile(peerId, fileId);
  const photo = await buildPhotoObject(fileId);
  if(!photo) {
    return undefined;
  }
  const message: any = {
    _: 'messageService',
    pFlags: {},
    id: await nextMessageId(),
    from_id: peerUserPeer(LOCAL_SELF_USER_ID),
    peer_id: await outputPeer(peerId),
    date: nowDate(),
    action: {_: 'messageActionChatEditPhoto', photo}
  };
  await saveLocalMessage(peerId, message, {});
  return message;
}

/** fix13: retime one stored message and re-sort its peer's history
 * by time (the localMode.setMessageDate engine).
 *
 * Why not just rewrite `date` (the fix10/fix11 way)? The client
 * renders a history strictly in mid order, so a date-only rewrite
 * left the bubble sitting among today's messages wearing another
 * day's clock — on the real device that read as "nothing happened".
 * The user ruled the message must MOVE to its new moment. Mids are
 * the account-global sequence (fix3) and cannot be invented, so the
 * peer's EXISTING mid set is rotated among its records: sorted by
 * (date, old mid), the records take the peer's mids in ascending
 * order. Global uniqueness is preserved (same set), every per-peer
 * reference that names a mid is remapped in the same pass
 * (reply_to pointers, the dialog's top/read markers), and the
 * answer's updates — delete the renumbered old mids, then the new
 * messages in ascending order — move the open chat through the
 * native pipeline. An album (shared grouped_id) moves as one block
 * so its items never scatter.
 *
 * The record lookup is deliberately tolerant: the fix11 version did
 * one exact-key get and the menu swallowed the resulting throw, so
 * ANY shape drift in an old profile (a record whose `id` field is
 * missing, a key written by an older build) failed 100% silently.
 * Here the target is found by scanning the peer's records and
 * matching record.id / message.id / key, with a whole-store fallback
 * by key prefix for records the byPeer index cannot see (a missing
 * peerId field), and the write-back normalizes the record shape. */
async function retimeLocalMessage(
  peerId: number,
  messageId: number,
  date: number
): Promise<{updates: any[]} | undefined> {
  const idOf = (record: any): number => {
    const id = record?.message?.id ?? record?.id;
    if(id !== undefined) return id;
    // * last resort: the id is the key's suffix by construction
    const suffix = typeof record?.key === 'string' ?
      +record.key.slice(record.key.lastIndexOf(':') + 1) : NaN;
    return Number.isInteger(suffix) ? suffix : undefined;
  };
  const matches = (record: any): boolean =>
    record?.id === messageId ||
    record?.message?.id === messageId ||
    record?.key === LocalDb.messageKey(peerId, messageId);

  let records = await LocalDb.getMessagesByPeer(peerId);
  let target = records.find(matches);
  if(!target) {
    const prefix = `${peerId}:`;
    const all = await LocalDb.getAll<any>('messages');
    records = all.filter((record) =>
      record?.peerId === peerId ||
      (typeof record?.key === 'string' && record.key.startsWith(prefix)));
    target = records.find(matches);
  }
  if(!target?.message) {
    return undefined;
  }

  const oldIds = new Map<any, number>();
  for(const record of records) {
    oldIds.set(record, idOf(record));
  }

  // * the moving unit: the target plus its album siblings
  const groupedId = target.message.grouped_id;
  const unit = groupedId !== undefined && groupedId !== null ?
    records.filter((record) => record?.message?.grouped_id === groupedId) :
    [target];
  const oldDate = target.message.date;
  for(const record of unit) {
    record.message = {...record.message, date};
  }
  // * the bubbles' date grouping follows the calendar day: a
  // * cross-day move must re-insert the bubble even when its mid
  // * (and so its position among its neighbours) does not change —
  // * a plain edit update re-renders the bubble's clock but leaves
  // * it sitting under the OLD day's separator until a reload
  const dayOf = (ts: number) => {
    const d = new Date(ts * 1000);
    return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  };
  const dayChanged = dayOf(oldDate) !== dayOf(date);

  // * the peer's records in their new time order, and the peer's own
  // * mid set in ascending order — the rotation pairs them up
  const sorted = [...records].sort((a, b) =>
    (a.message.date - b.message.date) || ((oldIds.get(a) || 0) - (oldIds.get(b) || 0)));
  const midSet = records.map((record) => oldIds.get(record)).sort((a, b) => (a || 0) - (b || 0));
  const remap = new Map<number, number>();
  sorted.forEach((record, index) => {
    const oldId = oldIds.get(record);
    const newId = midSet[index];
    if(oldId !== undefined && newId !== undefined && newId !== oldId) {
      remap.set(oldId, newId);
    }
  });

  const isChannelPeer = peerId < 0 && (await resolveChat(-peerId))?._ === 'channel';
  const pts = await currentPts();
  const updates: any[] = [];

  if(!remap.size) {
    // * position unchanged: write the unit back under its own keys
    for(const record of unit) {
      const newKey = LocalDb.messageKey(peerId, oldIds.get(record) as number);
      if(record.key !== newKey) {
        await LocalDb.delete('messages', record.key);
      }
      record.id = oldIds.get(record);
      record.peerId = peerId;
      record.key = newKey;
      await LocalDb.put('messages', record);
    }
    const dialog = await LocalDb.get<any>('dialogs', peerId);
    if(dialog && unit.some((record) => oldIds.get(record) === dialog.topMessageId)) {
      dialog.date = date;
      await LocalDb.put('dialogs', dialog);
    }
    if(dayChanged) {
      // * same position, different day: delete + re-add under the
      // * SAME mids so the renderer re-inserts the bubble into the
      // * new day's group right away (an edit update would leave it
      // * under the old separator until the chat is reloaded)
      const unitSorted = [...unit].sort((a, b) => (oldIds.get(a) || 0) - (oldIds.get(b) || 0));
      updates.push(isChannelPeer ? {
        _: 'updateDeleteChannelMessages',
        channel_id: -peerId,
        messages: unitSorted.map((record) => oldIds.get(record)),
        pts,
        pts_count: 0
      } : {
        _: 'updateDeleteMessages',
        pFlags: {},
        messages: unitSorted.map((record) => oldIds.get(record)),
        peerId,
        pts,
        pts_count: 0
      });
      for(const record of unitSorted) {
        updates.push({
          _: 'updateNewMessage',
          message: record.message,
          pts,
          pts_count: 0
        });
      }
      return {updates};
    }
    // * a clock-only edit within the same day: the native edit path
    // * re-renders the bubble in place
    updates.push({
      _: isChannelPeer ? 'updateEditChannelMessage' : 'updateEditMessage',
      ...(isChannelPeer ? {channel_id: -peerId} : {}),
      message: target.message,
      pts,
      pts_count: 0
    });
    return {updates};
  }

  // * reply pointers inside this peer follow the rotation; the
  // * records carrying one are dirty even when their own mid stays
  const dirty = new Set<any>(unit);
  for(const record of records) {
    const replyTo = record?.message?.reply_to;
    if(replyTo?.reply_to_msg_id !== undefined && remap.has(replyTo.reply_to_msg_id)) {
      const next = {...replyTo, reply_to_msg_id: remap.get(replyTo.reply_to_msg_id)};
      if(replyTo.reply_to_top_id !== undefined && remap.has(replyTo.reply_to_top_id)) {
        next.reply_to_top_id = remap.get(replyTo.reply_to_top_id);
      }
      record.message = {...record.message, reply_to: next};
      dirty.add(record);
    }
  }

  // * the rotation is applied in two passes — delete every old key
  // * first, then write the renumbered records. Interleaving the two
  // * (delete one, write one) destroys records: the mid set is the
  // * peer's own, so a renumbered record's NEW key is still occupied
  // * by a record whose old-key delete is yet to come, and that
  // * delete then removes the record just written.
  const renumbered: any[] = [];
  for(const record of sorted) {
    const oldId = oldIds.get(record);
    const newId = remap.get(oldId as number);
    if(newId === undefined) {
      continue;
    }
    await LocalDb.delete('messages', record.key);
    record.key = LocalDb.messageKey(peerId, newId);
    record.id = newId;
    record.peerId = peerId;
    record.message = {...record.message, id: newId};
    renumbered.push(record);
  }
  for(const record of renumbered) {
    await LocalDb.put('messages', record);
    dirty.delete(record);
  }
  // * the remaining dirty records (album siblings that kept their
  // * mid, reply carriers) are written back under their own key
  for(const record of dirty) {
    const newKey = LocalDb.messageKey(peerId, oldIds.get(record) as number);
    if(record.key !== newKey) {
      await LocalDb.delete('messages', record.key);
    }
    record.id = oldIds.get(record);
    record.peerId = peerId;
    record.key = newKey;
    await LocalDb.put('messages', record);
  }

  // * the dialog follows the rotation: its top message is the one
  // * now last by time (holding the peer's largest mid), and the
  // * read markers are re-expressed in the new numbering so a read
  // * message stays read
  const dialog = await LocalDb.get<any>('dialogs', peerId);
  if(dialog) {
    const topRecord = sorted[sorted.length - 1];
    dialog.topMessageId = midSet[midSet.length - 1];
    dialog.date = topRecord?.message?.date ?? dialog.date;
    const remapMarker = (marker: number): number => {
      if(!marker) return marker;
      let best = 0;
      for(const record of records) {
        const oldId = oldIds.get(record) || 0;
        if(oldId <= marker) {
          best = Math.max(best, remap.get(oldId) ?? oldId);
        }
      }
      return best;
    };
    if(dialog.readInboxMaxId) dialog.readInboxMaxId = remapMarker(dialog.readInboxMaxId);
    if(dialog.readOutboxMaxId) dialog.readOutboxMaxId = remapMarker(dialog.readOutboxMaxId);
    await LocalDb.put('dialogs', dialog);
  }

  updates.push(isChannelPeer ? {
    _: 'updateDeleteChannelMessages',
    channel_id: -peerId,
    messages: [...remap.keys()],
    pts,
    pts_count: 0
  } : {
    _: 'updateDeleteMessages',
    pFlags: {},
    messages: [...remap.keys()],
    peerId,
    pts,
    pts_count: 0
  });
  renumbered.sort((a, b) => a.id - b.id);
  for(const record of renumbered) {
    updates.push({
      _: 'updateNewMessage',
      message: record.message,
      pts,
      pts_count: 0
    });
  }
  return {updates};
}

const phase3Handlers2: {[method: string]: LocalHandler} = {
  // * --- channels / supergroups (item 2) ---
  'channels.createChannel': async(params) => {
    await ensureSelfInDb();
    const megagroup = !!params?.megagroup;
    const channel = buildLocalChannel({
      id: await nextChatId(),
      title: params?.title || '未命名频道',
      megagroup
    });
    await LocalDb.put('chats', channel);
    if(params?.about) {
      const about = params.about;
      await updateRegistry<string>('chatAbout', (entries) => {
        entries[String(channel.id)] = about;
      });
    }
    await updateRegistry<number[]>('channelMembers', (entries) => {
      entries[String(channel.id)] = [LOCAL_SELF_USER_ID];
    });

    // * the creation service message gives the new dialog its top
    // * message, so it lists and opens like any other conversation
    const peerId = -channel.id;
    const message: any = {
      _: 'messageService',
      pFlags: {},
      id: await nextMessageId(),
      from_id: peerUserPeer(LOCAL_SELF_USER_ID),
      peer_id: {_: 'peerChannel', channel_id: channel.id},
      date: nowDate(),
      action: {_: 'messageActionChannelCreate', title: channel.title}
    };
    await saveLocalMessage(peerId, message, {});

    // * fix4: the empty updates list was why a created supergroup/channel
    // * never appeared in the open session's dialog list (it only showed
    // * after a reload, from getDialogs). appChatsManager.createChannel
    // * materializes the conversation from the result's updates via
    // * processUpdateMessage — a channel needs its creation service
    // * message delivered as updateNewChannelMessage, the same shape the
    // * real server sends (messages.createChat works without this
    // * because its invitedUsers wrapper carries an updateNewMessage).
    const fresh = await resolveChat(channel.id);
    const pts = (fresh as any)?.pts || (channel as any).pts || 1;
    const {users} = await datasetPeers();
    return {
      _: 'updates',
      updates: [{
        _: 'updateNewChannelMessage',
        message,
        pts,
        pts_count: 1
      }],
      users,
      chats: [fresh || channel],
      date: nowDate(),
      seq: 0
    };
  },

  'channels.inviteToChannel': async(params) => {
    const chatId = channelIdFromInput(params?.channel);
    const channel = chatId !== undefined ? await resolveChat(chatId) : undefined;
    if(!channel || channel._ !== 'channel') {
      throw badRequestError('CHANNEL_INVALID', 'Local mode: unknown channel');
    }
    const invited: number[] = [];
    for(const input of params?.users || []) {
      const id = inputUserToId(input);
      if(id !== undefined) {
        invited.push(id);
      }
    }
    await updateRegistry<number[]>('channelMembers', (entries) => {
      const current = entries[String(chatId)] || [LOCAL_SELF_USER_ID];
      entries[String(chatId)] = [...new Set([...current, ...invited])];
    });
    const users: any[] = [];
    for(const id of invited) {
      const user = await resolveUser(id);
      if(user) {
        users.push(user);
      }
    }
    // * appChatsManager.inviteToChannel reads messages.invitedUsers
    // * (with .missing_invitees), not a bare Updates
    return {
      _: 'messages.invitedUsers',
      updates: {_: 'updates', updates: [], users, chats: [channel], date: nowDate(), seq: 0},
      missing_invitees: []
    };
  },

  'channels.getFullChannel': async(params) => {
    const chatId = channelIdFromInput(params?.channel);
    const channel = chatId !== undefined ? await resolveChat(chatId) : undefined;
    if(!channel || channel._ !== 'channel') {
      throw badRequestError('CHANNEL_INVALID', 'Local mode: unknown channel');
    }
    const memberIds = await channelMemberIds(chatId);
    const users: any[] = [];
    for(const id of memberIds) {
      const user = await resolveUser(id);
      if(user) {
        users.push(user);
      }
    }
    const abouts = await readRegistry<string>('chatAbout');
    const fullChat: any = {
      _: 'channelFull',
      pFlags: {can_view_participants: true},
      id: chatId,
      about: abouts[String(chatId)] || '',
      participants_count: memberIds.length,
      // * fix7 (C1): see messages.getFullChat — the reaction row of
      // * the message menu stays empty without this field
      available_reactions: {_: 'chatReactionsAll', pFlags: {}},
      notify_settings: {_: 'peerNotifySettings'}
    };
    const wallPaper = await chatWallPaperFor(-chatId);
    if(wallPaper) {
      fullChat.wallpaper = wallPaper;
    }
    return {_: 'messages.chatFull', full_chat: fullChat, chats: [channel], users};
  },

  'channels.getParticipants': async(params) => {
    const chatId = channelIdFromInput(params?.channel);
    const channel = chatId !== undefined ? await resolveChat(chatId) : undefined;
    if(!channel || channel._ !== 'channel') {
      throw badRequestError('CHANNEL_INVALID', 'Local mode: unknown channel');
    }
    const memberIds = await channelMemberIds(chatId);
    const users: any[] = [];
    const participants: any[] = [];
    for(const id of memberIds) {
      const user = await resolveUser(id);
      if(user) {
        users.push(user);
      }
      participants.push(id === LOCAL_SELF_USER_ID ? {
        _: 'channelParticipantCreator',
        pFlags: {},
        user_id: id,
        admin_rights: {
          _: 'chatAdminRights',
          pFlags: {
            change_info: true,
            post_messages: true,
            edit_messages: true,
            delete_messages: true,
            invite_users: true,
            pin_messages: true
          }
        },
        rank: ''
      } : {
        _: 'channelParticipant',
        pFlags: {},
        user_id: id,
        date: channel.date
      });
    }
    return {_: 'channels.channelParticipants', count: participants.length, participants, users};
  },

  // * --- group profile editing (real-device defect 2026-12-02: created
  // * groups could not be renamed or re-avatar'd — the handlers were
  // * missing and the calls died as silent 400s) ---
  'messages.editChatTitle': async(params) => {
    const chat = await resolveChat(params?.chat_id);
    if(!chat || chat._ !== 'chat') {
      throw badRequestError('CHAT_ID_INVALID', 'Local mode: unknown chat');
    }
    chat.title = params?.title || chat.title;
    (chat as any).version = ((chat as any).version || 0) + 1;
    await LocalDb.put('chats', chat);

    const peerId = -chat.id;
    const message: any = {
      _: 'messageService',
      pFlags: {},
      id: await nextMessageId(),
      from_id: peerUserPeer(LOCAL_SELF_USER_ID),
      peer_id: await outputPeer(peerId),
      date: nowDate(),
      action: {_: 'messageActionChatEditTitle', title: chat.title}
    };
    await saveLocalMessage(peerId, message, {});
    const {users} = await datasetPeers();
    return {
      _: 'updates',
      updates: [{_: 'updateNewMessage', message, pts: await nextPts(), pts_count: 1}],
      users,
      chats: [chat],
      date: nowDate(),
      seq: 0
    };
  },

  'channels.editTitle': async(params) => {
    const chatId = channelIdFromInput(params?.channel);
    const channel = chatId !== undefined ? await resolveChat(chatId) : undefined;
    if(!channel || channel._ !== 'channel') {
      throw badRequestError('CHANNEL_INVALID', 'Local mode: unknown channel');
    }
    channel.title = params?.title || channel.title;
    await LocalDb.put('chats', channel);
    const {users} = await datasetPeers();
    return {_: 'updates', updates: [], users, chats: [channel], date: nowDate(), seq: 0};
  },

  'messages.editChatPhoto': async(params) => {
    const chat = await resolveChat(params?.chat_id);
    if(!chat || chat._ !== 'chat') {
      throw badRequestError('CHAT_ID_INVALID', 'Local mode: unknown chat');
    }
    const serviceMessage = await applyChatPhoto(chat.id, params?.photo);
    const updated = await resolveChat(chat.id);
    const {users} = await datasetPeers();
    const updates: any[] = [];
    if(serviceMessage) {
      updates.push({_: 'updateNewMessage', message: serviceMessage, pts: await nextPts(), pts_count: 1});
    }
    return {_: 'updates', updates, users, chats: updated ? [updated] : [], date: nowDate(), seq: 0};
  },

  'channels.editPhoto': async(params) => {
    const chatId = channelIdFromInput(params?.channel);
    const channel = chatId !== undefined ? await resolveChat(chatId) : undefined;
    if(!channel || channel._ !== 'channel') {
      throw badRequestError('CHANNEL_INVALID', 'Local mode: unknown channel');
    }
    const serviceMessage = await applyChatPhoto(chatId, params?.photo);
    const updated = await resolveChat(chatId);
    const {users} = await datasetPeers();
    const updates: any[] = [];
    if(serviceMessage) {
      // * fix5: the channel's own pts (applyChatPhoto's saveLocalMessage
      // * already bumped it), not the shared counter — see
      // * buildUpdatesForSent for why the two must not be mixed
      updates.push({_: 'updateNewChannelMessage', message: serviceMessage, pts: (updated as any)?.pts || 1, pts_count: 1});
    }
    return {_: 'updates', updates, users, chats: updated ? [updated] : [], date: nowDate(), seq: 0};
  },

  'messages.editChatAbout': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId === undefined || peerId >= 0) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: editChatAbout without a group peer');
    }
    const about = params?.about || '';
    await updateRegistry<string>('chatAbout', (entries) => {
      entries[String(-peerId)] = about;
    });
    return {_: 'boolTrue'};
  },

  // * --- own profile photo through the native settings page (same
  // * defect class as the group photo: it used to die as a silent 400) ---
  'photos.uploadProfilePhoto': async(params) => {
    await ensureSelfInDb();
    const bytes = takeUploadedFile(params?.file);
    const fileId = await putLocalFile(bytes, mimeFromName(params?.file?.name, 'image/jpeg'));
    const dims = imageSizeFromBytes(bytes) || {width: 800, height: 600};
    await registerPhoto(fileId, dims.width, dims.height);
    await setPeerPhotoFile(LOCAL_SELF_USER_ID, fileId);
    const photo = await buildPhotoObject(fileId);
    const user = await resolveUser(LOCAL_SELF_USER_ID);
    return {_: 'photos.photo', photo, users: user ? [user] : []};
  },

  // * --- stories (item 6, minimal scope: post from the assistant,
  // * viewable on profiles; no story editor / viewer chrome) ---
  'stories.getPeerStories': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: getPeerStories without a peer');
    }
    const records = await LocalDb.getStoriesByPeer(peerId);
    const stories = records.map((record) => record.item).sort((a, b) => a.id - b.id);
    const peerStories: any = {
      _: 'peerStories',
      pFlags: {},
      peer: await outputPeer(peerId),
      stories
    };
    if(stories.length) {
      peerStories.max_read_id = stories[stories.length - 1].id;
    }
    const user = peerId > 0 ? await resolveUser(peerId) : undefined;
    const chat = peerId < 0 ? await resolveChat(-peerId) : undefined;
    return {
      _: 'stories.peerStories',
      stories: peerStories,
      users: user ? [user] : [],
      chats: chat ? [chat] : []
    };
  },

  'stories.getStoriesByID': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    const records = peerId !== undefined ? await LocalDb.getStoriesByPeer(peerId) : [];
    const ids = (params?.id || []).map(Number);
    const stories = records.map((record) => record.item).filter((item) => ids.includes(item.id));
    const user = peerId !== undefined && peerId > 0 ? await resolveUser(peerId) : undefined;
    return {_: 'stories.stories', count: stories.length, stories, users: user ? [user] : [], chats: []};
  },

  'stories.getAllStories': async(params) => {
    const dialogs = await LocalDb.getAll<LocalDialogRecord>('dialogs');
    const peerIds = new Set<number>([LOCAL_SELF_USER_ID, ...dialogs.map((dialog) => dialog.peerId)]);
    const peerStories: any[] = [];
    for(const peerId of peerIds) {
      const records = await LocalDb.getStoriesByPeer(peerId);
      if(records.length) {
        peerStories.push({
          _: 'peerStories',
          pFlags: {},
          peer: await outputPeer(peerId),
          stories: records.map((record) => record.item).sort((a, b) => a.id - b.id)
        });
      }
    }
    const {users, chats} = await datasetPeers();
    return {_: 'stories.allStories', pFlags: {}, state: '', peer_stories: peerStories, users, chats};
  },

  'stories.getPeerMaxIDs': async(params) => {
    const out: any[] = [];
    for(const input of params?.peer || []) {
      const peerId = inputPeerToPeerId(input);
      if(peerId === undefined) {
        continue;
      }
      const records = await LocalDb.getStoriesByPeer(peerId);
      out.push({
        _: 'peerStoriesMaxID',
        peer: await outputPeer(peerId),
        max_id: records.length ? Math.max(...records.map((record) => record.id)) : 0
      });
    }
    return out;
  },

  'stories.readStories': async() => ({
    _: 'updates', updates: [], users: [], chats: [], date: nowDate(), seq: 0
  }),

  'stories.deleteStories': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    const deleted: number[] = [];
    if(peerId !== undefined) {
      for(const id of params?.id || []) {
        await LocalDb.delete('stories', LocalDb.storyKey(peerId, +id));
        deleted.push(+id);
      }
    }
    return deleted;
  },

  // * --- phase 3 pseudo-methods (assistant + sender switch + calls) ---
  'localMode.setUserStatus': async(params) => {
    const userId = params?.user_id !== undefined ? +params.user_id : LOCAL_SELF_USER_ID;
    const user = await resolveUser(userId);
    if(!user) {
      throw badRequestError('USER_ID_INVALID', 'Local mode: setUserStatus for an unknown user');
    }
    // * fix7 (D3): amount carries the N for the minutesAgo/hoursAgo
    // * tiers; the older three kinds ignore it
    user.status = buildUserStatus(
      (params?.status_kind || 'online') as LocalUserStatusKind,
      params?.amount !== undefined ? +params.amount : undefined
    );
    await LocalDb.put('users', user);
    return user;
  },

  'localMode.setEmojiStatus': async(params) => {
    const userId = params?.user_id !== undefined ? +params.user_id : LOCAL_SELF_USER_ID;
    const user = await resolveUser(userId);
    if(!user) {
      throw badRequestError('USER_ID_INVALID', 'Local mode: setEmojiStatus for an unknown user');
    }
    if(params?.document_id) {
      (user as any).emoji_status = {_: 'emojiStatus', document_id: +params.document_id};
    } else {
      delete (user as any).emoji_status;
    }
    await LocalDb.put('users', user);
    return user;
  },

  'localMode.setBotToken': async(params) => {
    await LocalDb.put('meta', {key: 'assistantSettings', botToken: params?.token || ''});
    return true;
  },

  'localMode.getBotToken': async() => {
    const record = await LocalDb.get<any>('meta', 'assistantSettings');
    return {token: record?.botToken || ''};
  },

  /** One import channel for both pack kinds (assistant import
   * entries): addstickers -> kind 'stickers' (panel), addemoji ->
   * kind 'emoji' (status icons + custom emoji). Files land in the
   * local file store, so imported packs persist across restarts like
   * the built-ins.
   * fix10 (A5): MERGE semantics — re-importing a set that already
   * exists only adds the icons the set does not have yet (content
   * hash compared against the set's stored files), never duplicates
   * a menu or an icon; the returned count is the merged total. */
  'localMode.importPack': async(params) => {
    const kind = params?.kind === 'emoji' ? 'emoji' : 'stickers';
    let name = String(params?.name || '');
    const sets = await readRegistry<LocalStickerSetReg>('stickerSets');
    // * fix11 (E): a pack whose name collides with a built-in
    // * OFFICIAL set (AnimatedEmoji, HotCherry, ...) used to merge
    // * INTO that set — the official entry kept its title and its
    // * official flag, so the assistant's icon section showed only
    // * the one 「官方图标」 menu with a bigger count and the imported
    // * pack never got a menu of its own (the panel still showed the
    // * merged set, so the icons "worked" there). Imported packs now
    // * always land in their own non-official entry: on a collision
    // * the pack registers under a suffixed key (its documents keep
    // * that setName too), and repeat imports of the same pack find
    // * the suffixed entry and merge there as before.
    if(sets[name]?.official) {
      name = name + '_imported';
    }
    const existing = sets[name];
    const docIds: number[] = existing ? [...existing.docIds] : [];

    // * the dedupe set is a PRE-IMPORT snapshot of the set's stored
    // * hashes: a re-import skips what is already there, while two
    // * items inside one fresh pack may legitimately share bytes
    // * (the same image under two emoji) and both land
    const seen = new Set<string>();
    for(const docId of docIds) {
      const hash = await hashLocalFileHex(docId);
      if(hash) {
        seen.add(hash);
      }
    }

    for(const item of params?.items || []) {
      const bytes: Uint8Array = item.bytes instanceof Uint8Array ? item.bytes : new Uint8Array(item.bytes || []);
      const hash = await hashBytesHex(bytes);
      if(seen.has(hash)) {
        continue;
      }
      const mime = item.mime || 'image/webp';
      const fileId = await putLocalFile(bytes, mime);
      await registerDocument({
        fileId,
        mime,
        size: bytes.length,
        width: item.width,
        height: item.height,
        alt: item.alt,
        kind,
        animated: mime === 'application/x-tgsticker',
        setName: name
      });
      docIds.push(fileId);
    }

    const title = existing?.title || params?.title || name;
    await updateRegistry<LocalStickerSetReg>('stickerSets', (entries) => {
      entries[name] = {
        title,
        kind: existing?.kind || kind,
        docIds,
        ...(existing?.official ? {official: true} : {})
      };
        });
        return {count: docIds.length, title};
  },

  'localMode.listEmojiIcons': async() => {
    await ensureBuiltinSets();
    const documents = await readRegistry<LocalDocumentReg>('documents');
    return Object.entries(documents)
      .filter(([, reg]) => reg.kind === 'emoji')
      .map(([id, reg]) => ({document_id: +id, alt: reg.alt || ''}));
  },

  /** fix10 (A5): the assistant's icon section is grouped by set —
   * one group for every official built-in set together (the menu the
   * UI labels 「官方图标」), then one group per imported pack (menu
   * name = the pack's title), with the single-file set among them.
   * kind 'stickers' groups are listed too: their icons can be set as
   * status icons exactly like emoji ones (the renderer draws them
   * through the same document pipeline). */
  'localMode.listEmojiIconSets': async() => {
    await ensureBuiltinSets();
    const sets = await readRegistry<LocalStickerSetReg>('stickerSets');
    const documents = await readRegistry<LocalDocumentReg>('documents');
    const iconOf = (docId: number) => {
      const reg = documents[String(docId)];
      return reg ? {document_id: docId, alt: reg.alt || '', file_name: reg.fileName} : undefined;
    };

    const officialIcons: any[] = [];
    const groups: any[] = [];
    for(const [name, reg] of Object.entries(sets)) {
      const icons = reg.docIds.map(iconOf).filter(Boolean);
      if(reg.official) {
        officialIcons.push(...icons);
      } else {
        groups.push({name, title: reg.title || name, kind: reg.kind, builtin: false, icons});
      }
    }
    if(officialIcons.length) {
      groups.unshift({name: 'official', title: '官方图标', kind: 'emoji', builtin: true, icons: officialIcons});
    }
    return groups;
  },

  /** fix10 (A5): import ONE file (.tgs/.webp/.png/.mp4) as a
   * status icon with no pack around it. It joins the 「单个文件」 set;
   * importing the same bytes again is a no-op (content-hash dedupe
   * inside the set), exactly like a pack re-import. */
  'localMode.importSingleIcon': async(params) => {
    const bytes: Uint8Array = params.bytes instanceof Uint8Array ? params.bytes : new Uint8Array(params?.bytes || []);
    const mime = params?.mime || 'image/webp';
    const sets = await readRegistry<LocalStickerSetReg>('stickerSets');
    const existing = sets[LOCAL_SINGLE_FILES_SET];
    const docIds: number[] = existing ? [...existing.docIds] : [];

    const hash = await hashBytesHex(bytes);
    for(const docId of docIds) {
      if(await hashLocalFileHex(docId) === hash) {
        return {document_id: docId, count: docIds.length, added: false};
      }
    }

    const fileId = await putLocalFile(bytes, mime);
    await registerDocument({
      fileId,
      mime,
      size: bytes.length,
      width: params?.width,
      height: params?.height,
      alt: params?.alt,
      kind: 'emoji',
      fileName: params?.file_name,
      animated: mime === 'application/x-tgsticker',
      setName: LOCAL_SINGLE_FILES_SET
    });
    docIds.push(fileId);
    await updateRegistry<LocalStickerSetReg>('stickerSets', (entries) => {
      entries[LOCAL_SINGLE_FILES_SET] = {title: '单个文件', kind: 'emoji', docIds};
    });
    return {document_id: fileId, count: docIds.length, added: true};
  },

  /** fix10 (A5): delete one imported set (right-click on its menu in
   * the assistant): the set entry, its document registrations and
   * the stored file bodies all go, and any user whose status icon
   * pointed at a removed document loses the emoji_status with it.
   * Official sets are refused here — the UI hides the entry for
   * them, and this guard is the backstop. Returns the users whose
   * emoji_status was cleared, for the caller's render refresh. */
  'localMode.deleteEmojiIconSet': async(params) => {
    const name = String(params?.name || '');
    const sets = await readRegistry<LocalStickerSetReg>('stickerSets');
    const reg = sets[name];
    if(!reg) {
      throw badRequestError('STICKERSET_INVALID', 'Local mode: deleteEmojiIconSet for an unknown set');
    }
    if(reg.official) {
      throw badRequestError('LOCAL_MODE_OFFICIAL_SET', 'Local mode: the official sets cannot be deleted');
    }

    const removed = new Set(reg.docIds);
    for(const docId of reg.docIds) {
      await LocalDb.delete('files', docId);
    }
    await updateRegistry<LocalDocumentReg>('documents', (entries) => {
      for(const docId of reg.docIds) {
        delete entries[String(docId)];
      }
    });
    await updateRegistry<LocalStickerSetReg>('stickerSets', (entries) => {
      delete entries[name];
    });

    const updatedUsers: User.user[] = [];
    for(const user of await LocalDb.getAll<User.user>('users')) {
      if((user as any).emoji_status && removed.has(+(user as any).emoji_status.document_id)) {
        delete (user as any).emoji_status;
        await LocalDb.put('users', user);
        updatedUsers.push(user);
      }
    }
    return {users: updatedUsers};
  },

  /** fix13: rewrite one stored message's date (the bubble menu's
   * 「更改时间」) AND re-sort the peer's history by time — the user
   * ruled that a retimed message moves to its new moment (under that
   * day's grey separator), it does not stay in place with a different
   * clock. All the work lives in retimeLocalMessage; the answer
   * carries the delete+new updates that move the open chat's bubbles
   * (also for a cross-day move whose position does not change — an
   * edit update would leave the bubble under the old day's
   * separator), or a plain updateEditMessage for a same-day
   * clock-only edit. */
  'localMode.setMessageDate': async(params) => {
    const peerId = params?.peer_id !== undefined ? +params.peer_id : undefined;
    const messageId = params?.message_id !== undefined ? +params.message_id : undefined;
    const date = params?.date !== undefined ? +params.date : undefined;
    if(peerId === undefined || messageId === undefined || date === undefined) {
      throw badRequestError('LOCAL_MODE_BAD_PARAMS', 'Local mode: setMessageDate needs peer_id, message_id and date');
    }

    const retimed = await retimeLocalMessage(peerId, messageId, date);
    if(!retimed) {
      throw badRequestError('MESSAGE_ID_INVALID', 'Local mode: setMessageDate for an unknown message');
    }

    return {
      _: 'updates',
      updates: retimed.updates,
      users: [],
      chats: [],
      date: nowDate(),
      seq: 0
    };
  },

  /** fix11 (G): factory reset. Every store of the local fact source
   * is cleared in place (the database itself stays — the worker
   * holds the connection open, so a deleteDatabase from the page
   * would block forever), the in-memory caches that would resurrect
   * state (id counters, seed single-flights, pending upload parts)
   * are dropped, and the seed is rebuilt immediately: the self user
   * and the built-in official icon sets. The page half of the reset
   * (account cache db + localStorage + reload) lives in the
   * assistant's danger zone. */
  'localMode.resetAll': async() => {
    for(const store of ['users', 'chats', 'dialogs', 'messages', 'meta', 'files', 'stories'] as const) {
      await LocalDb.clear(store);
    }
    countersCache = undefined;
    selfSeededPromise = undefined;
    builtinSetsPromise = undefined;
    uploadParts.clear();
    await ensureSelfInDb();
    await ensureBuiltinSets();
    return {_: 'boolTrue'};
  },

  'localMode.getSenderSwitch': async(params) => {
    const peerId = params?.peer_id !== undefined ? +params.peer_id : undefined;
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: getSenderSwitch without a peer');
    }
    const switched = await getSenderSwitch(peerId);
    return {from_id: switched ? switched.fromId : 0};
  },

  'localMode.setSenderSwitch': async(params) => {
    const peerId = params?.peer_id !== undefined ? +params.peer_id : undefined;
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: setSenderSwitch without a peer');
    }
    await setSenderSwitch(peerId, params?.from_id !== undefined ? +params.from_id : 0);
    return true;
  },

  // * fix13: localMode.get/setMessageTimeOverride are gone with the
  // * send-time override itself — an old client calling them lands on
  // * the loud 400 fallback, like any other unhandled method.

  // * fix7 (D4): the group online-count override — read by the
  // * profile manager's getOnlines (via the apiManager bridge, chat
  // * ids are positive there) and written by the group profile
  // * editor / the topbar menu popup
  'localMode.getChatOnlineOverride': async(params) => {
    const chatId = params?.chat_id !== undefined ? Math.abs(+params.chat_id) : undefined;
    if(chatId === undefined) {
      throw badRequestError('CHAT_ID_INVALID', 'Local mode: getChatOnlineOverride without a chat');
    }
    return {count: (await getChatOnlineOverride(chatId)) || 0};
  },

  'localMode.setChatOnlineOverride': async(params) => {
    const chatId = params?.chat_id !== undefined ? Math.abs(+params.chat_id) : undefined;
    if(chatId === undefined) {
      throw badRequestError('CHAT_ID_INVALID', 'Local mode: setChatOnlineOverride without a chat');
    }
    await setChatOnlineOverride(chatId, params?.count !== undefined ? +params.count : 0);
    return true;
  },

  'localMode.getGroupMembers': async(params) => {
    const peerId = params?.peer_id !== undefined ? +params.peer_id : undefined;
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: getGroupMembers without a peer');
    }
    let memberIds: number[] = [LOCAL_SELF_USER_ID];
    if(peerId < 0) {
      const chat = await resolveChat(-peerId);
      if(chat?._ === 'channel') {
        memberIds = await channelMemberIds(-peerId);
      } else {
        const records = await LocalDb.getMessagesByPeer(peerId);
        const create = records.map((record) => record.message)
          .find((message: any) => message?._ === 'messageService' && message?.action?._ === 'messageActionChatCreate');
        for(const id of (create as any)?.action?.users || []) {
          if(!memberIds.includes(id)) {
            memberIds.push(id);
          }
        }
      }
    } else if(peerId > 0) {
      memberIds = [LOCAL_SELF_USER_ID, peerId];
    }
    const users: any[] = [];
    for(const id of memberIds) {
      const user = await resolveUser(id);
      if(user) {
        users.push(user);
      }
    }
    return users;
  },

  /** Simulated call (item 5): the call popup lives in the UI layer;
   * when it ends it drops this service message into the chat, which is
   * also what the phone-calls search filter matches on. */
  'localMode.addCallRecord': async(params) => {
    const peerId = params?.peer_id !== undefined ? +params.peer_id : undefined;
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: addCallRecord without a peer');
    }
    // * fix12: in a group, a call placed while the sender switch is
    // * active is authored by the selected member, exactly like a
    // * text or media send (the group topbar call button is new; the
    // * private-chat path keeps the fix4 semantics below untouched)
    const switched = peerId < 0 ? await getSenderSwitch(peerId) : undefined;
    const id = await nextMessageId();
    const message: any = {
      _: 'messageService',
      // * out: the local user placed the call (the popup only ever dials
      // * out). Without it the bubble rendered as outgoing (it derives
      // * direction from from_id) while the call log and the history
      // * list read pFlags.out and showed an incoming call (fix4)
      pFlags: switched ? {} : {out: true},
      id,
      from_id: peerUserPeer(switched ? switched.fromId : LOCAL_SELF_USER_ID),
      peer_id: await outputPeer(peerId),
      date: nowDate(),
      action: {
        _: 'messageActionPhoneCall',
        pFlags: params?.video ? {video: true} : {},
        call_id: nowDate() * 1000 + (id % 1000),
        duration: params?.duration || 0,
        reason: {_: 'phoneCallDiscardReasonHangup'}
      }
    };
    return dispatchInjectedMessage(peerId, message, false);
  },

  'localMode.postStory': async(params) => {
    await ensureSelfInDb();
    const bytes: Uint8Array = params?.photo?.bytes instanceof Uint8Array ?
      params.photo.bytes : new Uint8Array(params?.photo?.bytes || []);
    const fileId = await putLocalFile(bytes, params?.photo?.mime || 'image/jpeg');
    const dims = imageSizeFromBytes(bytes) || {width: 800, height: 600};
    await registerPhoto(fileId, dims.width, dims.height);
    const photo = await buildPhotoObject(fileId);

    const existing = await LocalDb.getStoriesByPeer(LOCAL_SELF_USER_ID);
    const id = existing.length ? Math.max(...existing.map((record) => record.id)) + 1 : 1;
    const item: any = {
      _: 'storyItem',
      pFlags: {},
      id,
      date: nowDate(),
      expire_date: nowDate() + 86400,
      media: {_: 'messageMediaPhoto', pFlags: {}, photo}
    };
    await LocalDb.put('stories', {
      key: LocalDb.storyKey(LOCAL_SELF_USER_ID, id),
      peerId: LOCAL_SELF_USER_ID,
      id,
      item
    });
    return item;
  }
};

Object.assign(handlers, phase3Handlers, phase3Handlers2);


// * --- deletion (real-device defect 2026-12-02: "Delete this chat"
// * closed its confirmation popup and changed nothing — every method
// * below was unhandled and died as a silent 400) ---
// * The local dataset is the only copy there is, so the confirmation's
// * "also delete for the other side" (revoke) is accepted and simply
// * deletes the one local copy, exactly as the user confirmed.
async function deletePeerMessages(
  peerId: number,
  options?: {maxId?: number, minDate?: number, maxDate?: number}
): Promise<number> {
  const records = await LocalDb.getMessagesByPeer(peerId);
  let count = 0;
  for(const record of records) {
    const message = record.message;
    if(options?.maxId && message.id > options.maxId) continue;
    if(options?.minDate && message.date < options.minDate) continue;
    if(options?.maxDate && message.date > options.maxDate) continue;
    await LocalDb.delete('messages', record.key);
    count++;
  }
  return count;
}

async function deletePeerDialogAndStories(peerId: number): Promise<void> {
  await LocalDb.delete('dialogs', peerId);
  const stories = await LocalDb.getStoriesByPeer(peerId);
  for(const record of stories) {
    await LocalDb.delete('stories', record.key);
  }
}

/** After a partial or full clear, point the dialog at its newest
 * surviving message (or reset it to the fresh-contact shape). */
async function retopPeerDialog(peerId: number): Promise<void> {
  const record = await LocalDb.get<LocalDialogRecord>('dialogs', peerId);
  if(!record) {
    return;
  }
  const remaining = await LocalDb.getMessagesByPeer(peerId);
  if(remaining.length) {
    const top = remaining.map((entry) => entry.message).sort((a, b) => b.id - a.id)[0];
    record.topMessageId = top.id;
    record.date = top.date;
  } else {
    record.topMessageId = 0;
  }
  record.unreadCount = 0;
  await LocalDb.put('dialogs', record);
}

/** Delete individual messages of one peer by id (single-message
 * delete, as opposed to deletePeerMessages' range wipe). The chat /
 * channel creation service message is never removed: basic-group
 * membership is derived from it (messages.getFullChat) and a channel
 * keeps it through a full clear (channels.deleteHistory), so losing
 * it to a single delete would corrupt the peer. When the dialog's
 * top message is among the deleted, the dialog falls back to the
 * newest survivor via retopPeerDialog — the same fallback
 * deleteHistory uses. */
async function deleteSingleMessages(peerId: number, ids: Set<number>): Promise<number> {
  const records = await LocalDb.getMessagesByPeer(peerId);
  const dialog = await LocalDb.get<LocalDialogRecord>('dialogs', peerId);
  let count = 0;
  let topDeleted = false;
  for(const record of records) {
    if(!ids.has(record.message.id)) continue;
    const action = record.message?.action?._;
    if(action === 'messageActionChatCreate' || action === 'messageActionChannelCreate') continue;
    if(dialog && dialog.topMessageId === record.message.id) {
      topDeleted = true;
    }
    await LocalDb.delete('messages', record.key);
    count++;
  }
  if(count && topDeleted) {
    await retopPeerDialog(peerId);
  }
  return count;
}

const phase3Handlers3: {[method: string]: LocalHandler} = {
  // * private + basic-group delete / clear (the recorded flow):
  // * showDeleteDialogPopup -> flushHistory -> doFlushHistory lands
  // * here for every non-channel peer, with just_clear distinguishing
  // * "clear history" (dialog stays) from "delete chat" (dialog goes)
  'messages.deleteHistory': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: deleteHistory without a peer');
    }

    const partly = !!(params?.min_date || params?.max_date);
    const count = await deletePeerMessages(peerId, {
      maxId: params?.max_id || undefined,
      minDate: params?.min_date || undefined,
      maxDate: params?.max_date || undefined
    });

    if(params?.just_clear || partly) {
      await retopPeerDialog(peerId);
    } else {
      await deletePeerDialogAndStories(peerId);
      forgetDeletedPeer(peerId);
    }

    // * offset 0 ends doFlushHistory's recursion; pts_count 0 keeps the
    // * pts machine untouched (processResult only echoes the pts)
    return {
      _: 'messages.affectedHistory',
      pts: await currentPts(),
      pts_count: 0,
      count,
      offset: 0
    };
  },

  // * single-message delete, private chats + basic groups (sibling of
  // * the deleteHistory defect, caught on the real device 2026-12-02:
  // * the "Delete message" confirmation closed and nothing happened —
  // * this method was unhandled and died as a silent 400). The
  // * manager's contract (appMessagesManager.deleteMessagesInner):
  // * the bubbles' mids are converted with getServerMessageId and
  // * messages.deleteMessages is called with {revoke, id} — NO peer.
  // * Local ids ARE the server ids (fix3's account-global sequence;
  // * for non-channel peers mid === id), so the records are located
  // * by id across all peers. The manager removes the bubbles itself
  // * from the answer (processLocalDeleteMessages), which only
  // * forwards pts/pts_count — so the answer is the readHistory-shaped
  // * affectedMessages echo (current pts, pts_count 0), a no-op for
  // * the pts machine. revoke is accepted; there is only the one
  // * local copy to delete.
  'messages.deleteMessages': async(params) => {
    const ids = new Set<number>((params?.id || []).filter((id: any) => Number.isInteger(id) && id > 0));
    if(ids.size) {
      const records = await LocalDb.getAll<LocalMessageRecord>('messages');
      const byPeer = new Map<number, Set<number>>();
      for(const record of records) {
        if(!ids.has(record.message.id)) continue;
        let peerIds = byPeer.get(record.peerId);
        if(!peerIds) {
          byPeer.set(record.peerId, peerIds = new Set<number>());
        }
        peerIds.add(record.message.id);
      }
      for(const [peerId, peerIds] of byPeer) {
        await deleteSingleMessages(peerId, peerIds);
      }
    }

    return {
      _: 'messages.affectedMessages',
      pts: await currentPts(),
      pts_count: 0
    };
  },

  // * single-message delete in channels / supergroups: the manager
  // * routes channel peers to channels.deleteMessages with
  // * {channel, id} (no revoke). The ids are the channel's server
  // * ids, which locally are the same global sequence (the manager's
  // * mid for a channel message is MESSAGE_ID_OFFSET + id and
  // * getServerMessageId strips the offset back off). Same
  // * affectedMessages answer as the private path.
  'channels.deleteMessages': async(params) => {
    const chatId = channelIdFromInput(params?.channel);
    if(chatId === undefined) {
      throw badRequestError('CHANNEL_INVALID', 'Local mode: channels.deleteMessages without a channel');
    }
    const ids = new Set<number>((params?.id || []).filter((id: any) => Number.isInteger(id) && id > 0));
    if(ids.size) {
      await deleteSingleMessages(-chatId, ids);
    }

    return {
      _: 'messages.affectedMessages',
      pts: await currentPts(),
      pts_count: 0
    };
  },

  // * --- pinning (fix7, D5) ---
  // * The message context menu has offered 置顶 since the native UI
  // * existed, but no local handler ever answered
  // * messages.updatePinnedMessage — the click died as a silent 400
  // * and no pin ever landed. The read side was already in place:
  // * getHistory's inputMessagesFilterPinned matches on
  // * message.pFlags.pinned, which is what the pinned bar reads
  // * (appMessagesManager.getPinnedMessage) and what its click-jump
  // * navigates to. So the whole feature is: persist the flag here
  // * and answer with the update the manager's onUpdatePinnedMessages
  // * consumes (it flips the flag on the rendered bubble and resets
  // * the pinned-bar cache).
  'messages.updatePinnedMessage': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    const id = params?.id !== undefined ? +params.id : undefined;
    if(peerId === undefined || id === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: updatePinnedMessage without a peer or id');
    }
    const records = await LocalDb.getMessagesByPeer(peerId);
    const record = records.find((candidate) => candidate.message.id === id);
    if(!record) {
      throw badRequestError('MESSAGE_ID_INVALID', 'Local mode: updatePinnedMessage for an unknown message');
    }

    const pinned = !params?.unpin;
    record.message.pFlags = record.message.pFlags || {};
    if(pinned) {
      record.message.pFlags.pinned = true;
    } else {
      delete record.message.pFlags.pinned;
    }
    await LocalDb.put('messages', record);

    const chat = peerId < 0 ? await resolveChat(-peerId) : undefined;
    let update: any;
    if(chat?._ === 'channel') {
      // * a pin event advances the channel sequence like any other
      // * channel event (an update at the already-known pts would be
      // * dropped as a duplicate before the flag ever flipped)
      (chat as any).pts = ((chat as any).pts || 1) + 1;
      await LocalDb.put('chats', chat);
      update = {
        _: 'updatePinnedChannelMessages',
        pFlags: pinned ? {pinned: true} : {},
        channel_id: -peerId,
        messages: [id],
        pts: (chat as any).pts,
        pts_count: 1
      };
    } else {
      update = {
        _: 'updatePinnedMessages',
        pFlags: pinned ? {pinned: true} : {},
        peer: await outputPeer(peerId),
        messages: [id],
        pts: await nextPts(),
        pts_count: 1
      };
    }
    const {users, chats} = await datasetPeers();
    return {_: 'updates', updates: [update], users, chats, date: nowDate(), seq: 0};
  },

  // * unpin everything in a peer (the pinned bar's own menu entry).
  // * The manager clears the rendered flags itself from the
  // * affectedHistory answer; the stored flags are cleared here so a
  // * reload agrees. pts_count 0 keeps the pts machine untouched,
  // * the same echo the delete handlers use.
  'messages.unpinAllMessages': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    if(peerId === undefined) {
      throw badRequestError('PEER_ID_INVALID', 'Local mode: unpinAllMessages without a peer');
    }
    const records = await LocalDb.getMessagesByPeer(peerId);
    let count = 0;
    for(const record of records) {
      if(record.message?.pFlags?.pinned) {
        delete record.message.pFlags.pinned;
        await LocalDb.put('messages', record);
        count++;
      }
    }
    return {
      _: 'messages.affectedHistory',
      pts: await currentPts(),
      pts_count: 0,
      count,
      offset: 0
    };
  },

  // * channel clear (flushHistory's channel shortcut) — also the flush
  // * step after leaving a channel; a channel keeps its creation
  // * service message through a clear, like the real server
  'channels.deleteHistory': async(params) => {
    const chatId = channelIdFromInput(params?.channel);
    if(chatId === undefined) {
      throw badRequestError('CHANNEL_INVALID', 'Local mode: channels.deleteHistory without a channel');
    }
    const peerId = -chatId;
    const maxId = params?.max_id || 0;
    const records = await LocalDb.getMessagesByPeer(peerId);
    const deletedIds: number[] = [];
    for(const record of records) {
      if(maxId && record.message.id > maxId) continue;
      if(record.message?._ === 'messageService' && record.message?.action?._ === 'messageActionChannelCreate') continue;
      await LocalDb.delete('messages', record.key);
      deletedIds.push(record.message.id);
    }
    await retopPeerDialog(peerId);

    const {users, chats} = await datasetPeers();
    // * fix5: deletions do not advance the channel's pts — the update
    // * re-anchors the channel state at its current value (pts_count 0)
    // * instead of stamping the shared counter on it, which processUpdate
    // * read as a pts hole (see buildUpdatesForSent)
    const channel = await resolveChat(chatId);
    return {
      _: 'updates',
      updates: deletedIds.length ? [{
        _: 'updateDeleteChannelMessages',
        channel_id: chatId,
        messages: deletedIds,
        pts: (channel as any)?.pts || 1,
        pts_count: 0
      }] : [],
      users,
      chats,
      date: nowDate(),
      seq: 0
    };
  },

  // * leaving a channel/supergroup: out of the member list and out of
  // * the dialog list; the messages go with the flush step that the
  // * delete popup runs right after (channels.deleteHistory above)
  'channels.leaveChannel': async(params) => {
    const chatId = channelIdFromInput(params?.channel);
    const channel = chatId !== undefined ? await resolveChat(chatId) : undefined;
    if(!channel || channel._ !== 'channel') {
      throw badRequestError('CHANNEL_INVALID', 'Local mode: unknown channel');
    }
    await updateRegistry<number[]>('channelMembers', (entries) => {
      const current = entries[String(chatId)] || [LOCAL_SELF_USER_ID];
      entries[String(chatId)] = current.filter((id) => id !== LOCAL_SELF_USER_ID);
    });
    await LocalDb.delete('dialogs', -chatId);
    forgetDeletedPeer(-chatId);

    // * fix5: the answer must move the FRONTEND dialog too, not just
    // * the backend stores (twtest10 items 7/8: the row survived in
    // * the list and after reload). The dialog drop on the frontend
    // * runs off the saved chat object: appMessagesManager's
    // * onUpdateChannel drops the dialog when the channel is no longer
    // * "in chat", and dialogsStorage drops it on 'chat_update' when
    // * canSaveDialog sees pFlags.left. So the answer carries an
    // * updateChannel plus the channel itself flagged left — the
    // * shape a real leave returns. The old updateChannelParticipant
    // * + unchanged chat changed nothing the list reads.
    const leftChannel = {...channel, pFlags: {...(channel as any).pFlags, left: true}};
    const {users} = await datasetPeers();
    return {
      _: 'updates',
      updates: [{
        _: 'updateChannel',
        channel_id: chatId
      }],
      users,
      chats: [leftChannel],
      date: nowDate(),
      seq: 0
    };
  },

  // * deleting a channel/supergroup for everyone (creator path in the
  // * delete popup): the chat record itself goes, with everything in it
  'channels.deleteChannel': async(params) => {
    const chatId = channelIdFromInput(params?.channel);
    const channel = chatId !== undefined ? await resolveChat(chatId) : undefined;
    if(!channel || channel._ !== 'channel') {
      throw badRequestError('CHANNEL_INVALID', 'Local mode: unknown channel');
    }
    await deletePeerMessages(-chatId);
    await deletePeerDialogAndStories(-chatId);
    forgetDeletedPeer(-chatId);
    await LocalDb.delete('chats', chatId);
    await updateRegistry<number[]>('channelMembers', (entries) => {
      delete entries[String(chatId)];
    });
    // * fix5: same frontend-dialog problem as leaveChannel, worse —
    // * the old answer was an empty updates container, so nothing at
    // * all reached the list. A deleted channel is answered with a
    // * channelForbidden stand-in (plus updateChannel): saveApiChats
    // * dispatches 'chat_update' for the changed chat and
    // * dialogsStorage.canSaveDialog rejects channelForbidden, which
    // * drops the frontend dialog in-session and from its IDB store.
    return {
      _: 'updates',
      updates: [{
        _: 'updateChannel',
        channel_id: chatId
      }],
      users: [],
      chats: [{
        _: 'channelForbidden',
        id: chatId,
        access_hash: (channel as any).access_hash,
        title: channel.title
      }],
      date: nowDate(),
      seq: 0
    };
  },

  // * leaving a basic group runs through deleteChatUser(self); the
  // * delete popup's flush step clears the messages afterwards.
  // * Removing ANOTHER member is answered with the same update but is
  // * not representable in the local roster (basic-group membership
  // * derives from the creation message) — see the report.
  'messages.deleteChatUser': async(params) => {
    const chat = await resolveChat(params?.chat_id);
    if(!chat || chat._ !== 'chat') {
      throw badRequestError('CHAT_ID_INVALID', 'Local mode: unknown chat');
    }
    const userId = inputUserToId(params?.user_id);
    if(userId === LOCAL_SELF_USER_ID) {
      // * fix4: the group's "Delete" action in the chat menu reaches
      // * leaveChat (flush = false) unless the "delete for everyone"
      // * checkbox is ticked, and leaveChat lands here. In local mode
      // * the basic group's only real member is the local user (every
      // * other "member" is a dataset contact with no copy of the
      // * group), so leaving and disbanding are the same operation:
      // * twtest9 item 16 failed because this handler deleted only the
      // * dialog record and left the chat + all messages behind. Do the
      // * full delete messages.deleteChat does.
      // * fix5: the chatForbidden stand-in fix4 answered with does NOT
      // * drop the frontend dialog — dialogsStorage.canSaveDialog
      // * deliberately keeps basic-group chatForbidden rows ("stays
      // * for chat where you're kicked"), so twtest10 item 7 still
      // * showed the row. What drops it is the chat itself flagged
      // * left: 'chat_update' fires for the changed chat and
      // * canSaveDialog rejects any chat with pFlags.left.
      await deletePeerMessages(-chat.id);
      await deletePeerDialogAndStories(-chat.id);
      forgetDeletedPeer(-chat.id);
      await LocalDb.delete('chats', chat.id);
      const {users} = await datasetPeers();
      return {
        _: 'updates',
        updates: [{
          _: 'updateChatParticipantDelete',
          chat_id: chat.id,
          user_id: userId
        }],
        users,
        chats: [{...chat, pFlags: {...(chat as any).pFlags, left: true}}],
        date: nowDate(),
        seq: 0
      };
    }
    const {users} = await datasetPeers();
    return {
      _: 'updates',
      updates: [{
        _: 'updateChatParticipantDelete',
        chat_id: chat.id,
        user_id: userId
      }],
      users,
      chats: [chat],
      date: nowDate(),
      seq: 0
    };
  },

  // * deleting a basic group for everyone (creator path)
  'messages.deleteChat': async(params) => {
    const chat = await resolveChat(params?.chat_id);
    if(!chat || chat._ !== 'chat') {
      throw badRequestError('CHAT_ID_INVALID', 'Local mode: unknown chat');
    }
    await deletePeerMessages(-chat.id);
    await deletePeerDialogAndStories(-chat.id);
    forgetDeletedPeer(-chat.id);
    await LocalDb.delete('chats', chat.id);
    // * fix5: appChatsManager.deleteChat does not process this
    // * method's answer (the contract is a bare Bool), so the dialog
    // * drop has to be pushed through the updates pipeline the way
    // * the real server pushes it alongside the answer — the same
    // * left-flagged chat shape deleteChatUser(self) answers with,
    // * which is what makes dialogsStorage drop the frontend dialog
    // * (twtest10 items 7/8 family).
    const {users} = await datasetPeers();
    localHooks?.processUpdateMessage?.({
      _: 'updates',
      updates: [{
        _: 'updateChatParticipantDelete',
        chat_id: chat.id,
        user_id: LOCAL_SELF_USER_ID
      }],
      users,
      chats: [{...chat, pFlags: {...(chat as any).pFlags, left: true}}],
      date: nowDate(),
      seq: 0
    });
    return {_: 'boolTrue'};
  },

  // * address-book deletion: only the contact flag goes — the user
  // * record and any chat with them stay, exactly like the real client
  'contacts.deleteContacts': async(params) => {
    const contactIds = await ensureContactIds();
    let changed = false;
    for(const input of params?.id || []) {
      const id = inputUserToId(input);
      if(id !== undefined && contactIds.delete(id)) {
        changed = true;
      }
    }
    if(changed) {
      persistContactIds();
    }
    return {_: 'updates', updates: [], users: [], chats: [], date: nowDate(), seq: 0};
  }
};

Object.assign(handlers, phase3Handlers3);


// * ======================================================================
// * fix4 (2026-12-02, twtest9 FAIL round): the methods the acceptance run
// * found unimplemented. Each one blocked a whole UI surface behind a
// * rejected promise — the local red line still holds (plain 400 only),
// * and these handlers exist so the calls never fail at all.
// * ======================================================================

/** Emoji groups for the emoji panel's custom-emoji section: one group
 * per local emoji pack, icon = the pack's first document, emoticons =
 * the pack's emoji chars. All four group flavours share the source —
 * locally there is one emoji catalogue, split by purpose on the server
 * only. appEmojiManager.processResult resolves each group's
 * icon_emoji_id through messages.getCustomEmojiDocuments (implemented),
 * and appends its own premium group whose icon id is unknown locally —
 * it resolves to undefined there and the group simply renders iconless. */
async function buildLocalEmojiGroups(): Promise<any[]> {
  await ensureBuiltinSets();
  const [sets, documents] = await Promise.all([
    readRegistry<LocalStickerSetReg>('stickerSets'),
    readRegistry<LocalDocumentReg>('documents')
  ]);
  const groups: any[] = [];
  for(const reg of Object.values(sets)) {
    if(reg.kind !== 'emoji' || !reg.docIds.length) {
      continue;
    }
    const emoticons = reg.docIds
      .map((id) => documents[String(id)]?.alt)
      .filter((alt): alt is string => !!alt);
    groups.push({
      _: 'emojiGroup',
      title: reg.title,
      icon_emoji_id: String(reg.docIds[0]),
      emoticons
    });
  }
  return groups;
}

function localEmojiGroupsResult(groups: any[]): any {
  return {_: 'messages.emojiGroups', hash: 0, groups};
}

/** The quick-reaction catalogue as plain reactionEmoji objects — the
 * same emoticons messages.getAvailableReactions backs with the built-in
 * emoji documents. */
const LOCAL_TOP_REACTION_EMOTICONS = ['👍', '❤️', '🔥', '🎉', '😂', '⭐', '💎', '👑', '🚀', '🐸'];

function localReactionsResult(emoticons: string[]): any {
  return {
    _: 'messages.reactions',
    hash: 0,
    reactions: emoticons.map((emoticon) => ({_: 'reactionEmoji', emoticon}))
  };
}

/** Rough per-filter message count for messages.getSearchCounters (the
 * profile page's media tabs). Best-effort by media kind; unknown filters
 * count the whole conversation, which keeps every tab openable. */
function countMessageForFilter(message: any, filterType: string): boolean {
  const media = message?.media;
  const document = media?._ === 'messageMediaDocument' ? media.document : undefined;
  const attributes: any[] = document?.attributes || [];
  switch(filterType) {
    case 'inputMessagesFilterEmpty':
      return true;
    case 'inputMessagesFilterPhotos':
      return media?._ === 'messageMediaPhoto';
    case 'inputMessagesFilterDocument':
      return !!document;
    case 'inputMessagesFilterVoice':
      return attributes.some((attr) => attr._ === 'documentAttributeAudio' && attr.pFlags?.voice);
    case 'inputMessagesFilterMusic':
      return attributes.some((attr) => attr._ === 'documentAttributeAudio' && !attr.pFlags?.voice);
    case 'inputMessagesFilterVideo':
    case 'inputMessagesFilterRoundVideo':
      return attributes.some((attr) => attr._ === 'documentAttributeVideo');
    case 'inputMessagesFilterGif':
      return attributes.some((attr) => attr._ === 'documentAttributeAnimated');
    case 'inputMessagesFilterUrl':
      return /https?:\/\//.test(message?.message || '') ||
        (message?.entities || []).some((entity: any) => entity._ === 'messageEntityUrl' || entity._ === 'messageEntityTextUrl');
    case 'inputMessagesFilterPinned':
      return !!message?.pFlags?.pinned;
    case 'inputMessagesFilterPhotoVideo':
      return media?._ === 'messageMediaPhoto' ||
        attributes.some((attr) => attr._ === 'documentAttributeVideo');
    default:
      return true;
  }
}

const phase3Handlers4: {[method: string]: LocalHandler} = {
  // * --- attach menu (item 1): the composer's paperclip menu is gated
  // * on appAttachMenuBotsManager, whose processResult reads .bots and
  // * .users off messages.attachMenuBots. Local mode has no attach-menu
  // * bots; the empty list lets the menu open with its built-in items
  // * (photo / file / audio ...), which is all the local flows need.
  'messages.getAttachMenuBots': async() => ({
    _: 'messages.attachMenuBots',
    hash: 0,
    bots: [],
    users: []
  }),

  // * --- group profile edit page (item 5): editChat.tsx awaits
  // * appCommunitiesManager.getJoinedCommunities() before rendering;
  // * its processResult reads result.chats and keeps only community
  // * entries. No communities exist locally — an empty chats list is
  // * the true answer, and it unblocks the whole page (name / photo
  // * editing goes through the already-implemented edit handlers).
  'communities.getJoinedCommunities': async() => ({
    _: 'messages.chats',
    chats: []
  }),

  // * --- emoji panel (item 3): EmojiTab.init awaits all four group
  // * flavours plus getEmojiStickers before it drops its preloader;
  // * one rejection kept the panel spinning forever.
  'messages.getEmojiGroups': async() => localEmojiGroupsResult(await buildLocalEmojiGroups()),
  'messages.getEmojiStickerGroups': async() => localEmojiGroupsResult(await buildLocalEmojiGroups()),
  'messages.getEmojiStatusGroups': async() => localEmojiGroupsResult(await buildLocalEmojiGroups()),
  'messages.getEmojiProfilePhotoGroups': async() => localEmojiGroupsResult(await buildLocalEmojiGroups()),

  'messages.getEmojiStickers': async() => {
    await ensureBuiltinSets();
    const sets = await readRegistry<LocalStickerSetReg>('stickerSets');
    const objects: any[] = [];
    for(const [shortName, reg] of Object.entries(sets)) {
      if(reg.kind === 'emoji') {
        objects.push(await buildStickerSetObject(shortName, reg));
      }
    }
    return {_: 'messages.allStickers', hash: 0, sets: objects};
  },

  // * --- reactions (item 9): appReactionsManager preloads top reactions
  // * and saved reaction tags at startup; getSavedReactionTags caches
  // * its promise, so the initial 400 poisoned every later read and the
  // * reaction UI never became usable. sendReaction itself was already
  // * implemented — these are the missing reads around it.
  'messages.getTopReactions': async() => localReactionsResult(LOCAL_TOP_REACTION_EMOTICONS),
  'messages.getRecentReactions': async() => localReactionsResult(LOCAL_TOP_REACTION_EMOTICONS),
  'messages.getDefaultTagReactions': async() => localReactionsResult(LOCAL_TOP_REACTION_EMOTICONS),
  'messages.getSavedReactionTags': async() => ({
    _: 'messages.savedReactionTags',
    hash: 0,
    tags: []
  }),
  'messages.updateSavedReactionTag': async() => true,
  'messages.clearRecentReactions': async() => true,

  // * paid reactions have no local economy; the manager reads
  // * updates[0] as updatePaidReactionPrivacy and adopts its privacy —
  // * "default" is the honest local state. fix5: the layer-233 field
  // * is `private` (appReactionsManager.onUpdatePaidReactionPrivacy
  // * reads update.private); fix4 wrote `privacy`, which nothing read
  'messages.getPaidReactionPrivacy': async() => ({
    _: 'updates',
    updates: [{
      _: 'updatePaidReactionPrivacy',
      private: {_: 'paidReactionPrivacyDefault'}
    }],
    users: [],
    chats: [],
    date: nowDate(),
    seq: 0
  }),

  // * --- profile media tabs: per-filter counters over the local store
  'messages.getSearchCounters': async(params) => {
    const peerId = inputPeerToPeerId(params?.peer);
    const records = peerId !== undefined ? await LocalDb.getMessagesByPeer(peerId) : [];
    const messages = records.map((record) => record.message);
    // * fix5: layer 233 declares this method's result as a bare
    // * Array<MessagesSearchCounter> — appMessagesManager
    // * .makeSearchCountersExact calls .some() on it directly (the
    // * twtest10 pageerror `n.some is not a function`), and each
    // * counter's constructor is 'messages.searchCounter'. The fix4
    // * handler wrapped the array in a messages.searchCounters object
    // * with 'searchCounter' elements; both halves were wrong.
    return (params?.filters || []).map((filter: any) => ({
      _: 'messages.searchCounter',
      pFlags: {},
      filter,
      count: messages.filter((message) => countMessageForFilter(message, filter?._)).length
    }));
  }
};

Object.assign(handlers, phase3Handlers4);
