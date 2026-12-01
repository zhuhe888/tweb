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
    pFlags: {},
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
  photoFileId?: number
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
    status: farFutureOnlineStatus()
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
