import { Transform, TransformCallback } from 'stream';
import { randomInt } from 'crypto';

// Ogg CRC: polynomial 0x04c11db7, MSB-first, initial value 0, no final XOR
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) {
      r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) : (r << 1);
      r >>>= 0;
    }
    t[i] = r;
  }
  return t;
})();

function oggCrc(buf: Buffer): number {
  let c = 0;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC_TABLE[((c >>> 24) ^ buf[i]!) & 0xff]! ^ (c << 8)) >>> 0;
  }
  return c;
}

// flags: 0x02 = BOS (first page), 0x04 = EOS (last page), 0x00 = normal
function buildPage(data: Buffer, serial: number, seq: number, granule: bigint, flags: number): Buffer {
  // Build lacing values for the segment table
  const segs: number[] = [];
  let rem = data.length;
  do {
    const s = Math.min(rem, 255);
    segs.push(s);
    rem -= s;
  } while (rem > 0 || segs[segs.length - 1] === 255); // extra 0 terminates a 255-aligned packet

  const page = Buffer.alloc(27 + segs.length + data.length, 0);
  page.write('OggS', 0, 'ascii');
  page[4] = 0;                        // stream structure version
  page[5] = flags;
  page.writeBigInt64LE(granule, 6);
  page.writeUInt32LE(serial, 14);
  page.writeUInt32LE(seq, 18);
  // bytes 22-25: CRC placeholder (already 0)
  page[26] = segs.length;
  for (let i = 0; i < segs.length; i++) page[27 + i] = segs[i]!;
  data.copy(page, 27 + segs.length);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

const OGG_HEAD = (() => {
  const b = Buffer.alloc(19);
  b.write('OpusHead', 0, 'ascii');
  b[8] = 1;                    // version
  b[9] = 2;                    // channels
  b.writeUInt16LE(3840, 10);   // pre-skip (3840 = 80ms, safe for live capture)
  b.writeUInt32LE(48000, 12);  // input sample rate
  b.writeInt16LE(0, 16);       // output gain
  b[18] = 0;                   // mapping family 0 (mono/stereo)
  return b;
})();

const OGG_TAGS = (() => {
  const vendor = Buffer.from('discord-transcriber');
  const b = Buffer.alloc(8 + 4 + vendor.length + 4);
  b.write('OpusTags', 0, 'ascii');
  b.writeUInt32LE(vendor.length, 8);
  vendor.copy(b, 12);
  b.writeUInt32LE(0, 12 + vendor.length); // 0 user comments
  return b;
})();

// A minimal valid Opus DTX (silence) packet: TOC byte only, no payload.
// TOC = 0x78 → CELT fullband, 20 ms, stereo, 1 frame.  Decoders treat a
// payload-less packet as comfort-noise / silence, which is exactly what we want
// for padding frames before and after real speech.
const OPUS_SILENCE_FRAME = Buffer.from([0x78]);

// Transform: receives one Opus packet per write(), emits a valid Ogg/Opus byte stream.
// Use writableObjectMode so pipe() doesn't coalesce packet boundaries.
export class OggOpusWriter extends Transform {
  private serial: number;
  private seq: number;
  private granule: bigint;
  private pending: Buffer | null;
  private leadingFrames: number; // silence frames to prepend before first real packet

  constructor(leadingSilenceMs = 0) {
    super({ writableObjectMode: true });
    this.serial = randomInt(0, 0xffffffff);
    this.seq = 0;
    this.granule = 0n;
    this.pending = null;
    // Each Opus frame = 20 ms, so divide by 20 and round up
    this.leadingFrames = Math.ceil(leadingSilenceMs / 20);

    this.push(buildPage(OGG_HEAD, this.serial, this.seq++, 0n, 0x02)); // BOS
    this.push(buildPage(OGG_TAGS, this.serial, this.seq++, 0n, 0x00));
  }

  _transform(packet: Buffer, _enc: string, cb: TransformCallback): void {
    // Prepend leading silence before the very first real packet
    while (this.leadingFrames > 0) {
      this.granule += 960n;
      this.push(buildPage(OPUS_SILENCE_FRAME, this.serial, this.seq++, this.granule, 0x00));
      this.leadingFrames--;
    }

    if (this.pending) {
      this.granule += 960n; // one 20 ms Opus frame = 960 samples @ 48 kHz
      this.push(buildPage(this.pending, this.serial, this.seq++, this.granule, 0x00));
    }
    this.pending = packet;
    cb();
  }

  _flush(cb: TransformCallback): void {
    // Last packet gets the EOS flag
    const last = this.pending ?? Buffer.alloc(0);
    this.granule += this.pending ? 960n : 0n;
    this.push(buildPage(last, this.serial, this.seq++, this.granule, 0x04));
    this.pending = null;
    cb();
  }
}
