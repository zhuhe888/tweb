/*
 * Local mode (PC offline build) — the local assistant popup.
 *
 * Opened from the burger menu's "Local Assistant" item (sidebarLeft),
 * which only exists on a local account. Everything here is built from
 * the same primitives as the native Add Contact popup (PopupElement,
 * InputField, avatarNew, CheckboxFieldTsx) and talks to the app only
 * through managers — the local-only operations go through the
 * localMode.* manager wrappers (appUsersManager / appMessagesManager),
 * never through a raw invokeApi.
 *
 * Sections:
 * 1. New / edit contact: name, phone split into country code + number
 *    (phase 3), a Premium toggle and a picked avatar, applied in one
 *    localMode.createContact call. When a private chat is open behind
 *    the popup, the form is prefilled with that contact and saving
 *    upserts the same record (same phone, or the exact user id) — the
 *    new name / Premium / avatar overwrite the old ones, the dialog
 *    and its history are untouched.
 * 2. Speak as the other side: into the chat open behind the popup.
 *    Private chats speak as the peer; group chats pick a member first
 *    (phase 3). Text plus photo / file / voice attachments, all through
 *    localMode.injectPeerMessage with a media descriptor.
 * 3. My profile: name, Premium toggle, avatar — plus (phase 3) my
 *    presence (online / offline / recently), saved through
 *    localMode.setUserStatus.
 * 4. Status icons & packs (phase 3): one import box for both link
 *    kinds — t.me/addstickers/<name> lands in the sticker panel,
 *    t.me/addemoji/<name> becomes status icons / custom emoji. The
 *    download runs here with the Bot token stored in the local dataset
 *    (setting above the box); the icon grid below applies an icon to
 *    myself or to the contact whose chat is open.
 * 5. Post a story (phase 3, minimal): one photo, viewable on profiles
 *    through the native stories pipeline.
 *
 * Avatar images are prepared here, not in the data layer: the picked
 * file is center-cropped to a square and re-encoded as JPEG at most
 * 512x512 — the local upload.getFile serves an avatar in a single
 * 512KB part (phase-2A report §4.5), and a 512x512 JPEG stays far below
 * that; the loop still halves the edge until the body fits.
 */

import PopupElement, {createPopup, PopupContext} from '@components/popups/indexTsx';
import {createSignal, For, onCleanup, onMount, Show, untrack, useContext} from 'solid-js';
import InputField from '@components/inputField';
import {avatarNew} from '@components/avatarNew';
import CheckboxFieldTsx from '@components/checkboxFieldTsx';
import RowTsx from '@components/rowTsx';
import {attachClickEvent} from '@helpers/dom/clickEvent';
import {toast, toastNew} from '@components/toast';
import {i18n} from '@lib/langPack';
import ListenerSetter from '@helpers/listenerSetter';
import rootScope from '@lib/rootScope';
import {hotReloadGuard} from '@lib/solidjs/hotReloadGuardProvider';
import {NULL_PEER_ID} from '@appManagers/constants';
import {LOCAL_SELF_USER_ID} from '@lib/localMode/constants';
import {updateLocalSeedSlot} from '@lib/localMode/seed';
import {buildPackImportFromFolder} from '@lib/localMode/packFolder';

type PickedPhoto = {bytes: ArrayBuffer, mime: string};

async function fileToAvatarJpeg(file: File): Promise<PickedPhoto> {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const sx = (bitmap.width - side) / 2;
  const sy = (bitmap.height - side) / 2;

  let edge = Math.min(512, side);
  for(;;) {
    const canvas = document.createElement('canvas');
    canvas.width = edge;
    canvas.height = edge;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, edge, edge);
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    const bytes = await blob.arrayBuffer();
    if(bytes.byteLength <= 512 * 1024 || edge <= 64) {
      return {bytes, mime: 'image/jpeg'};
    }
    edge = Math.floor(edge / 2);
  }
}

function pickAvatarImage(onPicked: (photo: PickedPhoto, previewUrl: string) => void) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  // * one-shot, same stale-listener hazard as pickAnyFile (fix4)
  let fired = false;
  input.addEventListener('change', async() => {
    if(fired) return;
    fired = true;
    const file = input.files?.[0];
    if(!file) return;

    try {
      const photo = await fileToAvatarJpeg(file);
      onPicked(photo, URL.createObjectURL(new Blob([photo.bytes], {type: photo.mime})));
    } catch(err) {}
  });
  input.click();
}

function pickAnyFile(accept: string, onPicked: (file: File) => void) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = accept;
  // * one-shot (fix4): the input is never added to the DOM and the old
  // * listener stayed armed forever — a later file pick anywhere in the
  // * session could re-fire a stale picker and inject the file as the
  // * wrong media kind (twtest9 item 2c: a .txt and a .wav landed as
  // * messageMediaPhoto). Disarm after the first change, whatever it
  // * carries.
  let fired = false;
  input.addEventListener('change', () => {
    if(fired) {
      return;
    }
    fired = true;
    const file = input.files?.[0];
    if(file) {
      onPicked(file);
    }
  });
  input.click();
}

/** fix6: folder picker for the offline pack import — same one-shot
 * discipline as pickAnyFile. webkitdirectory hands over the whole
 * folder (manifest.json + sticker files); the callback receives every
 * file with its bare name. */
function pickPackFolder(onPicked: (files: File[]) => void) {
  const input = document.createElement('input');
  input.type = 'file';
  input.setAttribute('webkitdirectory', '');
  let fired = false;
  input.addEventListener('change', () => {
    if(fired) {
      return;
    }
    fired = true;
    const files = input.files ? [...input.files] : [];
    if(files.length) {
      onPicked(files);
    }
  });
  input.click();
}

/** Split a stored phone into country code + number for the two-field
 * form; unknown prefixes fall back to +86 with the digits as number. */
const KNOWN_COUNTRY_CODES = ['+852', '+853', '+886', '+86', '+44', '+49', '+33', '+81', '+82', '+65', '+61', '+1', '+7'];

function splitPhone(phone: string | undefined): {code: string, number: string} {
  const raw = (phone || '').trim();
  if(!raw) {
    return {code: '+86', number: ''};
  }
  const withPlus = raw.startsWith('+') ? raw : '+' + raw.replace(/\D/g, '');
  for(const code of KNOWN_COUNTRY_CODES) {
    if(withPlus.startsWith(code)) {
      return {code, number: withPlus.slice(code.length)};
    }
  }
  return {code: '+86', number: withPlus.replace(/^\+/, '')};
}

export default function showLocalAssistantPopup(): void {
  function Inner() {
    const context = useContext(PopupContext);
    const middleware = untrack(() => context.middlewareHelper).get();
    const managers = untrack(() => context.managers);
    const listenerSetter = new ListenerSetter();

    // * the chat open behind the popup drives several sections; it is
    // * resolved once on mount
    const [openPeerId, setOpenPeerId] = createSignal<number>(NULL_PEER_ID as number);
    const [openPeerName, setOpenPeerName] = createSignal('');

    // * ---------- section 1: new / edit contact ----------
    const contactFirstName = new InputField({
      label: 'FirstName',
      name: 'local-mode-contact-first-name',
      maxLength: 70,
      required: true
    });
    contactFirstName.container.classList.add('input-field-name');

    const contactLastName = new InputField({
      label: 'LastName',
      name: 'local-mode-contact-last-name',
      maxLength: 70
    });

    const contactCountryCode = new InputField({
      label: 'LocalMode.CountryCode',
      name: 'local-mode-contact-country-code',
      maxLength: 6
    });
    contactCountryCode.container.classList.add('local-mode-phone-code');

    const contactPhoneNumber = new InputField({
      label: 'LocalMode.PhoneNumber',
      name: 'local-mode-contact-phone-number',
      maxLength: 24
    });
    contactPhoneNumber.container.classList.add('local-mode-phone-number');

    // * fix7 (D2): the contact's username — @mentions in groups
    // * insert it, and the profile shows it, once stored
    const contactUsername = new InputField({
      label: 'LocalMode.Username',
      name: 'local-mode-contact-username',
      maxLength: 32
    });

    // * fix7 (D3): the contact's presence tier — five states mapped
    // * onto the userStatus family in the data layer. Applied on save
    // * only when the row was touched, so editing a name never
    // * silently rewrites a stored status
    const [contactPresence, setContactPresence] = createSignal<'online' | 'justNow' | 'minutesAgo' | 'hoursAgo' | 'longAgo'>('online');
    const [contactPresenceTouched, setContactPresenceTouched] = createSignal(false);
    const contactPresenceAmount = new InputField({
      label: 'LocalMode.Presence',
      name: 'local-mode-contact-presence-amount',
      maxLength: 4
    });
    contactPresenceAmount.container.classList.add('local-mode-presence-amount');
    type ContactPresenceKind = 'online' | 'justNow' | 'minutesAgo' | 'hoursAgo' | 'longAgo';
    const pickContactPresence = (kind: ContactPresenceKind) => {
      setContactPresence(kind);
      setContactPresenceTouched(true);
    };

    const contactAvatar = avatarNew({
      middleware,
      size: 100,
      peerId: NULL_PEER_ID
    });
    contactAvatar.node.classList.add('avatar-placeholder');

    const [contactPremium, setContactPremium] = createSignal(false);
    const [contactPhotoPreview, setContactPhotoPreview] = createSignal<string>();
    const [editingUserId, setEditingUserId] = createSignal<number | undefined>(undefined);
    let contactPhoto: PickedPhoto | undefined;
    let createBtn!: HTMLButtonElement;

    listenerSetter.add(contactFirstName.input)('input', () => {
      contactAvatar.render({peerTitle: contactFirstName.value + ' ' + contactLastName.value});
    });
    listenerSetter.add(contactLastName.input)('input', () => {
      contactAvatar.render({peerTitle: contactFirstName.value + ' ' + contactLastName.value});
    });

    const onCreateContact = async() => {
      if(!contactFirstName.value.trim()) {
        contactFirstName.setError();
        return;
      }

      createBtn.disabled = true;
      try {
        const number = contactPhoneNumber.value.replace(/[\s-]/g, '');
        const codeRaw = contactCountryCode.value.trim() || '+86';
        const code = codeRaw.startsWith('+') ? codeRaw : '+' + codeRaw.replace(/\D/g, '');
        const phone = number ? code + number : undefined;

        const user = await managers.appUsersManager.localModeCreateContact({
          firstName: contactFirstName.value.trim(),
          lastName: contactLastName.value.trim() || undefined,
          phone,
          // * fix7 (D2): always submitted — an empty field clears a
          // * stored username on edit
          username: contactUsername.value.trim(),
          premium: contactPremium(),
          photo: contactPhoto,
          userId: editingUserId() as UserId | undefined
        });

        // * fix7 (D3): apply the presence tier when the row was used
        if(contactPresenceTouched()) {
          const amount = Math.max(1, Math.floor(Number(contactPresenceAmount.value) || 1));
          await managers.appUsersManager.localModeSetUserStatus(
            user.id as UserId,
            contactPresence(),
            amount
          ).catch(() => {});
        }

        toastNew({langPackKey: 'LocalMode.ContactCreated'});
        context.hide();
        // * show the result: open the chat with the contact right away
        hotReloadGuard.appImManager.setPeer({peerId: user.id.toPeerId()});
      } catch(err) {
        createBtn.disabled = false;
      }
    };

    // * ---------- section 2: speak as the other side ----------
    const replyInput = new InputField({
      label: 'LocalMode.ReplyMessage',
      name: 'local-mode-reply',
      maxLength: 4096
    });

    type ReplyTarget =
      | {kind: 'user', peerId: number, name: string}
      | {kind: 'group', peerId: number, name: string}
      | {kind: 'none'};
    const [replyTarget, setReplyTarget] = createSignal<ReplyTarget>({kind: 'none'});
    const [groupMembers, setGroupMembers] = createSignal<MTUser[]>([]);
    const [selectedMember, setSelectedMember] = createSignal<number | undefined>(undefined);
    let replyBtn!: HTMLButtonElement;
    let replyPhotoBtn!: HTMLButtonElement;
    let replyFileBtn!: HTMLButtonElement;
    let replyVoiceBtn!: HTMLButtonElement;

    const replyFromId = (): number | undefined => {
      const target = replyTarget();
      if(target.kind === 'user') {
        return undefined; // * defaults to the peer in the data layer
      }
      if(target.kind === 'group') {
        return selectedMember();
      }
      return undefined;
    };

    const replyReady = () => {
      const target = replyTarget();
      return target.kind === 'user' || (target.kind === 'group' && selectedMember() !== undefined);
    };

    const onSendReply = async() => {
      const target = replyTarget();
      const text = replyInput.value.trim();
      if(target.kind === 'none' || !text || !replyReady()) return;

      replyBtn.disabled = true;
      try {
        await managers.appMessagesManager.localModeInjectPeerMessage({
          peerId: target.peerId as PeerId,
          text,
          fromId: replyFromId() as UserId | undefined
        });
        replyInput.value = '';
      } catch(err) {}
      replyBtn.disabled = false;
      replyInput.input.focus();
    };

    const onSendReplyMedia = async(descriptor: any) => {
      const target = replyTarget();
      if(target.kind === 'none' || !replyReady()) return;
      try {
        await managers.appMessagesManager.localModeInjectPeerMessage({
          peerId: target.peerId as PeerId,
          text: replyInput.value.trim(),
          fromId: replyFromId() as UserId | undefined,
          media: descriptor
        });
        replyInput.value = '';
      } catch(err) {}
    };

    listenerSetter.add(replyInput.input)('keydown', (e: KeyboardEvent) => {
      if(e.key === 'Enter') {
        e.preventDefault();
        onSendReply();
      }
    });

    // * ---------- section 3: my profile + presence ----------
    const myFirstName = new InputField({
      label: 'FirstName',
      name: 'local-mode-my-first-name',
      maxLength: 70,
      required: true
    });
    myFirstName.container.classList.add('input-field-name');

    const myLastName = new InputField({
      label: 'LastName',
      name: 'local-mode-my-last-name',
      maxLength: 70
    });

    const myAvatar = avatarNew({
      middleware,
      size: 100,
      peerId: rootScope.myId
    });
    myAvatar.node.classList.add('avatar-placeholder');

    const [myPremium, setMyPremium] = createSignal(true);
    const [myPhotoPreview, setMyPhotoPreview] = createSignal<string>();
    const [myPresence, setMyPresence] = createSignal<'online' | 'offline' | 'recently'>('online');
    let myPhoto: PickedPhoto | undefined;
    let myOriginal: {firstName: string, lastName: string, premium: boolean} | undefined;
    let saveBtn!: HTMLButtonElement;

    const onSaveProfile = async() => {
      if(!myOriginal || !myFirstName.value.trim()) {
        if(!myFirstName.value.trim()) myFirstName.setError();
        return;
      }

      saveBtn.disabled = true;
      try {
        const firstName = myFirstName.value.trim();
        const lastName = myLastName.value.trim();
        const premium = myPremium();

        const nameChanged = firstName !== myOriginal.firstName || lastName !== myOriginal.lastName;
        if(nameChanged) {
          await managers.appProfileManager.updateProfile(firstName, lastName, undefined);
        }

        if(premium !== myOriginal.premium) {
          await managers.appUsersManager.localModeSetUserPremium(LOCAL_SELF_USER_ID as UserId, premium);
        }

        let photoChanged = false;
        if(myPhoto) {
          await managers.appUsersManager.localModeSetPeerPhoto(rootScope.myId, myPhoto);
          myPhoto = undefined;
          photoChanged = true;
        }

        if(nameChanged || photoChanged) {
          // * Self's avatars must be re-driven after a rename, not only
          // * after a photo change (phase-2B fix). The initials avatars
          // * (account menu, profile) do not read the avatar blob cache
          // * at all — avatarNew draws them from the live peer object —
          // * so dropping the cache alone cannot refresh them; their
          // * re-render trigger is the 'avatar_update' broadcast, the
          // * same event the manager layer itself dispatches on a photo
          // * change (appUsersManager / appChatsManager). Drop the blob
          // * cache too (a cached photo must not outlive a rename
          // * either) and fire the event so every registered avatar for
          // * self re-renders from the already-updated peer data.
          await managers.appAvatarsManager.removeFromAvatarsCache(rootScope.myId);
          rootScope.dispatchEvent('avatar_update', {peerId: rootScope.myId});
        }

        updateLocalSeedSlot({firstName, lastName, isPremium: premium});
        myOriginal = {firstName, lastName, premium};
        toastNew({langPackKey: 'LocalMode.SavedToast'});
      } catch(err) {}
      saveBtn.disabled = false;
    };

    const onSetPresence = async(kind: 'online' | 'offline' | 'recently') => {
      setMyPresence(kind);
      try {
        await managers.appUsersManager.localModeSetUserStatus(LOCAL_SELF_USER_ID as UserId, kind);
        toastNew({langPackKey: 'LocalMode.SavedToast'});
      } catch(err) {}
    };

    // * ---------- section 4: status icons & pack import ----------
    const botTokenField = new InputField({
      label: 'LocalMode.BotToken',
      name: 'local-mode-bot-token',
      maxLength: 128
    });

    const packLinkField = new InputField({
      label: 'LocalMode.PackLink',
      name: 'local-mode-pack-link',
      maxLength: 256
    });

    const [icons, setIcons] = createSignal<{document_id: number, alt: string}[]>([]);
    const [iconTarget, setIconTarget] = createSignal<'self' | 'peer'>('self');
    const [currentIcon, setCurrentIcon] = createSignal<number | undefined>(undefined);
    let tokenSaveBtn!: HTMLButtonElement;
    let packImportBtn!: HTMLButtonElement;
    let packImportFolderBtn!: HTMLButtonElement;

    const refreshIcons = async() => {
      const list = await managers.appUsersManager.localModeListEmojiIcons().catch(() => []);
      if(middleware()) {
        setIcons(list || []);
      }
    };

    const onSaveToken = async() => {
      tokenSaveBtn.disabled = true;
      try {
        await managers.appUsersManager.localModeSetBotToken(botTokenField.value.trim());
        toastNew({langPackKey: 'LocalMode.SavedToast'});
      } catch(err) {}
      tokenSaveBtn.disabled = false;
    };

    const onImportPack = async() => {
      const link = packLinkField.value.trim();
      const match = link.match(/(addstickers|addemoji)\/([A-Za-z0-9_]+)/);
      if(!match) {
        packLinkField.setError();
        // * fix8 (defect 6b): the red field alone read as "no
        // * feedback at all" in twtest13 — every early return in
        // * this handler now also raises a toast, like the
        // * missing-token branch below already did
        toastNew({langPackKey: 'LocalMode.NeedPackLink'});
        return;
      }
      const token = botTokenField.value.trim();
      if(!token) {
        toastNew({langPackKey: 'LocalMode.NeedBotToken'});
        return;
      }

      packImportBtn.disabled = true;
      try {
        const kind = match[1] === 'addemoji' ? 'emoji' as const : 'stickers' as const;
        const name = match[2];
        const api = async(method: string, body: any) => {
          const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(body)
          });
          const json = await res.json();
          if(!json.ok) {
            throw new Error(json.description || method);
          }
          return json.result;
        };

        const set = await api('getStickerSet', {name});
        const items: {bytes: ArrayBuffer, mime: string, alt?: string, width?: number, height?: number}[] = [];
        for(const sticker of set.stickers || []) {
          const file = await api('getFile', {file_id: sticker.file_id});
          const fileRes = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
          if(!fileRes.ok) {
            throw new Error('getFile download failed');
          }
          const bytes = await fileRes.arrayBuffer();
          const ext = (file.file_path || '').split('.').pop()?.toLowerCase();
          const mime = ext === 'tgs' ? 'application/x-tgsticker' :
            ext === 'webm' ? 'video/webm' :
            ext === 'mp4' ? 'video/mp4' :
            ext === 'png' ? 'image/png' : 'image/webp';
          items.push({bytes, mime, alt: sticker.emoji, width: sticker.width, height: sticker.height});
        }

        await managers.appUsersManager.localModeImportPack({
          name,
          title: set.title || name,
          kind,
          items
        });
        packLinkField.value = '';
        toastNew({langPackKey: 'LocalMode.PackImported'});
        await refreshIcons();
      } catch(err) {
        // * fix7 (C3): toastNew only understands langPackKey — passing
        // * a raw text rendered an EMPTY toast (twtest12). Raw error
        // * strings go through toast(), which takes the string itself.
        toast(String((err as Error)?.message || err));
      }
      packImportBtn.disabled = false;
    };

    // * fix6: offline pack import — the same payload the online path
    // * builds after its fetch round, assembled from a local pack
    // * folder (manifest.json + sticker files) by the shared
    // * buildPackImportFromFolder, and handed to the SAME
    // * localModeImportPack storage path, so the pack lists, applies
    // * and persists exactly like an online one. Validation errors
    // * carry Chinese messages and are toasted verbatim.
    const onImportPackFolder = () => {
      pickPackFolder(async(files) => {
        packImportFolderBtn.disabled = true;
        try {
          const payload = await buildPackImportFromFolder(files.map((file) => ({
            name: file.name,
            getBytes: () => file.arrayBuffer()
          })));
          await managers.appUsersManager.localModeImportPack(payload);
          toastNew({langPackKey: 'LocalMode.PackImported'});
          await refreshIcons();
        } catch(err) {
          // * fix7 (C3): same empty-toast defect as the online path —
          // * the folder validator's Chinese messages (missing
          // * manifest / malformed manifest / missing files) must
          // * reach the screen verbatim, via toast()
          toast(String((err as Error)?.message || err));
        }
        packImportFolderBtn.disabled = false;
      });
    };

    const onPickIcon = async(documentId: number | undefined) => {
      const targetUserId = iconTarget() === 'peer' && openPeerId() > 0 ?
        openPeerId() : LOCAL_SELF_USER_ID;
      try {
        await managers.appUsersManager.localModeSetEmojiStatus(targetUserId as UserId, documentId);
        if(targetUserId === LOCAL_SELF_USER_ID) {
          setCurrentIcon(documentId);
        }
        toastNew({langPackKey: 'LocalMode.SavedToast'});
      } catch(err) {}
    };

    // * ---------- section 5: post a story ----------
    let storyBtn!: HTMLButtonElement;
    const onPostStory = () => {
      pickAnyFile('image/*', async(file) => {
        storyBtn.disabled = true;
        try {
          const bytes = await file.arrayBuffer();
          await managers.appUsersManager.localModePostStory({
            bytes,
            mime: file.type || 'image/jpeg'
          });
          toastNew({langPackKey: 'LocalMode.StoryPosted'});
        } catch(err) {}
        storyBtn.disabled = false;
      });
    };

    onCleanup(() => {
      listenerSetter.removeAll();
    });

    onMount(() => {
      attachClickEvent(createBtn, onCreateContact, {listenerSetter});
      attachClickEvent(replyBtn, onSendReply, {listenerSetter});
      attachClickEvent(saveBtn, onSaveProfile, {listenerSetter});
      attachClickEvent(tokenSaveBtn, onSaveToken, {listenerSetter});
      attachClickEvent(packImportBtn, onImportPack, {listenerSetter});
      attachClickEvent(packImportFolderBtn, onImportPackFolder, {listenerSetter});
      attachClickEvent(storyBtn, onPostStory, {listenerSetter});

      attachClickEvent(replyPhotoBtn, () => {
        pickAnyFile('image/*', async(file) => {
          const bytes = await file.arrayBuffer();
          let width: number | undefined, height: number | undefined;
          try {
            const bitmap = await createImageBitmap(file);
            width = bitmap.width;
            height = bitmap.height;
          } catch(err) {}
          onSendReplyMedia({kind: 'photo', bytes, mime: file.type || 'image/jpeg', width, height});
        });
      }, {listenerSetter});
      attachClickEvent(replyFileBtn, () => {
        pickAnyFile('*/*', async(file) => {
          const bytes = await file.arrayBuffer();
          onSendReplyMedia({kind: 'file', bytes, mime: file.type || 'application/octet-stream', file_name: file.name});
        });
      }, {listenerSetter});
      attachClickEvent(replyVoiceBtn, () => {
        pickAnyFile('audio/*', async(file) => {
          const bytes = await file.arrayBuffer();
          let duration = 0;
          try {
            const url = URL.createObjectURL(file);
            duration = await new Promise<number>((resolve) => {
              const audio = new Audio();
              audio.preload = 'metadata';
              audio.onloadedmetadata = () => resolve(Math.round(audio.duration) || 0);
              audio.onerror = () => resolve(0);
              audio.src = url;
            });
            URL.revokeObjectURL(url);
          } catch(err) {}
          onSendReplyMedia({kind: 'voice', bytes, mime: file.type || 'audio/ogg', duration, file_name: file.name});
        });
      }, {listenerSetter});

      // * resolve the chat open behind the popup once: it pre-fills the
      // * contact form (edit), targets section 2 and the icon picker
      const peerIdRaw = hotReloadGuard.appImManager.chat?.peerId;
      if(peerIdRaw !== undefined && peerIdRaw !== NULL_PEER_ID && +peerIdRaw !== LOCAL_SELF_USER_ID) {
        setOpenPeerId(+peerIdRaw);
        if(+peerIdRaw > 0) {
          managers.appUsersManager.getUser(+peerIdRaw as UserId).then((user) => {
            if(!middleware() || !user) return;
            const name = [user.first_name, user.last_name].filter(Boolean).join(' ');
            setOpenPeerName(name);
            setReplyTarget({kind: 'user', peerId: +peerIdRaw, name});

            // * prefill section 1 as an edit of this contact
            setEditingUserId(+user.id);
            contactFirstName.value = user.first_name || '';
            contactLastName.value = user.last_name || '';
            const split = splitPhone(user.phone);
            contactCountryCode.value = split.code;
            contactPhoneNumber.value = split.number;
            // * fix7 (D2/D3): prefill the username and show the
            // * stored presence tier (display only — the tier is
            // * applied on save solely when the row was touched)
            contactUsername.value = (user as any).username || '';
            const status = (user as any).status;
            if(status?._ === 'userStatusOnline') {
              setContactPresence('online');
            } else if(status?._ === 'userStatusOffline' && status.was_online) {
              const delta = Math.max(0, Math.floor(Date.now() / 1000) - status.was_online);
              if(delta < 60) {
                setContactPresence('justNow');
              } else if(delta < 3600) {
                setContactPresence('minutesAgo');
                contactPresenceAmount.value = String(Math.max(1, Math.round(delta / 60)));
              } else {
                setContactPresence('hoursAgo');
                contactPresenceAmount.value = String(Math.max(1, Math.round(delta / 3600)));
              }
            } else {
              setContactPresence('longAgo');
            }
            setContactPremium(!!user.pFlags.premium);
            contactAvatar.render({peerTitle: name});
          }, () => {});
        } else {
          const chatId = -+peerIdRaw;
          Promise.resolve(managers.appChatsManager.getChat(chatId as ChatId)).then((chat: any) => {
            if(!middleware() || !chat) return;
            setOpenPeerName(chat.title || '');
            setReplyTarget({kind: 'group', peerId: +peerIdRaw, name: chat.title || ''});
          }, () => {});
          managers.appMessagesManager.localModeGetGroupMembers(+peerIdRaw as PeerId).then((users) => {
            if(!middleware() || !users) return;
            const others = users.filter((user) => +user.id !== LOCAL_SELF_USER_ID);
            setGroupMembers(others);
            if(others.length) {
              setSelectedMember(+others[0].id);
            }
          }, () => {});
        }
      }

      managers.appUsersManager.getSelf().then((user) => {
        if(!middleware() || !user) return;
        myFirstName.value = user.first_name || '';
        myLastName.value = user.last_name || '';
        setMyPremium(!!user.pFlags.premium);
        setCurrentIcon((user as any).emoji_status?.document_id);
        const statusKind = (user.status as any)?._;
        setMyPresence(statusKind === 'userStatusOffline' ? 'offline' :
          statusKind === 'userStatusRecently' ? 'recently' : 'online');
        myOriginal = {
          firstName: user.first_name || '',
          lastName: user.last_name || '',
          premium: !!user.pFlags.premium
        };
      }, () => {});

      managers.appUsersManager.localModeGetBotToken().then((result) => {
        if(!middleware() || !result?.token) return;
        botTokenField.value = result.token;
      }, () => {});

      contactCountryCode.value = '+86';
      refreshIcons();
    });

    return (
      <>
        <PopupElement.Header>
          <PopupElement.CloseButton />
          <PopupElement.Title title="LocalMode.Assistant" />
        </PopupElement.Header>

        <div class="local-mode-section-title">{i18n('AddContactTitle')}</div>
        <div class="name-fields">
          <div
            class="local-mode-avatar-wrap"
            ref={(el) => attachClickEvent(el, () => {
              pickAvatarImage((photo, previewUrl) => {
                contactPhoto = photo;
                setContactPhotoPreview(previewUrl);
              });
            }, {listenerSetter})}
          >
            {contactAvatar.node}
            <Show when={contactPhotoPreview()}>
              <img class="local-mode-avatar-preview" src={contactPhotoPreview()} alt="" />
            </Show>
          </div>
          {contactFirstName.container}
          {contactLastName.container}
        </div>
        <div class="local-mode-phone-row">
          {contactCountryCode.container}
          {contactPhoneNumber.container}
        </div>
        {contactUsername.container}
        <div class="local-mode-sub-title">{i18n('LocalMode.Presence')}</div>
        <div class="local-mode-presence-row">
          <button
            class={`btn-primary ${contactPresence() === 'online' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`}
            onClick={() => pickContactPresence('online')}
          >{i18n('LocalMode.PresenceOnline')}</button>
          <button
            class={`btn-primary ${contactPresence() === 'justNow' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`}
            onClick={() => pickContactPresence('justNow')}
          >{i18n('LocalMode.PresenceJustNow')}</button>
          <button
            class={`btn-primary ${contactPresence() === 'minutesAgo' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`}
            onClick={() => pickContactPresence('minutesAgo')}
          >{i18n('LocalMode.PresenceMinutesAgo')}</button>
          <button
            class={`btn-primary ${contactPresence() === 'hoursAgo' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`}
            onClick={() => pickContactPresence('hoursAgo')}
          >{i18n('LocalMode.PresenceHoursAgo')}</button>
          <button
            class={`btn-primary ${contactPresence() === 'longAgo' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`}
            onClick={() => pickContactPresence('longAgo')}
          >{i18n('LocalMode.PresenceLongAgo')}</button>
        </div>
        <Show when={contactPresence() === 'minutesAgo' || contactPresence() === 'hoursAgo'}>
          {contactPresenceAmount.container}
        </Show>
        {/* the toggle control itself is pointer-events: none by design
            (.checkbox-field-toggle in _checkbox.scss) — it only ever
            receives clicks through a native Row, which renders as a
            <label> for checkbox rows and lets the whole row toggle the
            input (rowTsx.tsx). A bare div + span, as this was at first,
            leaves the switch mouse-dead. Same composition as the
            language tab / story settings. */}
        <RowTsx class="local-mode-toggle-row">
          <RowTsx.CheckboxFieldToggle>
            <CheckboxFieldTsx toggle signal={[contactPremium, setContactPremium]} />
          </RowTsx.CheckboxFieldToggle>
          <RowTsx.Title>{i18n('LocalMode.Premium')}</RowTsx.Title>
        </RowTsx>
        <button ref={createBtn} class="btn-primary btn-color-primary local-mode-action">{i18n('Add')}</button>

        <div class="local-mode-section-title">{i18n('LocalMode.ReplyAsPeer')}</div>
        <Show when={replyTarget().kind !== 'none'}>
          <div class="local-mode-reply-target">{openPeerName()}</div>
        </Show>
        <Show when={replyTarget().kind === 'group'}>
          <div class="local-mode-member-row">
            <For each={groupMembers()}>
              {(user) => (
                <button
                  class={`btn-primary ${selectedMember() === +user.id ? 'btn-color-primary' : 'btn-transparent'} local-mode-member-chip`}
                  onClick={() => setSelectedMember(+user.id)}
                >
                  {[user.first_name, user.last_name].filter(Boolean).join(' ')}
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={replyTarget().kind === 'none'}>
          <div class="local-mode-hint">{i18n('LocalMode.NoChatOpen')}</div>
        </Show>
        {replyInput.container}
        <div class="local-mode-reply-actions">
          <button
            ref={replyBtn}
            class="btn-primary btn-color-primary local-mode-action"
            disabled={replyTarget().kind === 'none'}
          >{i18n('LocalMode.ReplySend')}</button>
          <button ref={replyPhotoBtn} class="btn-primary btn-transparent local-mode-attach" disabled={replyTarget().kind === 'none'}>{i18n('LocalMode.AttachPhoto')}</button>
          <button ref={replyFileBtn} class="btn-primary btn-transparent local-mode-attach" disabled={replyTarget().kind === 'none'}>{i18n('LocalMode.AttachFile')}</button>
          <button ref={replyVoiceBtn} class="btn-primary btn-transparent local-mode-attach" disabled={replyTarget().kind === 'none'}>{i18n('LocalMode.AttachVoice')}</button>
        </div>

        <div class="local-mode-section-title">{i18n('Profile')}</div>
        <div class="name-fields">
          <div
            class="local-mode-avatar-wrap"
            ref={(el) => attachClickEvent(el, () => {
              pickAvatarImage((photo, previewUrl) => {
                myPhoto = photo;
                setMyPhotoPreview(previewUrl);
              });
            }, {listenerSetter})}
          >
            {myAvatar.node}
            <Show when={myPhotoPreview()}>
              <img class="local-mode-avatar-preview" src={myPhotoPreview()} alt="" />
            </Show>
          </div>
          {myFirstName.container}
          {myLastName.container}
        </div>
        <RowTsx class="local-mode-toggle-row">
          <RowTsx.CheckboxFieldToggle>
            <CheckboxFieldTsx toggle signal={[myPremium, setMyPremium]} />
          </RowTsx.CheckboxFieldToggle>
          <RowTsx.Title>{i18n('LocalMode.Premium')}</RowTsx.Title>
        </RowTsx>
        <button ref={saveBtn} class="btn-primary btn-color-primary local-mode-action">{i18n('Save')}</button>
        <div class="local-mode-sub-title">{i18n('LocalMode.Presence')}</div>
        <div class="local-mode-presence-row">
          <button
            class={`btn-primary ${myPresence() === 'online' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`}
            onClick={() => onSetPresence('online')}
          >{i18n('LocalMode.PresenceOnline')}</button>
          <button
            class={`btn-primary ${myPresence() === 'offline' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`}
            onClick={() => onSetPresence('offline')}
          >{i18n('LocalMode.PresenceOffline')}</button>
          <button
            class={`btn-primary ${myPresence() === 'recently' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`}
            onClick={() => onSetPresence('recently')}
          >{i18n('LocalMode.PresenceRecently')}</button>
        </div>

        <div class="local-mode-section-title">{i18n('LocalMode.StatusIcon')}</div>
        {botTokenField.container}
        <div class="local-mode-hint">{i18n('LocalMode.BotTokenHint')}</div>
        <button ref={tokenSaveBtn} class="btn-primary btn-transparent local-mode-action">{i18n('Save')}</button>
        {packLinkField.container}
        <button ref={packImportBtn} class="btn-primary btn-color-primary local-mode-action">{i18n('LocalMode.PackImport')}</button>
        <button ref={packImportFolderBtn} class="btn-primary btn-transparent local-mode-action">{i18n('LocalMode.PackImportFolder')}</button>
        <div class="local-mode-icon-target-row">
          <button
            class={`btn-primary ${iconTarget() === 'self' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`}
            onClick={() => setIconTarget('self')}
          >{i18n('LocalMode.Myself')}</button>
          <button
            class={`btn-primary ${iconTarget() === 'peer' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`}
            disabled={openPeerId() <= 0}
            onClick={() => setIconTarget('peer')}
          >{openPeerName() || i18n('LocalMode.ReplyAsPeer')}</button>
        </div>
        <div class="local-mode-icon-grid">
          <button class="local-mode-icon-cell local-mode-icon-clear" onClick={() => onPickIcon(undefined)}>
            {i18n('LocalMode.ClearIcon')}
          </button>
          <For each={icons()}>
            {(icon) => (
              <button
                class={`local-mode-icon-cell ${currentIcon() === icon.document_id && iconTarget() === 'self' ? 'is-current' : ''}`}
                title={icon.alt}
                onClick={() => onPickIcon(icon.document_id)}
              >
                {icon.alt}
              </button>
            )}
          </For>
        </div>

        <div class="local-mode-section-title">{i18n('LocalMode.PostStory')}</div>
        <button ref={storyBtn} class="btn-primary btn-color-primary local-mode-action">{i18n('LocalMode.PostStory')}</button>
      </>
    );
  }

  createPopup(() => (
    <PopupElement
      class="popup-create-contact popup-local-assistant"
      closable={false}
      old
    >
      <Inner />
    </PopupElement>
  ));
}
