import {
  CFG, SPEEDS, MODES, CHUNK, Receiver,
  buildPacket, renderFrame, frameDuration, framePackets, bitRate,
  encodeImage, imageByteLength, chunkCount, pixelColor,
} from './modem.js';
import { encodeProgressive, ProgressiveImage, packetTotal } from './codec.js';

const PHOTO = 3; // progressive compressed mode

const $ = (id) => document.getElementById(id);
const PACKET_GAP = 0.06; // silence between frames (s)

// ---------------- routing ----------------
function route() {
  const tab = location.hash.slice(1) || 'home';
  for (const v of ['home', 'send', 'receive']) $('view-' + v).hidden = v !== tab;
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
}
addEventListener('hashchange', route);
route();

// ---------------- waterfall ----------------
class Waterfall {
  constructor(canvas, analyser, sr) {
    this.c = canvas;
    this.g = canvas.getContext('2d');
    this.a = analyser;
    this.data = new Uint8Array(analyser.frequencyBinCount);
    this.maxBin = Math.min(this.data.length, Math.ceil((13500 / (sr / 2)) * this.data.length));
    this.g.fillStyle = '#000';
    this.g.fillRect(0, 0, canvas.width, canvas.height);
  }
  draw() {
    const { c, g, a, data, maxBin } = this;
    a.getByteFrequencyData(data);
    g.drawImage(c, -2, 0);
    const H = c.height;
    for (let y = 0; y < H; y++) {
      const bin = Math.floor(((H - 1 - y) / H) * maxBin);
      const v = data[bin] / 255;
      g.fillStyle = heat(v);
      g.fillRect(c.width - 2, y, 2, 1);
    }
  }
}
function heat(v) {
  v = Math.max(0, Math.min(1, (v - 0.25) / 0.75));
  const r = Math.round(255 * Math.min(1, v * 2.2));
  const gg = Math.round(255 * Math.max(0, Math.min(1, v * 2 - 0.5)));
  const b = Math.round(255 * (v < 0.4 ? v * 2 : Math.max(0, 1 - (v - 0.4) * 3)));
  return `rgb(${r},${gg},${b})`;
}

// ---------------- shared image helpers ----------------
// Paint a decoded byte stream to an ImageData; `have` (optional) masks unknown bytes.
function paintPixels(img, bytes, w, h, mode, have) {
  const d = img.data;
  for (let p = 0; p < w * h; p++) {
    const bi = mode === 0 ? p : mode === 1 ? p >> 1 : p >> 3;
    const o = p * 4;
    if (have && !have[bi]) { d[o + 3] = 0; continue; }
    const [r, g, b] = pixelColor(bytes, p, mode);
    d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = 255;
  }
}

function pixelsPerByte(mode) { return mode === 0 ? 1 : mode === 1 ? 2 : 8; }

// =====================================================================
// SENDER
// =====================================================================
const tx = {
  source: null, // canvas/img/video frame to send
  w: 128, h: 96, mode: PHOTO, speed: 2, passes: 1, quality: 50,
  bytes: null, // raw modes: encoded byte stream
  payloads: null, // CHUNK-sized payloads to transmit, in order
  previewKey: '',
  small: document.createElement('canvas'),
  ctx: null, playing: false, schedule: [], sources: [], timer: 0,
};

function readOpts() {
  const [w, h] = $('size').value.split('x').map(Number);
  Object.assign(tx, { w, h, mode: +$('mode').value, speed: +$('speed').value, passes: +$('passes').value,
    quality: +$('quality').value });
}

function prepareImage() {
  readOpts();
  $('qualityWrap').hidden = tx.mode !== PHOTO;
  const per = frameDuration(tx.speed) + PACKET_GAP; // seconds per frame
  const rate = `${Math.round(bitRate(tx.speed))} bit/s raw`;
  if (!tx.source) {
    $('estimate').textContent = tx.mode === PHOTO
      ? `Pick an image to see the estimate · ${rate}`
      : estimateText(chunkCount(tx.w, tx.h, tx.mode), per, rate, 0);
    return;
  }
  const s = tx.small;
  s.width = tx.w; s.height = tx.h;
  const g = s.getContext('2d', { willReadFrequently: true });
  const sw = tx.source.videoWidth || tx.source.naturalWidth || tx.source.width;
  const sh = tx.source.videoHeight || tx.source.naturalHeight || tx.source.height;
  // cover-crop to 4:3
  const scale = Math.max(tx.w / sw, tx.h / sh);
  const dw = sw * scale, dh = sh * scale;
  g.clearRect(0, 0, tx.w, tx.h);
  g.drawImage(tx.source, (tx.w - dw) / 2, (tx.h - dh) / 2, dw, dh);
  const rgba = g.getImageData(0, 0, tx.w, tx.h).data;
  let firstView = 0;
  if (tx.mode === PHOTO) {
    tx.bytes = null;
    tx.payloads = encodeProgressive(rgba, tx.w, tx.h, tx.quality).packets;
    firstView = tx.payloads.filter((p) => p[2] === 0).length;
  } else {
    tx.bytes = encodeImage(rgba, tx.w, tx.h, tx.mode);
    tx.payloads = [];
    for (let i = 0; i < chunkCount(tx.w, tx.h, tx.mode); i++) {
      const p = new Uint8Array(CHUNK);
      p.set(tx.bytes.subarray(i * CHUNK, (i + 1) * CHUNK));
      tx.payloads.push(p);
    }
  }
  $('estimate').textContent = estimateText(tx.payloads.length, per, rate, firstView);
  tx.previewKey = '';
  drawTxPreview(-1);
  $('transmit').disabled = tx.playing;
  if (!tx.playing) $('txstatus').textContent = 'Ready. Press Transmit (volume up!).';
}

// n packets per pass; `per` = seconds per frame (a frame carries framePackets packets)
function estimateText(n, per, rate, firstView) {
  const total = n * tx.passes;
  const frames = (k) => Math.ceil(k / framePackets(tx.speed));
  return `${n * CHUNK} bytes · ${total} packets · ~${fmtTime(frames(total) * per)}` +
    (firstView ? ` · whole picture visible after ~${fmtTime(frames(firstView) * per)}` : '') + ` · ${rate}`;
}

// Draw the sender preview. Raw modes: highlight the chunk being sent and dim what's
// not sent yet. Photo mode: show exactly what the receiver has after this packet.
function drawTxPreview(curChunk, firstPass = false) {
  const key = `${curChunk}:${firstPass}`;
  if (key === tx.previewKey) return;
  tx.previewKey = key;
  const { w, h, mode } = tx;
  const s = tx.small;
  const g = s.getContext('2d');
  const img = g.createImageData(w, h);
  if (mode === PHOTO) {
    const prog = new ProgressiveImage(w, h);
    const upto = curChunk >= 0 && firstPass ? curChunk + 1 : tx.payloads.length;
    for (let i = 0; i < upto; i++) prog.apply(tx.payloads[i]);
    prog.render(img);
  } else {
    paintPixels(img, tx.bytes, w, h, mode);
  }
  g.putImageData(img, 0, 0);
  const c = $('txcanvas');
  const cg = c.getContext('2d');
  c.height = Math.round((c.width * h) / w);
  cg.clearRect(0, 0, c.width, c.height);
  cg.imageSmoothingEnabled = mode === PHOTO;
  cg.drawImage(s, 0, 0, c.width, c.height);
  if (curChunk < 0 || mode === PHOTO) return;
  const ppb = pixelsPerByte(mode);
  const px = c.width / w;
  const shade = (fromPix, toPix, style) => {
    cg.fillStyle = style;
    for (let p = fromPix; p < Math.min(toPix, w * h); ) {
      const y = Math.floor(p / w), x = p % w;
      const run = Math.min(w - x, toPix - p);
      cg.fillRect(x * px, y * px, run * px, px);
      p += run;
    }
  };
  const a = curChunk * CHUNK * ppb, b = (curChunk + 1) * CHUNK * ppb;
  if (firstPass) shade(a, w * h, 'rgba(13,17,23,0.7)');
  shade(a, b, 'rgba(88,166,255,0.45)');
}

function setSource(el) {
  tx.source = el;
  prepareImage();
}

$('file').addEventListener('change', (e) => loadFile(e.target.files[0]));
const drop = $('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault(); drop.classList.remove('over');
  loadFile(e.dataTransfer.files[0]);
});
function loadFile(f) {
  if (!f) return;
  const img = new Image();
  img.onload = () => {
    setSource(img);
    if (isTouch) $('txcanvas').scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  img.onerror = () => { $('txstatus').textContent = `Couldn't read that image (${f.type || 'unknown type'}). Try a JPEG or PNG.`; };
  img.src = URL.createObjectURL(f);
}
['size', 'mode', 'speed', 'passes', 'quality'].forEach((id) => $(id).addEventListener('change', prepareImage));

$('sample').addEventListener('click', () => setSource(sampleImage()));

// Camera: phones/tablets use the native camera (most reliable, esp. iOS);
// desktops show a live preview with a Capture button.
const isTouch = matchMedia('(pointer: coarse)').matches;
let camStream = null;
$('camfile').addEventListener('change', (e) => loadFile(e.target.files[0]));

$('camera').addEventListener('click', () => {
  if (camStream) return captureFrame();
  if (isTouch || !navigator.mediaDevices?.getUserMedia) {
    $('camfile').value = '';
    $('camfile').click();
    return;
  }
  openCamera();
});

async function openCamera() {
  const v = $('camvideo');
  $('camera').disabled = true;
  $('txstatus').textContent = 'Opening camera…';
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
  } catch (err) {
    camStream = null;
    $('camera').disabled = false;
    $('txstatus').textContent = `Camera unavailable: ${err.name === 'NotAllowedError' ? 'permission denied' : err.message}. ` +
      'You can still drop or browse for a photo.';
    return;
  }
  v.muted = true;
  v.playsInline = true;
  v.srcObject = camStream;
  v.hidden = false;
  try { await v.play(); } catch { /* autoplay attr takes over */ }
  // wait for real frames before allowing capture
  for (let i = 0; i < 50 && !v.videoWidth; i++) await new Promise((r) => setTimeout(r, 100));
  $('camera').disabled = false;
  if (!v.videoWidth) {
    stopCamera();
    $('txstatus').textContent = 'The camera opened but sent no picture. Close other apps using it and try again.';
    return;
  }
  $('camera').textContent = '📸 Capture';
  $('txstatus').textContent = 'Camera on. Press Capture to take the snapshot.';
}

function captureFrame() {
  const v = $('camvideo');
  if (!v.videoWidth) { $('txstatus').textContent = 'Camera not ready yet, one moment…'; return; }
  const c = document.createElement('canvas');
  c.width = v.videoWidth;
  c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  stopCamera();
  setSource(c);
}

function stopCamera() {
  const v = $('camvideo');
  if (camStream) camStream.getTracks().forEach((t) => t.stop());
  camStream = null;
  v.srcObject = null;
  v.hidden = true;
  $('camera').textContent = 'Use camera snapshot';
}

function sampleImage() {
  const c = document.createElement('canvas');
  c.width = 320; c.height = 240;
  const g = c.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, 240);
  sky.addColorStop(0, '#1e3c72'); sky.addColorStop(0.6, '#f7797d'); sky.addColorStop(1, '#fbd786');
  g.fillStyle = sky; g.fillRect(0, 0, 320, 240);
  g.fillStyle = '#fff3b0'; g.beginPath(); g.arc(230, 120, 38, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#2d1b4e';
  g.beginPath(); g.moveTo(0, 240); g.lineTo(0, 170); g.lineTo(70, 110); g.lineTo(130, 160);
  g.lineTo(190, 100); g.lineTo(260, 165); g.lineTo(320, 130); g.lineTo(320, 240); g.fill();
  g.fillStyle = '#140c26';
  g.beginPath(); g.moveTo(0, 240); g.lineTo(0, 200); g.lineTo(90, 175); g.lineTo(170, 205);
  g.lineTo(250, 185); g.lineTo(320, 210); g.lineTo(320, 240); g.fill();
  g.fillStyle = '#ffffff'; g.font = 'bold 44px system-ui, sans-serif'; g.textAlign = 'center';
  g.fillText('HELLO', 110, 70);
  return c;
}

// ---- transmission ----
$('transmit').addEventListener('click', startTx);
$('stop').addEventListener('click', () => stopTx('Stopped.'));

async function startTx() {
  readOpts();
  prepareImage();
  if (!tx.payloads) return;
  if (!tx.ctx) {
    tx.ctx = new AudioContext();
    tx.out = tx.ctx.createGain();
    tx.analyser = tx.ctx.createAnalyser();
    tx.analyser.fftSize = 2048;
    tx.analyser.smoothingTimeConstant = 0;
    tx.out.connect(tx.analyser);
    tx.analyser.connect(tx.ctx.destination);
    tx.wf = new Waterfall($('txwaterfall'), tx.analyser, tx.ctx.sampleRate);
  }
  await tx.ctx.resume();
  const session = (Math.random() * 256) | 0;
  const nChunks = tx.payloads.length;
  const queue = [];
  for (let p = 0; p < tx.passes; p++) for (let c = 0; c < nChunks; c++) queue.push(c);
  Object.assign(tx, { playing: true, queue, qi: 0, session, nChunks, schedule: [], sources: [],
    nextTime: tx.ctx.currentTime + 0.3 });
  $('transmit').disabled = true;
  $('stop').disabled = false;
  tx.timer = setInterval(pumpTx, 50);
  pumpTx();
  requestAnimationFrame(txFrame);
}

function pumpTx() {
  const { ctx } = tx;
  while (tx.playing && tx.qi < tx.queue.length && tx.nextTime < ctx.currentTime + 1.5) {
    // one frame: 1 packet (FSK speeds) or up to 8 (Turbo)
    const chunks = tx.queue.slice(tx.qi, tx.qi + framePackets(tx.speed));
    const pkts = chunks.map((chunkIdx) => buildPacket({
      session: tx.session, chunkIdx, width: tx.w, height: tx.h, mode: tx.mode, payload: tx.payloads[chunkIdx],
    }));
    const pcm = renderFrame(pkts, ctx.sampleRate, tx.speed);
    const buf = ctx.createBuffer(1, pcm.length, ctx.sampleRate);
    buf.copyToChannel(pcm, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(tx.out);
    src.start(tx.nextTime);
    const end = tx.nextTime + pcm.length / ctx.sampleRate;
    tx.schedule.push({ start: tx.nextTime, end, chunks, n: tx.qi });
    tx.sources.push(src);
    tx.nextTime = end + PACKET_GAP;
    tx.qi += chunks.length;
  }
}

function txFrame() {
  if (tx.wf) tx.wf.draw();
  if (!tx.playing) return;
  const t = tx.ctx.currentTime;
  const cur = tx.schedule.find((s) => t >= s.start && t < s.end + PACKET_GAP);
  const total = tx.queue.length;
  if (cur) {
    const within = Math.min(1, (t - cur.start) / (cur.end - cur.start));
    const k = Math.min(cur.chunks.length - 1, Math.floor(within * cur.chunks.length));
    const chunkIdx = cur.chunks[k];
    const n = cur.n + k;
    $('txbar').style.width = (((cur.n + within * cur.chunks.length) / total) * 100).toFixed(1) + '%';
    const pass = Math.floor(n / tx.nChunks) + 1;
    const framesLeft = Math.ceil((total - cur.n) / framePackets(tx.speed)) - within;
    const left = framesLeft * (cur.end - cur.start + PACKET_GAP);
    $('txstatus').textContent =
      `Sending packet ${chunkIdx + 1}/${tx.nChunks}` + (tx.passes > 1 ? ` (pass ${pass}/${tx.passes})` : '') +
      ` · ~${fmtTime(Math.max(0, left))} left`;
    drawTxPreview(chunkIdx, pass === 1);
  }
  const last = tx.schedule[tx.schedule.length - 1];
  if (tx.qi >= total && last && t > last.end) {
    stopTx('Done! Transmission finished.');
    $('txbar').style.width = '100%';
    return;
  }
  requestAnimationFrame(txFrame);
}

function stopTx(msg) {
  tx.playing = false;
  clearInterval(tx.timer);
  tx.sources.forEach((s) => { try { s.stop(); } catch {} });
  tx.sources = [];
  $('transmit').disabled = !tx.payloads;
  $('stop').disabled = true;
  $('txstatus').textContent = msg;
  if (tx.payloads) drawTxPreview(-1);
  // keep the waterfall scrolling briefly
  const until = performance.now() + 1500;
  const spin = () => { if (tx.wf) tx.wf.draw(); if (!tx.playing && performance.now() < until) requestAnimationFrame(spin); };
  requestAnimationFrame(spin);
}

prepareImage();

// =====================================================================
// RECEIVER
// =====================================================================
const rx = { ctx: null, img: null, conf: 0, ok: 0, bad: 0, locked: false, dirty: false };

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor('tap', Tap);`;

$('listen').addEventListener('click', async () => {
  if (rx.ctx) return stopListening();
  // Create and resume the AudioContext inside the click itself: Safari only lets
  // audio start from a user gesture, and the permission prompt below breaks that.
  const ctx = new AudioContext();
  ctx.resume().catch(() => {});
  const fail = (msg) => {
    $('rxstatus').textContent = msg;
    log(msg, 'bad');
    if (stream) stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
  };
  let stream = null;
  if (!navigator.mediaDevices?.getUserMedia) return fail('This browser has no microphone access here (it needs HTTPS).');
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
  } catch (err) {
    return fail(`Microphone unavailable: ${err.name === 'NotAllowedError' ? 'permission denied' : err.message}.`);
  }
  try {
    const src = ctx.createMediaStreamSource(stream);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    mute.connect(ctx.destination);
    rx.receiver = new Receiver(ctx.sampleRate, rxHandlers);
    let tap = null;
    if (ctx.audioWorklet) {
      try {
        const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
        await ctx.audioWorklet.addModule(url);
        tap = new AudioWorkletNode(ctx, 'tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
        tap.port.onmessage = (e) => rx.receiver.push(e.data);
      } catch { tap = null; }
    }
    if (!tap) {
      // older browsers: ScriptProcessor fallback
      tap = ctx.createScriptProcessor(4096, 1, 1);
      tap.onaudioprocess = (e) => rx.receiver.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    }
    src.connect(tap);
    tap.connect(mute);
    rx.analyser = ctx.createAnalyser();
    rx.analyser.fftSize = 2048;
    rx.analyser.smoothingTimeConstant = 0;
    src.connect(rx.analyser);
    rx.wf = new Waterfall($('rxwaterfall'), rx.analyser, ctx.sampleRate);
    rx.td = new Float32Array(rx.analyser.fftSize);
  } catch (err) {
    return fail('Audio setup failed: ' + err.message);
  }
  rx.ctx = ctx;
  rx.stream = stream;
  $('listen').textContent = '⏹ Stop listening';
  if (ctx.state !== 'running') {
    $('rxstatus').textContent = 'Tap anywhere on the page to start listening.';
    const kick = () => ctx.resume().then(() => {
      if (ctx.state === 'running') $('rxstatus').textContent = `Listening at ${ctx.sampleRate} Hz… waiting for a transmission.`;
    });
    document.addEventListener('pointerdown', kick, { once: true });
    kick();
  } else {
    $('rxstatus').textContent = `Listening at ${ctx.sampleRate} Hz… waiting for a transmission.`;
  }
  log(`mic open · ${ctx.sampleRate} Hz`);
  requestAnimationFrame(rxFrame);
});

function stopListening() {
  rx.stream.getTracks().forEach((t) => t.stop());
  rx.ctx.close();
  rx.ctx = null;
  $('listen').textContent = '🎤 Start listening';
  $('rxstatus').textContent = 'Stopped listening.';
}

const rxHandlers = {
  onLock(speedId) {
    rx.locked = true;
    rx.speedId = speedId;
    $('sspeed').textContent = SPEEDS[speedId].name;
  },
  onHeader(h) {
    // A header that only passed its 8-bit check may still be garbage, so it never
    // replaces an existing image; that waits for a fully verified packet.
    if (!rx.img) newImage(h);
    const img = rx.img;
    if (!sameImage(img, h) || (img.nChunks && h.chunkIdx >= img.nChunks) || h.chunkIdx >= 4096) {
      rx.liveHdr = null;
      $('rxstatus').textContent = 'Receiving a new transmission…';
      return;
    }
    rx.liveHdr = h;
    growChunks(img, h.chunkIdx + 1);
    img.cur = h.chunkIdx;
    if (img.chunks[h.chunkIdx] !== 3) img.chunks[h.chunkIdx] = 1;
    rx.dirty = true;
    renderChunkMap();
    if (!img.complete) $('rxstatus').textContent = `Receiving packet ${h.chunkIdx + 1}/${img.nChunks || '?'}…`;
  },
  onBytes(h, from, bytes) {
    const img = rx.img;
    if (h !== rx.liveHdr || !img || img.mode === PHOTO || img.chunks[h.chunkIdx] === 3) return;
    for (let j = 0; j < bytes.length; j++) {
      const i = h.chunkIdx * CHUNK + from + j;
      if (i < img.total && img.have[i] !== 2) { img.bytes[i] = bytes[j]; img.have[i] = 1; }
    }
    img.head = h.chunkIdx * CHUNK + from + bytes.length;
    rx.dirty = true;
  },
  onPacket(h, payload, ok, nFixed) {
    rx.locked = false;
    updateAdvice(ok);
    rx.liveHdr = null;
    let img = rx.img;
    if (!sameImage(img, h)) {
      if (!ok) { rx.bad++; updateStats(); log('packet ✗ unreadable', 'bad'); return; }
      newImage(h);
      img = rx.img;
    }
    if (img.mode === PHOTO && ok && !img.nChunks) {
      img.nChunks = packetTotal(payload);
      growChunks(img, img.nChunks);
    }
    if ((img.nChunks && h.chunkIdx >= img.nChunks) || h.chunkIdx >= 4096) return;
    growChunks(img, h.chunkIdx + 1);
    img.cur = -1;
    img.head = -1;
    if (ok && img.mode === PHOTO && img.chunks[h.chunkIdx] !== 3 && !img.prog.apply(payload)) ok = false;
    if (ok) {
      const repeat = img.chunks[h.chunkIdx] === 3;
      if (!repeat) rx.ok++;
      if (!repeat) {
        if (img.mode !== PHOTO) {
          for (let j = 0; j < CHUNK; j++) {
            const i = h.chunkIdx * CHUNK + j;
            if (i < img.total) { img.bytes[i] = payload[j]; img.have[i] = 2; }
          }
        }
        img.chunks[h.chunkIdx] = 3;
        img.okChunks++;
      }
      log(`packet ${h.chunkIdx + 1} ✓` + (repeat ? ' (repeat)' : '') + (nFixed ? ` (repaired ${nFixed} bytes)` : ''), 'ok');
    } else {
      rx.bad++;
      if (img.chunks[h.chunkIdx] !== 3) img.chunks[h.chunkIdx] = 2;
      log(`packet ${h.chunkIdx + 1} ✗ too damaged to repair`, 'bad');
    }
    rx.dirty = true;
    renderChunkMap();
    updateStats();
    const done = img.okChunks;
    if (img.nChunks && done === img.nChunks && !img.complete) {
      img.complete = true;
      const secs = (performance.now() - img.t0) / 1000;
      $('rxstatus').textContent = `✅ Image complete — ${done * CHUNK} bytes in ${fmtTime(secs)}, carried by sound alone.`;
      log('image complete', 'ok');
    } else if (!img.complete) {
      $('rxstatus').textContent = `${done}/${img.nChunks || '?'} packets received. Listening…`;
    }
  },
  onDrop() {
    rx.locked = false;
    rx.pktConf = 0; rx.pktSyms = 0;
  },
  onSymbol(conf) {
    rx.conf = rx.conf * 0.8 + conf * 0.2;
    rx.pktConf = (rx.pktConf || 0) + conf;
    rx.pktSyms = (rx.pktSyms || 0) + 1;
  },
};

// Tell the user which speed suits their setup. Thresholds come from simulation:
// Turbo works when its own clarity is >= ~0.83 (fails below ~0.8), which is the
// case whenever Fast's clarity is >= ~0.97. Fast itself fails below ~0.88.
function updateAdvice(ok) {
  if (!rx.pktSyms) return;
  const c = rx.pktConf / rx.pktSyms;
  rx.pktConf = 0; rx.pktSyms = 0;
  const sid = rx.speedId;
  const key = sid === 3 ? 'turbo' : 'fsk' + sid;
  if (rx.adviceKey !== key) { rx.adviceKey = key; rx.q = c; rx.fails = 0; }
  rx.q = rx.q * 0.6 + c * 0.4;
  rx.fails = rx.fails * 0.6 + (ok ? 0 : 0.4);
  const q = rx.q;
  let msg, cls;
  if (sid === 3) {
    if (q >= 0.84 && rx.fails < 0.2) { msg = 'Turbo is working well here.'; cls = 'ok'; }
    else if (q >= 0.8 && rx.fails < 0.4) { msg = 'Turbo is borderline here. Move closer, or use 2 passes.'; cls = 'warn'; }
    else { msg = 'Too noisy or weak for Turbo. Switch the sender to Fast.'; cls = 'bad'; }
  } else if (q >= 0.97 && rx.fails < 0.2) {
    msg = sid === 2 ? 'Clean signal: Turbo should work here (about 5× faster).' : 'Clean signal: try Fast or Turbo.';
    cls = 'ok';
  } else if (sid === 2 && q >= 0.88 && rx.fails < 0.4) {
    msg = 'Good for Fast. Turbo would be unreliable at this signal level.'; cls = 'ok';
  } else if (q >= 0.88 && rx.fails < 0.4) {
    msg = `${SPEEDS[sid].name} is working.`; cls = 'ok';
  } else {
    msg = 'Weak signal: move the devices closer, raise the volume, or use Normal/Robust.'; cls = 'bad';
  }
  const el = $('advice');
  el.textContent = `${msg} (clarity ${q.toFixed(2)})`;
  el.className = 'advice ' + cls;
}

function sameImage(img, h) {
  return !!img && img.session === h.session && img.w === h.width && img.h === h.height && img.mode === h.mode;
}

// grow the packet-status array (photo mode learns the packet count from its first packet)
function growChunks(img, n) {
  if (n <= img.chunks.length) return;
  const c = new Uint8Array(n);
  c.set(img.chunks);
  img.chunks = c;
}

function newImage(h) {
  const photo = h.mode === PHOTO;
  const total = photo ? 0 : imageByteLength(h.width, h.height, h.mode);
  const nChunks = photo ? 0 : chunkCount(h.width, h.height, h.mode); // 0 = not known yet
  rx.img = {
    session: h.session, w: h.width, h: h.height, mode: h.mode, total, nChunks,
    bytes: new Uint8Array(total), have: new Uint8Array(total),
    prog: photo ? new ProgressiveImage(h.width, h.height) : null,
    chunks: new Uint8Array(nChunks), // 0 none, 1 receiving, 2 bad, 3 ok
    okChunks: 0,
    cur: -1, head: -1, t0: performance.now(), complete: false,
    small: document.createElement('canvas'),
  };
  rx.img.small.width = h.width;
  rx.img.small.height = h.height;
  rx.ok = 0; rx.bad = 0;
  $('save').disabled = false;
  log(`new image ${h.width}×${h.height} · ${MODES[h.mode].name}`);
  renderChunkMap();
  updateStats();
}

function rxFrame() {
  if (!rx.ctx) return;
  rx.wf.draw();
  rx.analyser.getFloatTimeDomainData(rx.td);
  let e = 0;
  for (const v of rx.td) e += v * v;
  const db = 10 * Math.log10(e / rx.td.length + 1e-12);
  $('mlevel').style.width = Math.max(0, Math.min(100, (db + 70) * 1.6)) + '%';
  const lock = rx.locked ? 1 : Math.min(1, (rx.receiver.lastNcc || 0) / CFG.threshold);
  $('mlock').style.width = lock * 100 + '%';
  $('mlock').style.background = rx.locked ? 'var(--accent)' : 'var(--accent2)';
  $('mconf').style.width = rx.conf * 100 + '%';
  if (rx.dirty) drawRx();
  requestAnimationFrame(rxFrame);
}

function drawRx() {
  rx.dirty = false;
  const img = rx.img;
  if (!img) return;
  const g = img.small.getContext('2d');
  const id = g.createImageData(img.w, img.h);
  if (img.mode === PHOTO) img.prog.render(id);
  else paintPixels(id, img.bytes, img.w, img.h, img.mode, img.have);
  g.putImageData(id, 0, 0);
  const c = $('rxcanvas');
  c.height = Math.round((c.width * img.h) / img.w);
  const cg = c.getContext('2d');
  cg.clearRect(0, 0, c.width, c.height);
  cg.imageSmoothingEnabled = img.mode === PHOTO;
  cg.drawImage(img.small, 0, 0, c.width, c.height);
  if (img.head >= 0) {
    // write-head cursor
    const p = Math.min(img.w * img.h - 1, img.head * pixelsPerByte(img.mode));
    const px = c.width / img.w;
    cg.fillStyle = '#58a6ff';
    cg.fillRect((p % img.w) * px, Math.floor(p / img.w) * px, px, px);
  }
  updateStats();
}

function renderChunkMap() {
  const img = rx.img;
  const el = $('chunkmap');
  if (!img) { el.innerHTML = ''; return; }
  const cls = ['', 'prov', 'bad', 'ok'];
  el.innerHTML = Array.from(img.chunks, (c, i) =>
    `<i class="${cls[c]}${i === img.cur ? ' cur' : ''}" title="packet ${i + 1}"></i>`).join('');
}

function updateStats() {
  $('sok').textContent = rx.ok;
  $('sbad').textContent = rx.bad;
  const img = rx.img;
  $('sbytes').textContent = !img ? 0 : img.mode === PHOTO ? img.okChunks * CHUNK : img.have.reduce((a, v) => a + (v === 2), 0);
}

$('rxreset').addEventListener('click', () => {
  rx.img = null; rx.ok = 0; rx.bad = 0;
  const c = $('rxcanvas');
  c.getContext('2d').clearRect(0, 0, c.width, c.height);
  renderChunkMap(); updateStats();
  $('save').disabled = true;
  $('log').innerHTML = '';
  if (rx.receiver) rx.receiver.reset();
});

$('save').addEventListener('click', () => {
  const img = rx.img;
  if (!img) return;
  const c = document.createElement('canvas');
  c.width = img.w * 8; c.height = img.h * 8;
  const g = c.getContext('2d');
  g.imageSmoothingEnabled = img.mode === PHOTO;
  g.drawImage(img.small, 0, 0, c.width, c.height);
  const a = document.createElement('a');
  a.download = 'received.png';
  a.href = c.toDataURL('image/png');
  a.click();
});

function log(msg, cls = '') {
  const li = document.createElement('li');
  li.className = cls;
  li.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  const ul = $('log');
  ul.prepend(li);
  while (ul.children.length > 60) ul.lastChild.remove();
}

function fmtTime(s) {
  s = Math.round(s);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}
