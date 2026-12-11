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
- **Photo codec (default):** a progressive, JPEG-style format (`codec.js`). The image is converted to
  YCbCr with 4:2:0 chroma, split into 8×8 DCT blocks and quantized by a quality setting. Coefficients
  go out in layers: all the block averages first, then finer and finer detail. Every packet decodes
  on its own, so the whole picture appears as a mosaic after the first packet or two and sharpens as
  the rest arrive. A lost packet only blurs the blocks it carried. A 128×96 full-color photo is
  ~14 packets, versus 128 for raw 8-bit pixels.
- **Raw modes:** downscaled and Floyd–Steinberg dithered to RGB332 (256 colors), 4-bit grayscale,
  or 1-bit black and white, painted byte by byte as each symbol is decoded.
- **Modulation (Robust/Normal/Fast):** 8 parallel 16-FSK channels. Each symbol plays one tone per
  channel, each carrying 4 bits. 128 tones 46.875 Hz apart from 1 to 7 kHz, interleaved so tones
  within a channel are 375 Hz apart. The decoder picks the loudest tone per channel (Goertzel filters).
  Very tolerant of noise.
- **Modulation (Turbo):** multi-carrier DQPSK (OFDM-style) on the same 128 frequencies. Every carrier
  plays at once and carries 2 bits as a phase change from the previous symbol, so 32 bytes per symbol.
  Differential phase cancels the room's own phase response; a line fitted to the leftover phase error
  removes clock drift. Eight packets share one chirp and one phase-reference symbol. It needs a
  cleaner signal than FSK (roughly 10 dB more), so the receiver shows advice on which speed your
  setup can handle.
- **Orthogonal tones:** the analysis window is a whole number of 1/46.875 Hz periods, so with a
  rectangular window all tones are orthogonal (as in OFDM) and don't leak into each other. A short
  guard before each window absorbs echoes of the previous symbol.
- **Sync:** every packet starts with an 80 ms chirp. The receiver finds it with FFT cross-correlation
  and gets sample-accurate timing. Each speed has its own chirp shape (up, down, up-down, down-up),
  so the receiver detects the speed automatically.
- **Packets:** 8-byte header (magic, session, packet index, width, height, mode, CRC-8) + 96-byte
  payload + CRC-16 + 22 Reed–Solomon parity bytes (repairs up to 11 wrong bytes per packet).

| Speed  | Modulation        | Raw rate     | 128×96 color photo | Needs         |
|--------|-------------------|--------------|--------------------|---------------|
| Turbo  | 128-carrier DQPSK | ~4600 bit/s  | ~4–6 s             | clean signal  |
| Fast   | 8 × 16-FSK        | ~990 bit/s   | ~17–23 s           | normal room   |
| Normal | 8 × 16-FSK        | ~545 bit/s   | ~30–40 s           | noisier room  |
| Robust | 8 × 16-FSK        | ~290 bit/s   | ~55–70 s           | far / noisy   |

All speeds stay within 1–7 kHz, which phone and laptop speakers reproduce well.

Plain HTML + JS (`index.html`, `app.js`, `modem.js`, `codec.js`, `rs.js`) with no build step and no
dependencies. The microphone needs HTTPS (or localhost): `python3 -m http.server` works for local use.
