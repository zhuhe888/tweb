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
 * loudly; the phase-1 workflow is to boot, read those logs, and add
 * handlers (risk R1 in the design doc).
 */

import type {Config, User} from '@layer';
import deferredPromise, {CancellablePromise} from '@helpers/cancellablePromise';
import makeError from '@helpers/makeError';
import tsNow from '@helpers/tsNow';
import {logger} from '@lib/logger';
import {LOCAL_SELF_USER_ID, isLocalUserId} from '@lib/localMode/constants';
import {LocalDb} from '@lib/localMode/localDb';
import {buildSelfUser, buildSelfUsersUserFull, buildUserFull} from '@lib/localMode/selfUser';

const log = logger('LOCAL-API');

/** Gate used by ApiManager.invokeApi: is this account a local-mode account? */
export function isLocalModeId(id: number | string | undefined | null): boolean {
  return isLocalUserId(id);
}

let selfSeededPromise: Promise<void> | undefined;

/** Make sure the self user exists in the dataset (idempotent). */
function ensureSelfInDb(): Promise<void> {
  return selfSeededPromise ??= (async() => {
    const existing = await LocalDb.get('users', LOCAL_SELF_USER_ID);
    if(!existing) {
      await LocalDb.put('users', buildSelfUser());
    }
  })().catch((err) => {
    selfSeededPromise = undefined;
    throw err;
  });
}

function nowDate(): number {
  return tsNow(true);
}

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
    webfile_dc_id: 4
  };
}

function inputUserToId(input: any): number | undefined {
  if(!input) return undefined;
  if(input._ === 'inputUserSelf') return LOCAL_SELF_USER_ID;
  if(input.user_id !== undefined) return +input.user_id;
  return undefined;
}

function inputPeerToUserId(input: any): number | undefined {
  if(!input) return undefined;
  if(input._ === 'inputPeerSelf') return LOCAL_SELF_USER_ID;
  if(input._ === 'inputPeerUser' || input._ === 'inputPeerUserFromMessage') return +input.user_id;
  return undefined;
}

async function resolveUser(id: number | undefined): Promise<User.user | undefined> {
  if(id === undefined) return undefined;
  if(id === LOCAL_SELF_USER_ID) return buildSelfUser();
  return LocalDb.get<User.user>('users', id);
}

type LocalHandler = (params: any) => Promise<any> | any;

const handlers: {[method: string]: LocalHandler} = {
  // * --- boot-critical: config (design doc §2.3) ---
  // * getConfig's processResult stores the object and dispatches 'config';
  // * the ApiManager constructor re-calls it on a ~9970s interval — same fake is fine.
  'help.getConfig': () => buildConfig(),

  // * getAppConfig's processResult reads `.config` and `.hash`; an empty
  // * config object is safe because every limit read falls back to
  // * LIMIT_DEFAULTS (apiManagerMethods.getLimit).
  'help.getAppConfig': () => ({
    _: 'help.appConfig',
    hash: 0,
    config: {}
  }),

  'help.getNearestDc': () => ({
    _: 'nearestDc',
    country: 'US',
    this_dc: 2,
    nearest_dc: 2
  }),

  // * --- boot-critical: updates sync (design doc §2.3) ---
  // * attach() reads seq/pts/date off the result and persists them; on later
  // * boots the stored pts makes it call getDifference instead.
  'updates.getState': () => ({
    _: 'updates.state',
    pts: 1,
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
  // * Phase 1: no dialogs yet, but users/chats are already served from the
  // * dataset so saveApiResult seeds the render caches with self (design
  // * doc §1.3, second safety net). TL Dialog objects are built from the
  // * dialogs store in phase 2, once local peers exist.
  'messages.getDialogs': async() => {
    await ensureSelfInDb();
    const [users, chats] = await Promise.all([
      LocalDb.getAll<User.user>('users'),
      LocalDb.getAll<any>('chats')
    ]);

    return {
      _: 'messages.dialogsSlice',
      count: 0,
      dialogs: [],
      messages: [],
      chats,
      users
    };
  },

  'messages.getSavedDialogs': () => ({
    _: 'messages.savedDialogsNotModified',
    count: 0
  }),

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
    if(id === LOCAL_SELF_USER_ID) {
      return buildSelfUsersUserFull();
    }

    const user = await resolveUser(id);
    if(!user) {
      const error = makeError('USER_ID_INVALID' as ErrorType, 'Local mode: unknown user');
      error.code = 400;
      throw error;
    }

    return {
      _: 'users.userFull',
      full_user: buildUserFull(user),
      users: [user],
      chats: []
    };
  },

  // * --- second-line boot-adjacent shells (design doc §2.3, last row) ---
  'account.getNotifySettings': () => ({
    _: 'peerNotifySettings'
  }),

  'messages.getPeerSettings': async(params) => {
    const user = await resolveUser(inputPeerToUserId(params?.peer));
    return {
      _: 'messages.peerSettings',
      settings: {_: 'peerSettings', pFlags: {}},
      chats: [],
      users: user ? [user] : []
    };
  },

  'account.updateStatus': () => true,

  // * a stray logOut must not explode; it never gets a 401 from us either
  'auth.logOut': () => true,

  // * --- language pack: stay on the bundled English pack in phase 1 ---
  // * Layer 233 has a single LangPackDifference variant (no Empty /
  // * NotModified), so an empty difference is expressed with strings: [].
  'langpack.getDifference': (params) => ({
    _: 'langPackDifference',
    lang_code: params?.lang_code,
    from_version: params?.from_version || 0,
    version: params?.from_version || 0,
    strings: []
  }),

  'langpack.getLanguages': () => [],
  'langpack.getStrings': () => []
};

async function handleLocalApiCall(method: string, params: any): Promise<any> {
  const handler = handlers[method];
  if(handler) {
    return handler(params);
  }

  // * Fallback (design doc §2.3): log loudly, reject with a plain 400 —
  // * NEVER 401/406, see the red line in the header.
  log.warn('unhandled method', method, params ? Object.keys(params) : params);
  const error = makeError('LOCAL_MODE_NOT_IMPLEMENTED' as ErrorType, `Local mode: unhandled method ${method}`);
  error.code = 400;
  throw error;
}

/**
 * Entry point called from ApiManager.invokeApi when the account is local.
 * Returns a CancellablePromise like the real invokeApi; the local answer is
 * produced without any networker, so cancellation is a no-op concept here.
 */
export function invokeLocalApi(method: string, params: any, options?: any): CancellablePromise<any> {
  const deferred = deferredPromise<any>();
  handleLocalApiCall(method, params).then(
    (result) => deferred.resolve(result),
    (err) => deferred.reject(err)
  );
  return deferred;
}
