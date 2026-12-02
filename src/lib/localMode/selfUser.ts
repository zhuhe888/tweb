/*
 * Local mode (PC offline build) — construction of the fake TL peer objects.
 *
 * Field basis: src/layer.d.ts (MTProto layer 233), checked field by field:
 * - User.user: only `_`, `pFlags` and `id` are non-optional in the type;
 *   everything else (access_hash, username, photo, ...) is optional and is
 *   omitted on purpose — saveApiUser (appUsersManager.ts) fills derived
 *   fields (sortName) itself and deletes an empty photo.
 * - Premium lives in `pFlags.premium` (NOT a flat field) — design doc §5.1;
 *   `pFlags.self` marks the account's own user.
 * - UserFull.userFull: non-optional fields are `_`, `pFlags`, `id`,
 *   `settings` (PeerSettings), `notify_settings` (PeerNotifySettings) and
 *   `common_chats_count`; PeerSettings itself requires `_` + `pFlags`,
 *   PeerNotifySettings only `_`.
 * - Chat.chat: non-optional fields are `_`, `pFlags`, `id`, `title`,
 *   `photo` (ChatPhoto — chatPhotoEmpty when there is none),
 *   `participants_count`, `date` and `version`.
 * - Photos (design doc §4.2): userProfilePhoto / chatPhoto carry the local
 *   file id as `photo_id` and `dc_id: 2`; the bytes live in the localDb
 *   files store and are served by the upload.getFile handler in localApi.ts.
 */

import type {Chat, User, UserFull, UsersUserFull} from '@layer';
import tsNow from '@helpers/tsNow';
import {LOCAL_SELF_USER_ID} from '@lib/localMode/constants';

function farFutureOnlineStatus(): User.user['status'] {
  // * far-future online status; saveUserStatus() only shifts it by the
  // * server time offset, which is 0 in local mode
  return {
    _: 'userStatusOnline',
    expires: tsNow(true) + 365 * 86400
  };
}

export type LocalUserStatusKind = 'online' | 'offline' | 'recently';

/** Phase 3: the three presence states the local assistant can put on a
 * contact. 'offline' carries a was_online a minute in the past so the
 * subtitle reads "last seen recently"-style times honestly; 'recently'
 * is Telegram's own coarse bucket (userStatusRecently), which is what
 * the client renders for "was online recently". */
export function buildUserStatus(kind: LocalUserStatusKind): User.user['status'] {
  switch(kind) {
    case 'online':
      return farFutureOnlineStatus();
    case 'offline':
      return {
        _: 'userStatusOffline',
        was_online: tsNow(true) - 3600
      };
    case 'recently':
      return {
        _: 'userStatusRecently'
      };
  }
}

export function buildSelfUser(): User.user {
  return {
    _: 'user',
    pFlags: {
      self: true,
      premium: true
    },
    id: LOCAL_SELF_USER_ID,
    first_name: '我',
    status: farFutureOnlineStatus()
  };
}

export function buildUserFull(user: User.user): UserFull.userFull {
  return {
    _: 'userFull',
    // * phase 3: local users are always reachable by (simulated) call —
    // * these two flags are what the topbar's Call / Video Call menu
    // * items verify against (verifyCallButton), so setting them here is
    // * what makes the native call entries appear for local contacts.
    pFlags: {
      phone_calls_available: true,
      video_calls_available: true
    },
    id: user.id,
    settings: {
      _: 'peerSettings',
      pFlags: {}
    },
    notify_settings: {
      _: 'peerNotifySettings'
    },
    common_chats_count: 0
  };
}

export function buildSelfUsersUserFull(): UsersUserFull.usersUserFull {
  const self = buildSelfUser();
  return {
    _: 'users.userFull',
    full_user: buildUserFull(self),
    users: [self],
    chats: []
  };
}

export type LocalUserOptions = {
  id: number,
  firstName: string,
  lastName?: string,
  phone?: string,
  premium?: boolean,
  photoFileId?: number,
  statusKind?: LocalUserStatusKind,
  emojiStatusDocumentId?: number
};

/** A user-created local contact. `photoFileId` points into the localDb
 * files store (see localApi.putLocalFile); premium is a per-user flag —
 * design doc §5: the star renders from pFlags.premium alone. */
export function buildLocalUser(options: LocalUserOptions): User.user {
  const user: User.user = {
    _: 'user',
    pFlags: options.premium ? {premium: true} : {},
    id: options.id,
    first_name: options.firstName,
    status: buildUserStatus(options.statusKind || 'online')
  };

  if(options.lastName) {
    user.last_name = options.lastName;
  }

  if(options.phone) {
    user.phone = options.phone;
  }

  if(options.photoFileId !== undefined) {
    user.photo = {
      _: 'userProfilePhoto',
      pFlags: {},
      photo_id: options.photoFileId,
      dc_id: 2
    };
  }

  if(options.emojiStatusDocumentId !== undefined) {
    user.emoji_status = {
      _: 'emojiStatus',
      document_id: options.emojiStatusDocumentId
    };
  }

  return user;
}

export type LocalChatOptions = {
  id: number,
  title: string,
  participantsCount: number,
  photoFileId?: number
};

/** A user-created local basic group (Chat.chat — NOT a channel; channels
 * are out of phase-2 scope, see the phase-2 report). */
export function buildLocalChat(options: LocalChatOptions): Chat.chat {
  return {
    _: 'chat',
    pFlags: {
      creator: true
    },
    id: options.id,
    title: options.title,
    photo: options.photoFileId !== undefined ? {
      _: 'chatPhoto',
      pFlags: {},
      photo_id: options.photoFileId,
      dc_id: 2
    } : {
      _: 'chatPhotoEmpty'
    },
    participants_count: options.participantsCount,
    date: tsNow(true),
    version: 1
  };
}

export type LocalChannelOptions = {
  id: number,
  title: string,
  megagroup: boolean,
  about?: string,
  photoFileId?: number
};

/** Phase 3: a user-created local channel — a broadcast channel, or a
 * supergroup when `megagroup` is set (channels.createChannel's two
 * shapes). Field basis: Chat.channel in layer.d.ts — non-optional are
 * `_`, `pFlags`, `id`, `title`, `photo`, `date`, `access_hash` is
 * optional in the type but the channel input builders read it, so it is
 * always present (0 — the local layer never checks it). `creator` marks
 * the local user as owner, which is what unlocks posting in a broadcast
 * channel and admin actions in a supergroup in the native UI. */
export function buildLocalChannel(options: LocalChannelOptions): Chat.channel {
  const pFlags: Chat.channel['pFlags'] = {
    creator: true
  };
  if(options.megagroup) {
    pFlags.megagroup = true;
  } else {
    pFlags.broadcast = true;
  }

  return {
    _: 'channel',
    pFlags,
    id: options.id,
    title: options.title,
    photo: options.photoFileId !== undefined ? {
      _: 'chatPhoto',
      pFlags: {},
      photo_id: options.photoFileId,
      dc_id: 2
    } : {
      _: 'chatPhotoEmpty'
    },
    date: tsNow(true),
    access_hash: 0 as any,
    participants_count: 1
  };
}
