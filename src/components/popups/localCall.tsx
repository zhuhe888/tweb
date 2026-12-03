/*
 * Local mode (PC offline build) — the simulated call (phase 3).
 *
 * Opened from AppImManager.callUser's local branch, which every call
 * entry point funnels through (topbar button + menu, profile,
 * bubbles, calls tab). One stage only: voice / video choice and a
 * duration in seconds (chips or a custom value).
 *
 * fix10 (B): confirming drops the call record straight into the chat
 * with the CHOSEN duration — the old second stage (a fake call
 * screen counting real seconds up to the chosen duration, then
 * recording however long it actually ran) is gone: the user asked
 * for the record to appear at once, with the duration they picked,
 * not after a real wait. The record itself is unchanged
 * (messageActionPhoneCall through localMode.addCallRecord) — only
 * the path to it shrank.
 */

import PopupElement, {createPopup, PopupContext} from '@components/popups/indexTsx';
import {createSignal, onCleanup, onMount, untrack, useContext} from 'solid-js';
import InputField from '@components/inputField';
import {attachClickEvent} from '@helpers/dom/clickEvent';
import {i18n} from '@lib/langPack';
import ListenerSetter from '@helpers/listenerSetter';

export default function showLocalCallPopup(options: {
  peerId: PeerId,
  type: 'voice' | 'video',
  managers: any
}): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = () => {
      if(!settled) {
        settled = true;
        resolve();
      }
    };

    function Inner() {
      const context = useContext(PopupContext);
      const managers = options.managers;
      const listenerSetter = new ListenerSetter();

      const [callType, setCallType] = createSignal<'voice' | 'video'>(options.type);
      const [duration, setDuration] = createSignal(30);

      const durationField = new InputField({
        label: 'LocalMode.CallDuration',
        name: 'local-mode-call-duration',
        maxLength: 5
      });

            let startBtn!: HTMLButtonElement;
      let started = false;

      const start = async() => {
        if(started) return;
        started = true;
        const custom = parseInt(durationField.value, 10);
        const seconds = Number.isFinite(custom) && custom > 0 ? custom : duration();
        await managers.appMessagesManager.localModeAddCallRecord({
          peerId: options.peerId,
          duration: seconds,
          video: callType() === 'video'
        }).catch(() => {});
        context.hide();
        settle();
      };

      onMount(() => {
        attachClickEvent(startBtn, start, {listenerSetter});
        durationField.value = '30';
      });

      onCleanup(() => {
        listenerSetter.removeAll();
        settle();
      });

      return (
        <>
          <PopupElement.Header>
            <PopupElement.CloseButton />
            <PopupElement.Title title="LocalMode.CallSettings" />
          </PopupElement.Header>

                    <div class="local-call-settings">
            <div class="local-call-type-row">
              <button
                class={`btn-primary ${callType() === 'voice' ? 'btn-color-primary' : 'btn-transparent'} local-call-type`}
                onClick={() => setCallType('voice')}
              >{i18n('LocalMode.CallVoice')}</button>
              <button
                class={`btn-primary ${callType() === 'video' ? 'btn-color-primary' : 'btn-transparent'} local-call-type`}
                onClick={() => setCallType('video')}
              >{i18n('LocalMode.CallVideo')}</button>
            </div>
            <div class="local-call-duration-chips">
              {[15, 30, 60, 120].map((seconds) => (
                <button
                  class={`btn-primary ${duration() === seconds ? 'btn-color-primary' : 'btn-transparent'} local-call-chip`}
                  onClick={() => {
                    setDuration(seconds);
                    durationField.value = String(seconds);
                  }}
                >{seconds}s</button>
              ))}
            </div>
            {durationField.container}
            <button ref={startBtn} class="btn-primary btn-color-primary local-mode-action">{i18n('LocalMode.CallStart')}</button>
          </div>
        </>
      );
    }

    createPopup(() => (
      <PopupElement
        class="popup-create-contact popup-local-call"
        closable={false}
        old
      >
        <Inner />
      </PopupElement>
    ));
  });
}
