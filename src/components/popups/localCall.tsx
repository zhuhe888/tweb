/*
 * Local mode (PC offline build) — the simulated call (phase 3).
 *
 * Opened from AppImManager.callUser's local branch, which every call
 * entry point funnels through (topbar button + menu, profile, bubbles,
 * calls tab). Two stages in one popup:
 * 1. Settings: voice / video choice and a duration in seconds (chips or
 *    a custom value).
 * 2. The call screen: the peer's avatar and name with a running timer;
 *    it hangs up by itself when the chosen duration elapses, or early
 *    via the end button. Either way a call record (messageActionPhoneCall
 *    service message) is dropped into the chat through
 *    localMode.addCallRecord — there is no real media, no network.
 */

import PopupElement, {createPopup, PopupContext} from '@components/popups/indexTsx';
import {createSignal, onCleanup, onMount, Show, untrack, useContext} from 'solid-js';
import InputField from '@components/inputField';
import {avatarNew} from '@components/avatarNew';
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
      const middleware = untrack(() => context.middlewareHelper).get();
      const managers = options.managers;
      const listenerSetter = new ListenerSetter();

      const userId = options.peerId.toUserId();
      const [peerName, setPeerName] = createSignal('');
      const [stage, setStage] = createSignal<'settings' | 'call'>('settings');
      const [callType, setCallType] = createSignal<'voice' | 'video'>(options.type);
      const [duration, setDuration] = createSignal(30);
      const [elapsed, setElapsed] = createSignal(0);

      const durationField = new InputField({
        label: 'LocalMode.CallDuration',
        name: 'local-mode-call-duration',
        maxLength: 5
      });

      const avatar = avatarNew({
        middleware,
        size: 120,
        peerId: options.peerId
      });

      let startBtn!: HTMLButtonElement;
      let timer: ReturnType<typeof setInterval> | undefined;
      let startedAt = 0;
      let finished = false;

      const finish = async(manual: boolean) => {
        if(finished) return;
        finished = true;
        if(timer) {
          clearInterval(timer);
          timer = undefined;
        }
        const seconds = stage() === 'call' ?
          Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0;
        if(stage() === 'call') {
          await managers.appMessagesManager.localModeAddCallRecord({
            peerId: options.peerId,
            duration: seconds,
            video: callType() === 'video'
          }).catch(() => {});
        }
        context.hide();
        settle();
      };

      const start = () => {
        const custom = parseInt(durationField.value, 10);
        if(Number.isFinite(custom) && custom > 0) {
          setDuration(custom);
        }
        setStage('call');
        startedAt = Date.now();
        timer = setInterval(() => {
          const seconds = Math.floor((Date.now() - startedAt) / 1000);
          setElapsed(seconds);
          if(seconds >= duration()) {
            finish(false);
          }
        }, 250);
      };

      onMount(() => {
        attachClickEvent(startBtn, start, {listenerSetter});
        durationField.value = '30';
        managers.appUsersManager.getUser(userId).then((user: MTUser) => {
          if(!middleware() || !user) return;
          setPeerName([user.first_name, user.last_name].filter(Boolean).join(' '));
        }, () => {});
      });

      onCleanup(() => {
        if(timer) {
          clearInterval(timer);
        }
        listenerSetter.removeAll();
        settle();
      });

      const formatTime = (seconds: number) => {
        const m = Math.floor(seconds / 60);
        const s = seconds % 60;
        return `${m}:${String(s).padStart(2, '0')}`;
      };

      return (
        <>
          <PopupElement.Header>
            <PopupElement.CloseButton />
            <PopupElement.Title title="LocalMode.CallSettings" />
          </PopupElement.Header>

          <Show when={stage() === 'settings'}>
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
          </Show>

          <Show when={stage() === 'call'}>
            <div class="local-call-screen">
              {avatar.node}
              <div class="local-call-name">{peerName()}</div>
              <div class="local-call-state">
                {callType() === 'video' ? i18n('LocalMode.CallVideo') : i18n('LocalMode.CallVoice')}
              </div>
              <div class="local-call-timer">{formatTime(elapsed())}</div>
              {/* the end button only exists once the call stage renders,
                  long after onMount — an attachClickEvent there bound
                  nothing and manual hangup was dead (fix4). A Solid
                  onClick prop binds when the element is created. */}
              <button onClick={() => finish(true)} class="btn-primary btn-color-red local-mode-action">{i18n('LocalMode.CallEnd')}</button>
            </div>
          </Show>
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
