import {Component, createSignal, Show, type Signal} from 'solid-js';
import InputField from '@components/inputField';
import EditPeer from '@components/editPeer';
import CheckboxFieldTsx from '@components/checkboxFieldTsx';
import Button from '@components/button';
import PeerTitle from '@components/peerTitle';
import Row from '@components/rowTsx';
import rootScope from '@lib/rootScope';
import confirmDeleteContacts from '@components/popups/deleteContacts';
import noop from '@helpers/noop';
import {i18n} from '@lib/langPack';
import {attachClickEvent} from '@helpers/dom/clickEvent';
import toggleDisability from '@helpers/dom/toggleDisability';
import {renderComponent} from '@helpers/solid/renderComponent';
import getPeerId from '@appManagers/utils/peers/getPeerId';
import formatUserPhone from '@components/wrappers/formatUserPhone';
import Section from '@components/section';
import {wrapSolidComponent} from '@helpers/solid/wrapSolidComponent';
import wrapPeerTitle from '@components/wrappers/peerTitle';
import {InputFieldEmoji} from '@components/inputFieldEmoji';
import {toastNew} from '@components/toast';
import showBirthdayPopup, {suggestUserBirthday} from '@components/popups/birthday';
import {pickAvatarAndUpload} from '@components/avatarEdit';
import confirmationPopup from '@components/confirmationPopup';
import {useSuperTab} from '@components/solidJsTabs/superTabProvider';
import {usePromiseCollector} from '@components/solidJsTabs/promiseCollector';
import type {AppEditContactTab} from '@components/solidJsTabs/tabs';
// * Local mode (PC offline build, fix10 A3): the pencil on a local
// * contact's profile card lands here — the tab grows the fields the
// * native editor lacks (phone, username, presence tier, Premium)
// * and saves them through the localMode wrappers instead of
// * addContact. Inert on a real account.
import {isLocalMode} from '@lib/localMode/seed';
import {isLocalUserId} from '@lib/localMode/constants';

const EditContact: Component = () => {
  const [tab] = useSuperTab<typeof AppEditContactTab>();
  const promiseCollector = usePromiseCollector();
  const peerId = tab.payload;

  promiseCollector.collect((async() => {
    const userId = peerId.toUserId();
    tab.container.classList.add('edit-peer-container', 'edit-contact-container');
    const [isContact, privacy] = await Promise.all([
      tab.managers.appUsersManager.isContact(userId),
      tab.managers.appPrivacyManager.getPrivacy('inputPrivacyKeyPhoneNumber')
    ]);
    const isNew = !isContact;
    tab.title.replaceChildren(i18n(isNew ? 'AddContactTitle' : 'Edit'));

    let nameInputField: InputField;
    let lastNameInputField: InputField;
    let noteInputField: InputFieldEmoji;
    let editPeer: EditPeer;
    let sharePhoneSignal: Signal<boolean>;

    let canSuggestBirthday = false;

    // Tracks the personal/suggest photo section so it can be re-rendered in place
    // after the personal photo is set/suggested/reset.
    let photoSectionContainer: HTMLElement | undefined;

    // Built as a function (not inline) so it can be re-rendered in place after the
    // personal photo is set/reset — e.g. dropping the "Reset" button + flipping
    // "Update Photo" back to "Set Photo" once the custom photo is removed.
    async function buildPhotoSection(): Promise<HTMLElement> {
      const [user, fullUser] = await Promise.all([
        tab.managers.appUsersManager.getUser(userId),
        tab.managers.appProfileManager.getProfile(userId)
      ]);
      const hasPersonal = !!fullUser?.personal_photo;
      const firstName = user.first_name || '';

      const btnSetPhoto = Button('btn-primary btn-transparent', {
        icon: 'cameraadd',
        text: hasPersonal ? 'UserInfo.UpdatePhotoFor' : 'UserInfo.SetPhotoFor',
        textArgs: [firstName]
      });
      attachClickEvent(btnSetPhoto, () => {
        pickAvatarAndUpload({
          managers: tab.managers,
          mode: {userId},
          onUploaded: () => {
            toastNew({langPackKey: 'UserInfo.PhotoSetToast', langPackArguments: [firstName]});
            refreshPhotoSection();
          }
        });
      }, {listenerSetter: tab.listenerSetter});

      const btnSuggestPhoto = Button('btn-primary btn-transparent', {
        icon: 'edit',
        text: 'UserInfo.SuggestPhotoFor',
        textArgs: [firstName]
      });
      attachClickEvent(btnSuggestPhoto, () => {
        pickAvatarAndUpload({
          managers: tab.managers,
          mode: {userId, suggest: true},
          onUploaded: () => {
            toastNew({langPackKey: 'UserInfo.PhotoSuggestedToast', langPackArguments: [firstName]});
            refreshPhotoSection();
          }
        });
      }, {listenerSetter: tab.listenerSetter});

      let btnResetPhoto: HTMLElement;
      if(hasPersonal) {
        btnResetPhoto = Button('btn-primary btn-transparent danger', {
          icon: 'delete',
          text: 'UserInfo.RemovePersonalPhoto'
        });
        attachClickEvent(btnResetPhoto, async() => {
          try {
            await confirmationPopup({
              titleLangKey: 'UserInfo.ResetCustomPhoto',
              descriptionLangKey: 'UserInfo.ResetCustomPhotoDescription',
              button: {langKey: 'Reset', isDanger: true}
            });
          } catch{ return; }
          await tab.managers.appProfileManager.uploadContactProfilePhoto({userId, save: true});
          toastNew({langPackKey: 'UserInfo.PhotoResetToast'});
          refreshPhotoSection();
        }, {listenerSetter: tab.listenerSetter});
      }

      return wrapSolidComponent(() => (
        <Section caption="UserInfo.CustomPhotoHelp">
          {btnSetPhoto}
          {btnSuggestPhoto}
          {btnResetPhoto}
        </Section>
      ), tab.middlewareHelper.get());
    }

    async function refreshPhotoSection() {
      const old = photoSectionContainer;
      if(!old?.isConnected) return;
      // Force-refetch the full user before rebuilding: right after a set/suggest/reset
      // the cached full user is stale (re-populated by the updateUser local update with
      // the old personal_photo), so getProfile() alone would keep the wrong Set/Update
      // label + Reset-button visibility. refreshFullPeer drops the cache + refetches.
      await tab.managers.appProfileManager.refreshFullPeer(peerId);
      if(!old.isConnected) return; // tab closed while the fresh profile loaded
      const fresh = await buildPhotoSection();
      if(!old.isConnected) return;
      old.replaceWith(fresh);
      photoSectionContainer = fresh;
    }

    {
      const inputFields: InputField[] = [];
      let rowsContainer: HTMLElement;

      const inputWrapper = document.createElement('div');
      inputWrapper.classList.add('input-wrapper');

      nameInputField = new InputField({
        label: 'FirstName',
        name: 'contact-name',
        maxLength: 70,
        required: true
      });
      lastNameInputField = new InputField({
        label: 'LastName',
        name: 'contact-lastname',
        maxLength: 70
      });

      if(userId) {
        const user = await tab.managers.appUsersManager.getUser(userId);

        if(isNew) {
          nameInputField.setDraftValue(user.first_name);
          lastNameInputField.setDraftValue(user.last_name);
        } else {
          nameInputField.setOriginalValue(user.first_name);
          lastNameInputField.setOriginalValue(user.last_name);
        }
      }

      inputWrapper.append(nameInputField.container, lastNameInputField.container);
      inputFields.push(nameInputField, lastNameInputField);

      if(userId) {
        // getProfile (not getCachedFullUser): resetting a personal photo deletes
        // the cached full user, so a cached lookup here returns undefined and
        // crashes on reopen ("Cannot read properties of undefined (reading 'note')").
        const fullUser = await tab.managers.appProfileManager.getProfile(userId);
        noteInputField = new InputFieldEmoji({
          label: 'ContactNoteRow',
          name: 'contact-note',
          maxLength: 128,
          withLinebreaks: true
        });
        // The field owns an editor and an emoji dropdown; both go with the tab.
        tab.middlewareHelper.get().onClean(() => noteInputField.cleanup());
        if(fullUser?.note) {
          noteInputField.setRichOriginalValue(fullUser.note);
        }
        inputFields.push(noteInputField);
        inputWrapper.append(noteInputField.container);

        canSuggestBirthday = !fullUser?.birthday;
      }

      editPeer = new EditPeer({
        peerId: peerId,
        inputFields,
        listenerSetter: tab.listenerSetter,
        doNotEditAvatar: true,
        middleware: tab.middlewareHelper.get()
      });
      tab.content.append(editPeer.nextBtn);

      if(peerId) {
        const div = document.createElement('div');
        div.classList.add('avatar-edit');
        div.append(editPeer.avatarElem.node);

        const notificationsSignal = createSignal(false);

        tab.listenerSetter.add(rootScope)('notify_settings', async(update) => {
          if(update.peer._ !== 'notifyPeer') return;
          const updatePeerId = getPeerId(update.peer.peer);
          if(updatePeerId === peerId) {
            const enabled = !(await tab.managers.appNotificationsManager.isMuted(update.notify_settings));
            notificationsSignal[1](enabled);
          }
        });

        const profileNameDiv = document.createElement('div');
        profileNameDiv.classList.add('profile-name');
        profileNameDiv.append(new PeerTitle({
          peerId
        }).element);

        const profileSubtitleDiv = document.createElement('div');
        profileSubtitleDiv.classList.add('profile-subtitle');
        profileSubtitleDiv.append(i18n('EditContact.OriginalName'));

        tab.scrollable.append(div, profileNameDiv, profileSubtitleDiv);
        rowsContainer = document.createElement('div');

        if(!isNew) {
          const enabled = !(await tab.managers.appNotificationsManager.isPeerLocalMuted({peerId, respectType: false}));
          notificationsSignal[1](enabled);

          renderComponent({
            element: rowsContainer,
            Component: () => (
              <>
                <Row>
                  <Row.CheckboxFieldToggle>
                    <CheckboxFieldTsx
                      signal={notificationsSignal}
                      toggle
                      onChange={() => tab.managers.appMessagesManager.togglePeerMute({peerId})}
                    />
                  </Row.CheckboxFieldToggle>
                  <Row.Title>{i18n('Notifications')}</Row.Title>
                  <Row.Subtitle>{i18n(notificationsSignal[0]() ? 'Checkbox.Enabled' : 'Checkbox.Disabled')}</Row.Subtitle>
                </Row>
                {canSuggestBirthday && (
                  <Row
                    clickable={() => {
                      showBirthdayPopup({
                        suggestForPeer: peerId,
                        onSave: (it) => suggestUserBirthday(userId, it)
                      });
                    }}
                  >
                    <Row.Icon icon="gift_filled" />
                    <Row.Title>{i18n('SuggestBirthdayRow')}</Row.Title>
                  </Row>
                )}
              </>
            ),
            middleware: tab.middlewareHelper.get()
          });
        } else {
          const user = await tab.managers.appUsersManager.getUser(userId);
          renderComponent({
            element: rowsContainer,
            Component: () => (
              <Row>
                <Row.Icon icon="phone_filled" />
                <Row.Title>{user.phone ? <span dir="ltr">{formatUserPhone(user.phone)}</span> : i18n('MobileHidden')}</Row.Title>
                <Row.Subtitle>{
                  user.phone ?
                    i18n('Phone') :
                    i18n('MobileHiddenExceptionInfo', [new PeerTitle({peerId}).element])
                }</Row.Subtitle>
              </Row>
            ),
            middleware: tab.middlewareHelper.get()
          });
        }
      }

      tab.scrollable.append(wrapSolidComponent(() => (
        <Section noDelimiter>
          {inputWrapper}
          {rowsContainer}
        </Section>
      ), tab.middlewareHelper.get()));
    }

    // * Local mode (fix10, A3): the extended editor for a local
    // * contact — phone split into country code + number (the
    // * assistant's convention), username, the five presence tiers
    // * and the Premium switch. Registered BEFORE the native save
    // * handler below: on a local account this handler runs first
    // * and stops the event, so the native addContact save (which
    // * only knows name + the already-stored phone) never fires.
    if(isLocalMode() && isLocalUserId(userId)) {
      const user = await tab.managers.appUsersManager.getUser(userId);

      const phoneCodeField = new InputField({
        label: 'LocalMode.CountryCode',
        name: 'local-edit-contact-country-code',
        maxLength: 6
      });
      const phoneNumberField = new InputField({
        label: 'LocalMode.PhoneNumber',
        name: 'local-edit-contact-phone-number',
        maxLength: 24
      });
      const usernameField = new InputField({
        label: 'LocalMode.Username',
        name: 'local-edit-contact-username',
        maxLength: 32
      });
      const presenceAmountField = new InputField({
        label: 'LocalMode.Presence',
        name: 'local-edit-contact-presence-amount',
        maxLength: 4
      });
      presenceAmountField.container.classList.add('local-mode-presence-amount');

      // * split a stored phone into code + number (same known-prefix
      // * table as the assistant's splitPhone)
      const KNOWN_CODES = ['+852', '+853', '+886', '+86', '+44', '+49', '+33', '+81', '+82', '+65', '+61', '+1', '+7'];
      const rawPhone = (user as any).phone || '';
      const withPlus = rawPhone ? (rawPhone.startsWith('+') ? rawPhone : '+' + rawPhone.replace(/\D/g, '')) : '';
      let phoneCode = '+86', phoneNumber = '';
      if(withPlus) {
        const code = KNOWN_CODES.find((c) => withPlus.startsWith(c));
        if(code) {
          phoneCode = code;
          phoneNumber = withPlus.slice(code.length);
        } else {
          phoneNumber = withPlus.replace(/^\+/, '');
        }
      }
      phoneCodeField.value = phoneCode;
      phoneNumberField.value = phoneNumber;
      usernameField.value = (user as any).username || '';

      type PresenceKind = 'online' | 'justNow' | 'minutesAgo' | 'hoursAgo' | 'longAgo';
      const [presence, setPresence] = createSignal<PresenceKind>('online');
      const [premium, setPremium] = createSignal(!!user.pFlags.premium);
      let presenceTouched = false;
      const status = (user as any).status;
      if(status?._ === 'userStatusOffline' && status.was_online) {
        const delta = Math.max(0, Math.floor(Date.now() / 1000) - status.was_online);
        if(delta < 60) {
          setPresence('justNow');
        } else if(delta < 3600) {
          setPresence('minutesAgo');
          presenceAmountField.value = String(Math.max(1, Math.round(delta / 60)));
        } else {
          setPresence('hoursAgo');
          presenceAmountField.value = String(Math.max(1, Math.round(delta / 3600)));
        }
      } else if(status?._ !== 'userStatusOnline') {
        setPresence('longAgo');
      }
      const pickPresence = (kind: PresenceKind) => {
        presenceTouched = true;
        setPresence(kind);
      };

      const phoneRow = document.createElement('div');
      phoneRow.classList.add('local-edit-phone-row');
      phoneRow.append(phoneCodeField.container, phoneNumberField.container);

      const extraContainer = document.createElement('div');
      renderComponent({
        element: extraContainer,
        Component: () => (
          <Section>
            {phoneRow}
            {usernameField.container}
            <div class="local-mode-sub-title">{i18n('LocalMode.Presence')}</div>
            <div class="local-edit-presence-row">
              <button class={`btn-primary ${presence() === 'online' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`} onClick={() => pickPresence('online')}>{i18n('LocalMode.PresenceOnline')}</button>
              <button class={`btn-primary ${presence() === 'justNow' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`} onClick={() => pickPresence('justNow')}>{i18n('LocalMode.PresenceJustNow')}</button>
              <button class={`btn-primary ${presence() === 'minutesAgo' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`} onClick={() => pickPresence('minutesAgo')}>{i18n('LocalMode.PresenceMinutesAgo')}</button>
              <button class={`btn-primary ${presence() === 'hoursAgo' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`} onClick={() => pickPresence('hoursAgo')}>{i18n('LocalMode.PresenceHoursAgo')}</button>
              <button class={`btn-primary ${presence() === 'longAgo' ? 'btn-color-primary' : 'btn-transparent'} local-mode-presence`} onClick={() => pickPresence('longAgo')}>{i18n('LocalMode.PresenceLongAgo')}</button>
            </div>
            <Show when={presence() === 'minutesAgo' || presence() === 'hoursAgo'}>
              {presenceAmountField.container}
            </Show>
            <Row>
              <Row.CheckboxFieldToggle>
                <CheckboxFieldTsx signal={[premium, setPremium]} toggle />
              </Row.CheckboxFieldToggle>
              <Row.Title>{i18n('LocalMode.Premium')}</Row.Title>
            </Row>
          </Section>
        ),
        middleware: tab.middlewareHelper.get()
      });
      tab.scrollable.append(extraContainer);

      attachClickEvent(editPeer.nextBtn, async(e) => {
        e.stopImmediatePropagation();
        if(!nameInputField.value.trim()) {
          nameInputField.setError();
          return;
        }

        editPeer.nextBtn.disabled = true;
        try {
          const number = phoneNumberField.value.replace(/[\s-]/g, '');
          const codeRaw = phoneCodeField.value.trim() || '+86';
          const code = codeRaw.startsWith('+') ? codeRaw : '+' + codeRaw.replace(/\D/g, '');
          await tab.managers.appUsersManager.localModeUpdateContact({
            userId,
            firstName: nameInputField.value.trim(),
            lastName: lastNameInputField.value.trim(),
            phone: number ? code + number : '',
            username: usernameField.value.trim(),
            premium: premium()
          });

          if(presenceTouched) {
            const amount = Math.max(1, Math.floor(Number(presenceAmountField.value) || 1));
            await tab.managers.appUsersManager.localModeSetUserStatus(userId, presence(), amount).catch(() => {});
          }

          if(noteInputField.isChanged()) {
            await tab.managers.appProfileManager.updateUserNote(userId, noteInputField.richValue);
          }
        } catch(error) {
          console.error(error);
          toastNew({langPackKey: 'Error.AnError'});
          editPeer.nextBtn.removeAttribute('disabled');
          return;
        }

        tab.close();
      }, {listenerSetter: tab.listenerSetter});
    }

    if(!isNew) {
      photoSectionContainer = await buildPhotoSection();
      tab.scrollable.append(photoSectionContainer);

      const btnDelete = Button('btn-primary btn-transparent danger', {icon: 'delete', text: 'PeerInfo.DeleteContact'});

      attachClickEvent(btnDelete, () => {
        confirmDeleteContacts([peerId]).then(() => {
          const toggle = toggleDisability([btnDelete], true);

          tab.managers.appUsersManager.deleteContacts([userId]).then(() => {
            tab.close();
          }, () => {
            toggle();
          });
        }, noop);
      }, {listenerSetter: tab.listenerSetter});

      tab.scrollable.append(wrapSolidComponent(() => (
        <Section>
          {btnDelete}
        </Section>
      ), tab.middlewareHelper.get()));
    } else if(
      privacy.some((privacyRule) => privacyRule._ === 'privacyValueDisallowAll') &&
      !privacy.some((privacyRule) => privacyRule._ === 'privacyValueAllowUsers' && privacyRule.users.includes(userId))
    ) {
      const peerTitle = await wrapPeerTitle({peerId});
      sharePhoneSignal = createSignal(true);

      tab.scrollable.append(wrapSolidComponent(() => (
        <Section
          caption="NewContact.Exception.ShareMyPhoneNumber.Desc"
          captionArgs={[peerTitle]}
        >
          <Row>
            <Row.CheckboxField>
              <CheckboxFieldTsx signal={sharePhoneSignal} />
            </Row.CheckboxField>
            <Row.Title>{i18n('NewContact.Exception.ShareMyPhoneNumber')}</Row.Title>
          </Row>
        </Section>
      ), tab.middlewareHelper.get()));
    }

    attachClickEvent(editPeer.nextBtn, async() => {
      editPeer.nextBtn.disabled = true;

      try {
        await tab.managers.appUsersManager.addContact(
          userId,
          nameInputField.value,
          lastNameInputField.value,
          (await tab.managers.appUsersManager.getUser(userId)).phone,
          sharePhoneSignal?.[0]()
        );

        if(noteInputField.isChanged()) {
          await tab.managers.appProfileManager.updateUserNote(userId, noteInputField.richValue);
        }
      } catch(error) {
        console.error(error);
        toastNew({langPackKey: 'Error.AnError'});
        return;
      } finally {
        editPeer.nextBtn.removeAttribute('disabled');
      }

      tab.close();
    }, {listenerSetter: tab.listenerSetter});
  })());

  return null;
};

export default EditContact;
