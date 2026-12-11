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
- **Modulation:** 4 parallel 16-FSK channels. Each symbol plays 4 tones at once (one per channel),
  4 bits each, so 2 bytes per symbol. The 64 tones sit 62.5 Hz apart from 1.2 to 5.1 kHz, interleaved so
  tones in the same channel are 250 Hz apart. The decoder picks the loudest tone per channel (Goertzel
  filters), so it needs no volume calibration.
- **Sync:** every packet starts with a 120 ms chirp. The receiver finds it with FFT cross-correlation
  and gets sample-accurate timing for the symbols after it. Each speed uses a different chirp shape
  (up, down, or V), so the receiver detects the speed automatically.
- **Packets:** 8-byte header (magic, session, chunk index, width, height, color mode, CRC-8) +
  48 bytes of image + CRC-16. Any packet describes the whole image, so a receiver can join mid-transmission.
- **Live drawing:** payload bytes are painted as soon as each symbol is decoded (amber in the packet map).
  The packet turns green when its CRC passes, or red if it failed. Use 2–3 passes to fill gaps.
- **Image codec:** downscaled and Floyd–Steinberg dithered to RGB332 (256 colors), 4-bit grayscale,
  or 1-bit black and white.

| Speed  | Symbol | Raw rate |
|--------|--------|----------|
| Robust | 115 ms | ~139 bit/s |
| Normal | 73 ms  | ~219 bit/s |
| Fast   | 44 ms  | ~364 bit/s |

Plain HTML + JS (`index.html`, `app.js`, `modem.js`) with no build step and no dependencies.
The microphone needs HTTPS (or localhost): `python3 -m http.server` works for local use.
