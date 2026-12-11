# Sound Transfer

Send an image from one device to another using nothing but sound. One browser plays the image
as tones through its speaker; another listens with its microphone and draws the picture as each
byte arrives.

**Live:** https://randyjcrowley.github.io/sound-transfer/

## Try it
1. Open the site on two devices (or two tabs on one laptop).
2. Receiver: **Receive → Start listening** (allow the microphone).
3. Sender: **Send →** pick an image (or use the sample/camera) **→ Transmit**.
4. Keep the speaker near the mic with the volume up. Watch the image fill in, pixel by pixel.

## How it works
- **Modulation:** 8 parallel 16-FSK channels. Each symbol plays 8 tones at once (one per channel),
  4 bits each, so 4 bytes per symbol. The 128 tones sit 46.875 Hz apart from 1 to 7 kHz, interleaved so
  tones in the same channel are 375 Hz apart. The decoder picks the loudest tone per channel (Goertzel
  filters), so it needs no volume calibration.
- **Orthogonal tones:** the analysis window is a whole number of 1/46.875 Hz periods, so with a
  rectangular window all 128 tones are orthogonal (as in OFDM) and don't leak into each other. A short
  guard before each window absorbs echoes of the previous symbol.
- **Sync:** every packet starts with an 80 ms chirp. The receiver finds it with FFT cross-correlation
  and gets sample-accurate timing for the symbols after it. Each speed uses a different chirp shape
  (up, down, or V), so the receiver detects the speed automatically.
- **Packets:** 8-byte header (magic, session, chunk index, width, height, color mode, CRC-8) +
  96 bytes of image + CRC-16 + 22 Reed–Solomon parity bytes (repairs up to 11 wrong bytes per packet).
  Any packet describes the whole image, so a receiver can join mid-transmission.
- **Live drawing:** payload bytes are painted as soon as each symbol is decoded (amber in the packet map).
  The packet turns green once it passes error correction and its CRC, or red if it was too damaged.
  Use 2–3 passes to fill gaps.
- **Image codec:** downscaled and Floyd–Steinberg dithered to RGB332 (256 colors), 4-bit grayscale,
  or 1-bit black and white.

| Speed  | Symbol  | Raw rate   | 64×48 gray | 64×48 color |
|--------|---------|------------|------------|-------------|
| Fast   | 32 ms   | ~990 bit/s | ~20 s      | ~40 s       |
| Normal | 59 ms   | ~545 bit/s | ~33 s      | ~66 s       |
| Robust | 110 ms  | ~290 bit/s | ~59 s      | ~118 s      |

Plain HTML + JS (`index.html`, `app.js`, `modem.js`, `rs.js`) with no build step and no dependencies.
The microphone needs HTTPS (or localhost): `python3 -m http.server` works for local use.
