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
 * 1. New contact: name, phone split into country code + number
 *   (phase 3), username, presence tier, a Premium toggle and a
 *   picked avatar, applied in one localMode.createContact call.
 *   fix10 (A1/A2): this form ONLY creates — it is never prefilled
 *   with an existing contact and never edits one (the phase-3
 *   upsert prefill silently rewrote the previously added contact;
 *   the rule is revoked). Editing a contact lives on the profile
 *   card's pencil (localMode.updateContact).
 * 2. Speak as the other side: into the chat open behind the popup.
 *   Private chats speak as the peer; group chats pick a member first
 *   (phase 3). Text plus photo / file / voice attachments, all through
 *   localMode.injectPeerMessage with a media descriptor.
 * 3. My profile: name, phone (country code + number), username,
 *   Premium toggle, avatar — plus (fix10, A4) my presence as
 *   online / N-minutes-ago, saved through localMode.setUserStatus;
 *   phone and username go through localMode.updateContact.
 * 4. Status icons & packs: fix10 (A5) removed the in-app Bot-token
 *   parsing entirely (parsing lives in the web packtool now). What
 *   remains is offline import — from a folder, from a zip, or a
 *   single loose file — and the icon sets as MENUS: the official
 *   built-ins as one menu, one menu per imported pack, one for the
 *   single files. A menu opens to its icons; right-clicking a menu
 *   deletes that pack (official excluded). Picking an icon applies
 *   it to myself or to the contact whose chat is open.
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
import confirmationPopup from '@components/confirmationPopup';
import {createSignal, For, onCleanup, onMount, Show, untrack, useContext} from 'solid-js';
import {makeMediaSize} from '@helpers/mediaSize';
import wrapCustomEmoji from '@components/wrappers/customEmoji';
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
import {assertPackFolderPicked, buildPackImportFromFolder, buildPackImportFromZipBytes} from '@lib/localMode/packFolder';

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
 * file with its bare name.
 * fix9: the callback now fires even when the dialog hands back ZERO
 * files — the old `if(files.length)` guard swallowed that case whole
 * (no toast, no error, the import simply never happened, which is
 * exactly what the user hit on his machine). The handler decides
 * what an empty pick means (assertPackFolderPicked). */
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
    onPicked(files);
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

        // * fix10 (A1): no userId is ever passed — creation is
        // * always a brand-new contact, even when the phone number
        // * matches an existing one
        const user = await managers.appUsersManager.localModeCreateContact({
          firstName: contactFirstName.value.trim(),
          lastName: contactLastName.value.trim() || undefined,
          phone,
          username: contactUsername.value.trim(),
          premium: contactPremium(),
          photo: contactPhoto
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

    // * fix10 (A4): my phone (country code + number, the same split
    // * as the contact form) and my username join the profile section
    const myCountryCode = new InputField({
      label: 'LocalMode.CountryCode',
      name: 'local-mode-my-country-code',
      maxLength: 6
    });
    myCountryCode.container.classList.add('local-mode-phone-code');

    const myPhoneNumber = new InputField({
      label: 'LocalMode.PhoneNumber',
      name: 'local-mode-my-phone-number',
      maxLength: 24
    });
    myPhoneNumber.container.classList.add('local-mode-phone-number');

    const myUsername = new InputField({
      label: 'LocalMode.Username',
      name: 'local-mode-my-username',
      maxLength: 32
    });

    const [myPremium, setMyPremium] = createSignal(true);
    const [myPhotoPreview, setMyPhotoPreview] = createSignal<string>();
    // * fix10 (A4): my presence is online / N-minutes-ago — the same
    // * buildUserStatus construction the contact tiers use, so the
    // * topbar and profile render it identically
    const [myPresence, setMyPresence] = createSignal<'online' | 'minutesAgo'>('online');
    const myPresenceAmount = new InputField({
      label: 'LocalMode.Presence',
      name: 'local-mode-my-presence-amount',
      maxLength: 4
    });
    myPresenceAmount.container.classList.add('local-mode-presence-amount');
    let myPhoto: PickedPhoto | undefined;
    let myOriginal: {firstName: string, lastName: string, premium: boolean, phone: string, username: string} | undefined;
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

        // * fix10 (A4): phone + username ride the in-place editor —
        // * only when they actually changed, and an emptied field
        // * clears the stored value
        const myNumber = myPhoneNumber.value.replace(/[\s-]/g, '');
        const myCodeRaw = myCountryCode.value.trim() || '+86';
        const myCode = myCodeRaw.startsWith('+') ? myCodeRaw : '+' + myCodeRaw.replace(/\D/g, '');
        const phone = myNumber ? myCode + myNumber : '';
        const username = myUsername.value.trim().replace(/^@+/, '');
        if(phone !== myOriginal.phone || username !== myOriginal.username) {
          await managers.appUsersManager.localModeUpdateContact({
            userId: LOCAL_SELF_USER_ID as UserId,
            phone,
            username
          });
          myOriginal = {...myOriginal, phone, username};
        }

        let photoChanged = false;
        if(myPhoto) {
          await managers.appUsersManager.localModeSetPeerPhoto(rootScope.myId, myPhoto);
          myPhoto = undefined;
          photoChanged = true;
        }

        // * fix11 (A4): apply the presence selection with the minutes
        // * input's value AS IT STANDS NOW. The prefill derived the
        // * amount from the stored absolute was_online, so re-applying
        // * an untouched selection keeps the same absolute time; an
        // * edited number lands exactly (15 -> ~900s). 0 minutes is
        // * "just now".
        {
          const kind = myPresence();
          const amount = Math.max(0, Math.floor(Number(myPresenceAmount.value) || 0));
          await managers.appUsersManager.localModeSetUserStatus(LOCAL_SELF_USER_ID as UserId, kind, amount);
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
        myOriginal = {firstName, lastName, premium, phone: myOriginal.phone, username: myOriginal.username};
        toastNew({langPackKey: 'LocalMode.SavedToast'});
      } catch(err) {}
      saveBtn.disabled = false;
    };

    // * fix11 (A4): the chips only SELECT the tier now. fix10 applied
    // * the status the moment a chip was clicked, snapshotting the
    // * minutes input at click time (still its default), so editing
    // * the number afterwards and pressing Save never changed the
    // * stored was_online (twtest15: input showed 15, stored delta
    // * stayed ~64s). The save button applies the presence — reading
    // * the input's CURRENT value — see onSaveProfile.
    const onSetPresence = (kind: 'online' | 'minutesAgo') => {
      setMyPresence(kind);
    };

    // * ---------- section 4: status icons & pack import ----------
    // * fix10 (A5): the in-app Bot-token parsing is REMOVED (token
    // * field, link field and the online import are gone — parsing
    // * lives in the web packtool). Import is offline only: folder,
    // * zip, or a single loose file. The icon list is a menu of
    // * sets; a set's icons show only when its menu is opened.
    type IconSetGroup = {
      name: string,
      title: string,
      kind: 'stickers' | 'emoji',
      builtin: boolean,
      icons: {document_id: number, alt: string, file_name?: string}[]
    };
    const [iconSets, setIconSets] = createSignal<IconSetGroup[]>([]);
        // * fix12 (item E): an imported set's cells render the document
    // * itself through the custom-emoji media pipeline (a webm plays,
    // * a tgs animates, a webp shows its real artwork) — the old
    // * text-only cell showed the alt character in the system emoji
    // * font, which for an imported pack is not the artwork at all
    // * (twtest16 E: the grid never loaded a single document). The
    // * official (builtin) sets keep their text cells untouched:
    // * their glyphs ARE the standard emoji, and there are hundreds
    // * of them.
    const IconCellMedia = (props: {documentId: number}) => {
      let host!: HTMLSpanElement;
      onMount(() => {
        host.append(wrapCustomEmoji({
          docIds: [props.documentId as DocId],
          middleware,
          customEmojiSize: makeMediaSize(32, 32)
        }));
      });
      return <span class="local-mode-icon-media" ref={host}></span>;
    };
    const [expandedSet, setExpandedSet] = createSignal<string | undefined>(undefined);
    const [iconTarget, setIconTarget] = createSignal<'self' | 'peer'>('self');
    const [currentIcon, setCurrentIcon] = createSignal<number | undefined>(undefined);
    let packImportFolderBtn!: HTMLButtonElement;
    let packImportZipBtn!: HTMLButtonElement;
    let packImportSingleBtn!: HTMLButtonElement;

    const refreshIcons = async() => {
      const list = await managers.appUsersManager.localModeListEmojiIconSets().catch(() => []);
      if(middleware()) {
        setIconSets(list || []);
      }
    };

    // * fix10 (A5): right-click on a set menu deletes the whole
    // * pack (the data layer removes its documents, files and any
    // * emoji_status pointing at them). The official menu refuses.
    const onDeleteIconSet = async(group: IconSetGroup) => {
      if(group.builtin) {
        toastNew({langPackKey: 'LocalMode.OfficialNotDeletable'});
        return;
      }
      try {
        await confirmationPopup({
          titleLangKey: 'LocalMode.DeletePack',
          descriptionLangKey: 'LocalMode.DeletePackDesc',
          button: {langKey: 'Delete', isDanger: true}
        });
      } catch(err) {
        return;
      }
      try {
        await managers.appUsersManager.localModeDeleteEmojiIconSet(group.name);
        if(expandedSet() === group.name) {
          setExpandedSet(undefined);
        }
        const self = await managers.appUsersManager.getSelf().catch(() => undefined);
        if(self && middleware()) {
          setCurrentIcon((self as any).emoji_status?.document_id);
        }
        toastNew({langPackKey: 'LocalMode.PackDeleted'});
        await refreshIcons();
      } catch(err) {
        toast(String((err as Error)?.message || err));
      }
    };

    // * fix6: offline pack import — the payload is assembled from a
    // * local pack folder (manifest.json + sticker files) by the
    // * shared buildPackImportFromFolder and handed to the
    // * localModeImportPack storage path. Validation errors carry
    // * Chinese messages and are toasted verbatim.
    const onImportPackFolder = () => {
      pickPackFolder(async(files) => {
        packImportFolderBtn.disabled = true;
        try {
          // * fix9: an empty pick (the directory dialog handed back
          // * no files) is an explicit error now, not silence
          assertPackFolderPicked(files);
          const payload = await buildPackImportFromFolder(files.map((file) => ({
            name: file.name,
            getBytes: () => file.arrayBuffer()
          })));
          const imported = await managers.appUsersManager.localModeImportPack(payload);
          // * fix9: the success toast names the pack and the count —
          // * the generic 'Pack imported' langPackKey left the user
          // * unable to tell whether anything actually landed
          toast(`已导入「${imported.title || payload.title}」，共 ${imported.count} 个图标`);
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

        // * fix9: zip-pack import — the packtool download IS a zip, and
    // * the single-file picker (pickAnyFile, the same one stories and
    // * reply media use) is a proven path on the user's machine,
    // * while the webkitdirectory folder dialog is not. The zip is
    // * unpacked in memory by buildPackImportFromZipBytes and lands
    // * through the SAME localModeImportPack storage path, with the
    // * same named-count success toast as the folder entry.
    const onImportPackZip = () => {
      pickAnyFile('.zip', async(file) => {
        packImportZipBtn.disabled = true;
        try {
          const payload = await buildPackImportFromZipBytes(new Uint8Array(await file.arrayBuffer()));
          const imported = await managers.appUsersManager.localModeImportPack(payload);
          toast(`已导入「${imported.title || payload.title}」，共 ${imported.count} 个图标`);
          await refreshIcons();
        } catch(err) {
          toast(String((err as Error)?.message || err));
        }
        packImportZipBtn.disabled = false;
      });
    };

    // * fix10 (A5): single-file import — one loose sticker / emoji
    // * file with no manifest joins the 「单个文件」 set through
    // * localModeImportSingleIcon; importing the same file again is
    // * reported as already-there instead of duplicating the icon.
    // * The mime comes from the extension (a .tgs picked on Windows
    // * reports an empty File.type), and image dimensions are probed
    // * for the static formats so the document gets a real size.
    const onImportSingleIcon = () => {
      pickAnyFile('.tgs,.webm,.webp,.png,.mp4', async(file) => {
        packImportSingleBtn.disabled = true;
        try {
          const bytes = await file.arrayBuffer();
          const ext = file.name.split('.').pop()?.toLowerCase();
          const mime = ext === 'tgs' ? 'application/x-tgsticker' :
            ext === 'webm' ? 'video/webm' :
            ext === 'mp4' ? 'video/mp4' :
            ext === 'png' ? 'image/png' : 'image/webp';
          let width: number | undefined, height: number | undefined;
          if(mime.startsWith('image/')) {
            try {
              const bitmap = await createImageBitmap(file);
              width = bitmap.width;
              height = bitmap.height;
            } catch(err) {}
          }
          const result = await managers.appUsersManager.localModeImportSingleIcon({
            bytes,
            mime,
            fileName: file.name,
            width,
            height
          });
          toast(result.added ?
            `已导入「单个文件」，共 ${result.count} 个图标` :
            '这个文件已经在「单个文件」里了');
          setExpandedSet('LocalSingleFiles');
          await refreshIcons();
        } catch(err) {
          toast(String((err as Error)?.message || err));
        }
        packImportSingleBtn.disabled = false;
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

    // * ---------- section 6: danger zone — factory reset (fix11 G) ----------
    let resetBtn!: HTMLButtonElement;
    const onResetAll = async() => {
      try {
        await confirmationPopup({
          titleLangKey: 'LocalMode.ResetAll',
          descriptionLangKey: 'LocalMode.ResetAllDesc',
          button: {langKey: 'LocalMode.ResetAllConfirm', isDanger: true}
        });
      } catch(err) {
        return;
      }
      resetBtn.disabled = true;
      try {
        // * the fact source first (worker side): every store cleared,
        // * the seed rebuilt — see localMode.resetAll
        await managers.appUsersManager.localModeResetAll();
      } catch(err) {}
      // * page side: the frontend cache db and the localStorage
      // * slots. The cache db's delete can block on connections the
      // * app itself holds open — race it with a timeout instead of
      // * hanging the reset; a surviving cache is harmless because
      // * every list is re-driven from the (now empty) fact source.
      try {
        await Promise.race([
          new Promise<void>((resolve) => {
            const req = indexedDB.deleteDatabase('tweb-account-1');
            req.onsuccess = () => resolve();
            req.onerror = () => resolve();
            req.onblocked = () => resolve();
          }),
          new Promise<void>((resolve) => setTimeout(resolve, 1500))
        ]);
      } catch(err) {}
      try {
        localStorage.clear();
      } catch(err) {}
      location.reload();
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
      attachClickEvent(packImportFolderBtn, onImportPackFolder, {listenerSetter});
      attachClickEvent(packImportZipBtn, onImportPackZip, {listenerSetter});
      attachClickEvent(packImportSingleBtn, onImportSingleIcon, {listenerSetter});
      attachClickEvent(storyBtn, onPostStory, {listenerSetter});
      attachClickEvent(resetBtn, onResetAll, {listenerSetter});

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

      // * resolve the chat open behind the popup once: it targets
      // * section 2 and the icon picker. fix10 (A1/A2): it no longer
      // * pre-fills section 1 — the create form always starts blank
      // * and always creates, whatever chat is open behind the popup
      const peerIdRaw = hotReloadGuard.appImManager.chat?.peerId;
      if(peerIdRaw !== undefined && peerIdRaw !== NULL_PEER_ID && +peerIdRaw !== LOCAL_SELF_USER_ID) {
        setOpenPeerId(+peerIdRaw);
        if(+peerIdRaw > 0) {
          managers.appUsersManager.getUser(+peerIdRaw as UserId).then((user) => {
            if(!middleware() || !user) return;
            const name = [user.first_name, user.last_name].filter(Boolean).join(' ');
            setOpenPeerName(name);
            setReplyTarget({kind: 'user', peerId: +peerIdRaw, name});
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
        // * fix10 (A4): prefill my phone / username, and show the
        // * stored presence in the online / minutes-ago shape
        const mySplit = splitPhone((user as any).phone);
        myCountryCode.value = mySplit.code;
        myPhoneNumber.value = mySplit.number;
        myUsername.value = (user as any).username || '';
        const status = (user as any).status;
        if(status?._ === 'userStatusOffline' && status.was_online) {
          setMyPresence('minutesAgo');
          const delta = Math.max(0, Math.floor(Date.now() / 1000) - status.was_online);
          myPresenceAmount.value = String(Math.max(1, Math.round(delta / 60)));
        } else if(status?._ === 'userStatusOnline') {
          setMyPresence('online');
        } else {
          setMyPresence('minutesAgo');
        }
        myOriginal = {
          firstName: user.first_name || '',
          lastName: user.last_name || '',
          premium: !!user.pFlags.premium,
          phone: (user as any).phone || '',
          username: (user as any).username || ''
        };
      }, () => {});

      contactCountryCode.value = '+86';
      myCountryCode.value = '+86';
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
        <div class="local-mode-phone-row">
          {myCountryCode.container}
          {myPhoneNumber.container}
        </div>
        {myUsername.container}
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
            class={`btn-primary ${myPresence() === 'minutesAgo' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`}
            onClick={() => onSetPresence('minutesAgo')}
          >{i18n('LocalMode.PresenceMinutesAgo')}</button>
        </div>

        <Show when={myPresence() === 'minutesAgo'}>
          {myPresenceAmount.container}
        </Show>

        <div class="local-mode-section-title">{i18n('LocalMode.StatusIcon')}</div>
        <button ref={packImportFolderBtn} class="btn-primary btn-transparent local-mode-action">{i18n('LocalMode.PackImportFolder')}</button>
        <button ref={packImportZipBtn} class="btn-primary btn-transparent local-mode-action">{i18n('LocalMode.PackImportZip')}</button>
        <button ref={packImportSingleBtn} class="btn-primary btn-transparent local-mode-action">{i18n('LocalMode.PackImportSingle')}</button>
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
        <button class="local-mode-icon-cell local-mode-icon-clear" onClick={() => onPickIcon(undefined)}>
          {i18n('LocalMode.ClearIcon')}
        </button>
        <div class="local-mode-icon-sets">
          <For each={iconSets()}>
            {(group) => (
              <div class="local-mode-icon-set">
                <button
                  class="btn-primary btn-transparent local-mode-icon-set-header"
                  onClick={() => setExpandedSet(expandedSet() === group.name ? undefined : group.name)}
                  onContextMenu={(e: MouseEvent) => {
                    e.preventDefault();
                    onDeleteIconSet(group);
                  }}
                >
                  {group.title}（{group.icons.length}）
                </button>
                <Show when={expandedSet() === group.name}>
                  <div class="local-mode-icon-grid">
                    <For each={group.icons}>
                      {(icon) => (
                        <button
                          class={`local-mode-icon-cell ${currentIcon() === icon.document_id && iconTarget() === 'self' ? 'is-current' : ''}`}
                          title={icon.alt || icon.file_name || ''}
                          data-document-id={icon.document_id}
                          onClick={() => onPickIcon(icon.document_id)}
                        >
                          {group.builtin ?
                            (icon.alt || icon.file_name || '⭐') :
                            <IconCellMedia documentId={icon.document_id} />}
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            )}
          </For>
        </div>

        <div class="local-mode-section-title">{i18n('LocalMode.PostStory')}</div>
        <button ref={storyBtn} class="btn-primary btn-color-primary local-mode-action">{i18n('LocalMode.PostStory')}</button>

        <div class="local-mode-section-title">{i18n('LocalMode.ResetAll')}</div>
        <button ref={resetBtn} class="btn-primary local-mode-action local-mode-danger">{i18n('LocalMode.ResetAll')}</button>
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
