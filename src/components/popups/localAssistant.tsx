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
 * Three sections:
 * 1. New contact, the full version the native popup cannot do: name,
 *    phone (optional), a Premium toggle and a picked avatar are applied
 *    in one localMode.createContact call; the chat with the new contact
 *    opens right away so the result is on screen, not just in a list.
 * 2. Reply as the other side: speaks into the private chat that is open
 *    behind the popup, with the peer as the author (localMode.
 *    injectPeerMessage). Group chats are not supported (the member list
 *    is not readable UI-side without messages.getFullChat) and say so.
 * 3. My profile: name, Premium toggle and avatar for self, saved through
 *    the native updateProfile path plus the localMode wrappers; the
 *    seed slot's display fields are kept in step (seed.ts).
 *
 * Avatar images are prepared here, not in the data layer: the picked
 * file is center-cropped to a square and re-encoded as JPEG at most
 * 512x512 — the local upload.getFile serves an avatar in a single
 * 512KB part (phase-2A report §4.5), and a 512x512 JPEG stays far below
 * that; the loop still halves the edge until the body fits.
 */

import PopupElement, {createPopup, PopupContext} from '@components/popups/indexTsx';
import {createSignal, onCleanup, onMount, Show, untrack, useContext} from 'solid-js';
import InputField from '@components/inputField';
import {avatarNew} from '@components/avatarNew';
import CheckboxFieldTsx from '@components/checkboxFieldTsx';
import RowTsx from '@components/rowTsx';
import {attachClickEvent} from '@helpers/dom/clickEvent';
import {toastNew} from '@components/toast';
import {i18n} from '@lib/langPack';
import ListenerSetter from '@helpers/listenerSetter';
import rootScope from '@lib/rootScope';
import {hotReloadGuard} from '@lib/solidjs/hotReloadGuardProvider';
import {NULL_PEER_ID} from '@appManagers/constants';
import {LOCAL_SELF_USER_ID} from '@lib/localMode/constants';
import {updateLocalSeedSlot} from '@lib/localMode/seed';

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
  input.addEventListener('change', async() => {
    const file = input.files?.[0];
    if(!file) return;

    try {
      const photo = await fileToAvatarJpeg(file);
      onPicked(photo, URL.createObjectURL(new Blob([photo.bytes], {type: photo.mime})));
    } catch(err) {}
  });
  input.click();
}

export default function showLocalAssistantPopup(): void {
  function Inner() {
    const context = useContext(PopupContext);
    const middleware = untrack(() => context.middlewareHelper).get();
    const managers = untrack(() => context.managers);
    const listenerSetter = new ListenerSetter();

    // * ---------- section 1: new contact (full version) ----------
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

    const contactPhone = new InputField({
      label: 'LocalMode.Phone',
      name: 'local-mode-contact-phone',
      maxLength: 32
    });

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
        const user = await managers.appUsersManager.localModeCreateContact({
          firstName: contactFirstName.value.trim(),
          lastName: contactLastName.value.trim() || undefined,
          phone: contactPhone.value.trim() || undefined,
          premium: contactPremium(),
          photo: contactPhoto
        });

        toastNew({langPackKey: 'LocalMode.ContactCreated'});
        context.hide();
        // * show the result: open the chat with the new contact right away
        hotReloadGuard.appImManager.setPeer({peerId: user.id.toPeerId()});
      } catch(err) {
        createBtn.disabled = false;
      }
    };

    // * ---------- section 2: reply as the other side ----------
    const replyInput = new InputField({
      label: 'LocalMode.ReplyMessage',
      name: 'local-mode-reply',
      maxLength: 4096
    });

    type ReplyTarget =
      | {kind: 'user', peerId: number, name: string}
      | {kind: 'group'}
      | {kind: 'none'};
    const [replyTarget, setReplyTarget] = createSignal<ReplyTarget>({kind: 'none'});
    let replyBtn!: HTMLButtonElement;

    const onSendReply = async() => {
      const target = replyTarget();
      const text = replyInput.value.trim();
      if(target.kind !== 'user' || !text) return;

      replyBtn.disabled = true;
      try {
        await managers.appMessagesManager.localModeInjectPeerMessage({
          peerId: target.peerId as PeerId,
          text
        });
        replyInput.value = '';
      } catch(err) {}
      replyBtn.disabled = false;
      replyInput.input.focus();
    };

    listenerSetter.add(replyInput.input)('keydown', (e: KeyboardEvent) => {
      if(e.key === 'Enter') {
        e.preventDefault();
        onSendReply();
      }
    });

    // * ---------- section 3: my profile ----------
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

    onCleanup(() => {
      listenerSetter.removeAll();
    });

    onMount(() => {
      attachClickEvent(createBtn, onCreateContact, {listenerSetter});
      attachClickEvent(replyBtn, onSendReply, {listenerSetter});
      attachClickEvent(saveBtn, onSaveProfile, {listenerSetter});

      // * the reply target is the chat open behind the popup, read once
      // * when the assistant opens
      const openPeerId = hotReloadGuard.appImManager.chat?.peerId;
      if(openPeerId !== undefined && openPeerId !== NULL_PEER_ID && +openPeerId !== LOCAL_SELF_USER_ID) {
        if(+openPeerId > 0) {
          managers.appUsersManager.getUser(+openPeerId as UserId).then((user) => {
            if(!middleware() || !user) return;
            setReplyTarget({
              kind: 'user',
              peerId: +openPeerId,
              name: [user.first_name, user.last_name].filter(Boolean).join(' ')
            });
          }, () => {});
        } else {
          setReplyTarget({kind: 'group'});
        }
      }

      managers.appUsersManager.getSelf().then((user) => {
        if(!middleware() || !user) return;
        myFirstName.value = user.first_name || '';
        myLastName.value = user.last_name || '';
        setMyPremium(!!user.pFlags.premium);
        myOriginal = {
          firstName: user.first_name || '',
          lastName: user.last_name || '',
          premium: !!user.pFlags.premium
        };
      }, () => {});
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
        {contactPhone.container}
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
        <Show when={replyTarget().kind === 'user'}>
          <div class="local-mode-reply-target">{(replyTarget() as {name: string}).name}</div>
        </Show>
        <Show when={replyTarget().kind === 'group'}>
          <div class="local-mode-hint">{i18n('LocalMode.GroupReplyUnsupported')}</div>
        </Show>
        <Show when={replyTarget().kind === 'none'}>
          <div class="local-mode-hint">{i18n('LocalMode.NoChatOpen')}</div>
        </Show>
        {replyInput.container}
        <button
          ref={replyBtn}
          class="btn-primary btn-color-primary local-mode-action"
          disabled={replyTarget().kind !== 'user'}
        >{i18n('LocalMode.ReplySend')}</button>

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
