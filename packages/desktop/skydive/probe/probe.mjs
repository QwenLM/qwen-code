import { InkProbe, testInkTool } from './ink-probe.mjs';
import { cardMarker, LineProbe, lineInstructions } from './line-probe.mjs';

const canvas = document.querySelector('#card');
const paint = canvas.getContext('2d');
const microphone = document.querySelector('#microphone');
const playback = document.querySelector('#playback');
const inkOption = document.querySelector('#ink');
const lineOption = document.querySelector('#lines');
const flipOption = document.querySelector('#flip-after-header');
const change = document.querySelector('#change');
const connect = document.querySelector('#connect');
const stop = document.querySelector('#stop');
const audio = document.querySelector('#audio');
const events = document.querySelector('#events');
let active;
let cardNumber;

function paintCard() {
  paint.fillStyle = '#f1f5f9';
  paint.fillRect(0, 0, canvas.width, canvas.height);
  paint.fillStyle = '#172554';
  paint.font = '600 26px system-ui';
  paint.fillText('Skydive synthetic card', 24, 42);
  paint.font = '600 48px monospace';
  paint.fillText(String(cardNumber), 24, 115);
  if (active?.flipAfterHeader) {
    const { bits, x, y, cell, height } = cardMarker;
    for (let index = 0; index < bits; index++) {
      paint.fillStyle = cardNumber & (1 << index) ? '#eee' : '#111';
      paint.fillRect(x + index * cell, y, cell, height);
    }
    active.videoTrack?.requestFrame?.();
  }
}

function drawCard() {
  const previousCard = cardNumber;
  cardNumber =
    100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
  if (cardNumber === previousCard)
    cardNumber = cardNumber === 999999 ? 100000 : cardNumber + 1;
  paintCard();
  if (active?.lineProbe && active.videoAttached) {
    active.previousCard = active.card;
    active.card = cardNumber;
    report(active, 'Synthetic card drawn: ' + cardNumber + '.');
  }
}

function close(message) {
  if (!active) return;
  const session = active;
  settleCardChallenge(
    session,
    'Card challenge ended when the connection closed.',
  );
  active = undefined;
  clearTimeout(session.timeout);
  clearInterval(session.cardTimer);
  session.abort.abort();
  session.peer.close();
  for (const track of session.tracks) track.stop();
  audio.srcObject = null;
  connect.disabled = false;
  microphone.disabled = false;
  playback.disabled = false;
  inkOption.disabled = false;
  lineOption.disabled = false;
  flipOption.disabled = false;
  change.disabled = false;
  stop.disabled = true;
  events.append(document.createTextNode(`\n${message}\n`));
}

function report(session, message) {
  if (active !== session) return;
  const time = Math.round(performance.now() - session.started);
  const lines = events.textContent.split('\n').slice(-119);
  lines.push(`${String(time).padStart(6)} ms  ${message}`);
  events.textContent = lines.join('\n');
}

function settleCardChallenge(session, message) {
  if (!session.cardChallenge) return;
  clearTimeout(session.cardChallenge.timeout);
  session.cardChallenge = undefined;
  report(session, message);
}

function candidateGathering(peer, signal) {
  return new Promise((resolve, reject) => {
    function finish(error) {
      peer.removeEventListener('icegatheringstatechange', check);
      signal.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve();
    }
    function check() {
      if (peer.iceGatheringState === 'complete') finish();
    }
    function cancel() {
      finish(signal.reason);
    }
    peer.addEventListener('icegatheringstatechange', check);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    else check();
  });
}

async function attachTracks(session, audioSender, videoSender) {
  if (session.useMicrophone) {
    const input = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (active !== session) {
      for (const track of input.getTracks()) track.stop();
      return;
    }
    const [track] = input.getAudioTracks();
    session.tracks.push(track);
    await audioSender.replaceTrack(track);
    report(session, 'Microphone track attached. Checking outgoing RTP.');
    let sent = false;
    for (let count = 0; count < 20 && active === session; count++) {
      const stats = await audioSender.getStats();
      sent = [...stats.values()].some(
        (entry) => entry.type === 'outbound-rtp' && entry.packetsSent > 0,
      );
      if (sent) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!sent) throw new Error('No outgoing audio RTP observed.');
  }
  if (active !== session) return;
  const [track] = canvas.captureStream(2).getVideoTracks();
  session.tracks.push(track);
  await videoSender.replaceTrack(track);
  if (active !== session) return;
  session.videoTrack = track;
  session.videoAttached = true;
  drawCard();
  if (session.flipAfterHeader) session.cardTimer = setInterval(paintCard, 500);
  report(session, 'Synthetic video track attached.');
  for (let count = 0; count < 20 && active === session; count++) {
    const stats = await videoSender.getStats();
    const video = [...stats.values()].find(
      (entry) => entry.type === 'outbound-rtp' && entry.packetsSent > 0,
    );
    if (video) {
      report(
        session,
        `Outgoing video RTP: ${stats.get(video.codecId)?.mimeType ?? 'codec unknown'}`,
      );
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  report(session, 'Outgoing video RTP was not yet observable.');
}

async function start() {
  if (active) return;
  events.textContent = '';
  if (flipOption.checked && !lineOption.checked) {
    events.textContent =
      'Enable line commands to change the card after the header.';
    return;
  }
  if (lineOption.checked && (playback.checked || inkOption.checked)) {
    events.textContent =
      'Turn off audio playback and simulated Ink calls to probe text lines.';
    return;
  }
  const peer = new RTCPeerConnection();
  const abort = new AbortController();
  const session = {
    peer,
    abort,
    started: performance.now(),
    tracks: [],
    useMicrophone: microphone.checked,
    playAudio: playback.checked,
    inkProbe: inkOption.checked ? new InkProbe() : undefined,
    lineProbe: lineOption.checked ? new LineProbe() : undefined,
    flipAfterHeader: flipOption.checked,
    eventChannel: undefined,
    id: undefined,
    updateSent: false,
    ready: false,
    timeout: setTimeout(() => close('Initialization timed out.'), 30_000),
  };
  active = session;
  connect.disabled = true;
  microphone.disabled = true;
  playback.disabled = true;
  inkOption.disabled = true;
  lineOption.disabled = true;
  flipOption.disabled = true;
  change.disabled = session.flipAfterHeader;
  stop.disabled = false;
  try {
    const audioDirection = session.playAudio
      ? session.useMicrophone
        ? 'sendrecv'
        : 'recvonly'
      : session.useMicrophone
        ? 'sendonly'
        : 'inactive';
    const modalities = session.playAudio ? ['text', 'audio'] : ['text'];
    const audioTrack = peer.addTransceiver('audio', {
      direction: audioDirection,
    });
    const videoTrack = peer.addTransceiver('video', { direction: 'sendonly' });
    function initialize() {
      if (
        active !== session ||
        session.updateSent ||
        peer.connectionState !== 'connected' ||
        session.eventChannel?.readyState !== 'open'
      )
        return;
      try {
        session.eventChannel.send(
          JSON.stringify({
            type: 'session.update',
            event_id: crypto.randomUUID(),
            session: {
              modalities,
              turn_detection: { type: 'server_vad' },
              enable_search: false,
              ...(session.inkProbe && {
                tools: [testInkTool],
              }),
              ...(session.lineProbe && { instructions: lineInstructions }),
            },
          }),
        );
      } catch {
        close('The event channel closed during initialization.');
        return;
      }
      session.updateSent = true;
      report(session, 'session.update sent.');
    }
    function watch(channel) {
      channel.onopen = initialize;
      channel.onclose = () => {
        if (active === session && channel === session.eventChannel)
          close('Event channel closed.');
      };
      channel.onmessage = async ({ data }) => {
        if (active !== session) return;
        let event;
        try {
          event = JSON.parse(data);
        } catch {
          return;
        }
        const type = event?.type;
        if (typeof type !== 'string' || !/^[a-z._]+$/.test(type)) return;
        report(session, type);
        if (type === 'error') {
          close('The provider returned an error event.');
        } else if (type === 'session.created') {
          const id = event.session?.id;
          if (
            session.flipAfterHeader &&
            (!channel.ordered ||
              channel.maxRetransmits != null ||
              channel.maxPacketLifeTime != null)
          ) {
            close(
              'The card challenge requires an ordered, reliable event channel.',
            );
            return;
          }
          if (
            typeof id !== 'string' ||
            !id ||
            id.length > 128 ||
            (session.eventChannel &&
              (channel !== session.eventChannel || id !== session.id))
          ) {
            close('The provider did not identify a single session.');
            return;
          }
          session.id = id;
          session.eventChannel = channel;
          initialize();
        } else if (
          type === 'session.updated' &&
          channel === session.eventChannel &&
          session.updateSent &&
          !session.ready
        ) {
          const confirmed = event.session;
          if (
            confirmed?.id !== session.id ||
            confirmed?.turn_detection?.type !== 'server_vad' ||
            !Array.isArray(confirmed?.modalities) ||
            confirmed.modalities.length !== modalities.length ||
            !modalities.every((mode) => confirmed.modalities.includes(mode)) ||
            (session.lineProbe &&
              confirmed.instructions !== lineInstructions) ||
            (confirmed.enable_search !== undefined &&
              confirmed.enable_search !== false)
          ) {
            close(
              'The provider did not confirm the requested session settings.',
            );
            return;
          }
          if (
            !['sendonly', 'sendrecv'].includes(videoTrack.currentDirection) ||
            (audioDirection !== 'inactive' &&
              audioTrack.currentDirection !== audioDirection)
          ) {
            close('The Answer did not accept the requested media directions.');
            return;
          }
          session.ready = true;
          clearTimeout(session.timeout);
          try {
            if (session.playAudio && audio.srcObject)
              await audio.play().catch(() => {});
            await attachTracks(session, audioTrack.sender, videoTrack.sender);
          } catch {
            if (active === session)
              close('Track setup failed or microphone permission was denied.');
          }
        } else if (
          type === 'response.text.done' &&
          session.ready &&
          !session.lineProbe &&
          channel === session.eventChannel &&
          typeof event.text === 'string'
        ) {
          report(session, `Text response: ${event.text.slice(0, 500)}`);
        }
        if (
          active !== session ||
          !session.ready ||
          channel !== session.eventChannel
        )
          return;
        const line = session.videoAttached
          ? session.lineProbe?.receive(event)
          : undefined;
        if (line?.phase === 'header' && session.flipAfterHeader) {
          settleCardChallenge(
            session,
            'Card challenge ended at the next response.',
          );
          const previous = session.card;
          drawCard();
          session.cardChallenge = {
            response: event.response_id,
            previous,
            next: session.card,
            switchedAt: performance.now(),
            timeout: setTimeout(
              () => {
                settleCardChallenge(
                  session,
                  'Card challenge expired before a matching terminal.',
                );
              },
              Math.max(0, line.expiresAt - performance.now()),
            ),
          };
          report(
            session,
            'Changed synthetic card after the separate response header.',
          );
        } else if (line?.phase === 'overlapped') {
          settleCardChallenge(
            session,
            'Card challenge ended at an overlapping response.',
          );
        }
        if (line?.phase === 'line') {
          const observed =
            line.number === session.card
              ? 'current card'
              : line.number === session.previousCard
                ? 'previous card'
                : 'neither card';
          report(
            session,
            'First complete LABEL before terminal: ' + observed + '.',
          );
          const challenge = session.cardChallenge;
          if (challenge?.response === event.response_id) {
            challenge.result =
              line.number === challenge.next
                ? 'new card'
                : line.number === challenge.previous
                  ? 'previous card'
                  : 'neither card';
            challenge.labelDelay = Math.round(
              performance.now() - challenge.switchedAt,
            );
          }
        } else if (line?.phase === 'completed') {
          report(session, 'Completed response matched the line output.');
        } else if (line?.phase === 'rejected') {
          report(session, 'Terminal did not confirm the line output.');
        }
        if (type === 'response.done' && session.flipAfterHeader) {
          const challenge = session.cardChallenge;
          if (challenge && challenge.response === event.response?.id) {
            const confirmed = line?.phase === 'completed' && challenge.result;
            settleCardChallenge(
              session,
              confirmed
                ? `Confirmed card challenge: ${confirmed} (switch to LABEL: ${challenge.labelDelay} ms).`
                : 'Card challenge ended without matching completed output.',
            );
          } else if (line?.phase === 'completed') {
            report(
              session,
              'No card challenge: the header did not arrive separately.',
            );
          }
        }
        const proposal = session.inkProbe?.receive(event);
        if (proposal) {
          report(
            session,
            `Completed simulated Ink proposal: ${proposal.label} (test card now: ${cardNumber}).`,
          );
          try {
            channel.send(
              JSON.stringify({
                type: 'conversation.item.create',
                event_id: crypto.randomUUID(),
                item: {
                  type: 'function_call_output',
                  call_id: proposal.callId,
                  output: '{"status":"simulated","rendered":false}',
                },
              }),
            );
            channel.send(
              JSON.stringify({
                type: 'response.create',
                event_id: crypto.randomUUID(),
              }),
            );
            report(
              session,
              'Sent simulated result and one continuation request.',
            );
          } catch {
            close(
              'The event channel closed while returning the simulated result.',
            );
          }
        }
      };
    }
    watch(peer.createDataChannel('oai-events'));
    peer.ondatachannel = ({ channel }) => watch(channel);
    peer.onconnectionstatechange = () => {
      report(session, peer.connectionState);
      if (active !== session) return;
      if (['failed', 'disconnected', 'closed'].includes(peer.connectionState))
        close('Peer disconnected.');
      else initialize();
    };
    peer.ontrack = ({ track }) => {
      if (active === session && session.playAudio && track.kind === 'audio') {
        audio.srcObject = new MediaStream([track]);
        if (session.ready) void audio.play().catch(() => {});
      }
    };
    await peer.setLocalDescription(await peer.createOffer());
    await candidateGathering(peer, abort.signal);
    if (active !== session) return;
    const answer = await fetch('/api/realtime/sdp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: peer.localDescription.sdp,
      signal: abort.signal,
    });
    if (!answer.ok) throw new Error(await answer.text());
    const sdp = (await answer.text()).trim().replace(/\r?\n/g, '\r\n') + '\r\n';
    if (active !== session) return;
    await peer.setRemoteDescription({ type: 'answer', sdp });
    report(session, 'Answer SDP applied.');
  } catch (error) {
    if (active === session)
      close(error.message?.slice(0, 180) ?? 'Connection setup failed.');
  }
}

drawCard();
change.addEventListener('click', drawCard);
connect.addEventListener(
  'click',
  () =>
    void start().catch(() => close('The browser could not start the probe.')),
);
stop.addEventListener('click', () => close('Stopped.'));
window.addEventListener('pagehide', () => close('Page closed.'));
