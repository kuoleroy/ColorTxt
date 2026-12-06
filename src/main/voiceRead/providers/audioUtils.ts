/**
 * 本地 TTS 引擎共用的 WAV 处理与文本切分。
 *
 * 设计要点（两者都直接影响「朗读是否连贯」）：
 *   1. 切点只落在语言边界上：句末标点 → 句内标点 → ICU 词边界，从不按字数硬切。
 *   2. 拼接前裁掉每段首尾静音，否则分段合成的停顿会叠加成明显卡顿。
 */

export type WavInfo = {
  chunks: Buffer[];
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bits: number;
};

export function parseWav(buf: Buffer): WavInfo | null {
  if (
    buf.length < 44 ||
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return null;
  }
  let off = 12;
  const info: WavInfo = {
    chunks: [],
    audioFormat: 1,
    channels: 0,
    sampleRate: 0,
    bits: 0,
  };
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const start = off + 8;
    if (id === "fmt ") {
      info.audioFormat = buf.readUInt16LE(start);
      info.channels = buf.readUInt16LE(start + 2);
      info.sampleRate = buf.readUInt32LE(start + 4);
      info.bits = buf.readUInt16LE(start + 14);
    } else if (id === "data") {
      info.chunks.push(buf.subarray(start, Math.min(start + size, buf.length)));
    }
    off = start + size + (size % 2);
  }
  if (!info.sampleRate || !info.channels) return null;
  return info;
}

/** 按给定采样规格包 44 字节 WAV 头 */
export function wrapWav(info: WavInfo, data: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(info.audioFormat, 20);
  header.writeUInt16LE(info.channels, 22);
  header.writeUInt32LE(info.sampleRate, 24);
  const blockAlign = info.channels * Math.max(1, Math.round(info.bits / 8));
  header.writeUInt32LE(info.sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(info.bits, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** 静音判定阈值 ≈ -40 dBFS */
const SILENCE_ABS = 300;
/**
 * 每端保留的静音余量。
 * 段内切点通常落在句号，120ms x2 ≈ 240ms，接近自然的句间停顿。
 */
const SILENCE_KEEP_MS = 120;

/**
 * 裁掉首尾静音（每端保留 60ms），返回 PCM。
 * 分段合成时每段都会自带尾部静音，直接拼接会叠成明显停顿。
 */
export function trimEdgeSilence(info: WavInfo): Buffer {
  const pcm =
    info.chunks.length === 1
      ? info.chunks[0]!
      : Buffer.concat(info.chunks as Buffer[]);
  if (info.audioFormat !== 1 || info.bits !== 16 || !pcm.length) return pcm;
  const frame = Math.max(1, info.channels * 2);
  const frames = Math.floor(pcm.length / frame);
  if (frames < 2) return pcm;
  const loudAt = (i: number): boolean => {
    const off = i * frame;
    for (let c = 0; c < info.channels; c++) {
      if (Math.abs(pcm.readInt16LE(off + c * 2)) > SILENCE_ABS) return true;
    }
    return false;
  };
  let start = 0;
  while (start < frames && !loudAt(start)) start++;
  if (start >= frames) return pcm; // 整段静音，原样返回
  let end = frames - 1;
  while (end > start && !loudAt(end)) end--;
  if (start === 0 && end === frames - 1) return pcm;
  const keep = Math.max(
    1,
    Math.floor((info.sampleRate * SILENCE_KEEP_MS) / 1000),
  );
  start = Math.max(0, start - keep);
  end = Math.min(frames - 1, end + keep);
  return pcm.subarray(start * frame, (end + 1) * frame);
}

/** 把多段 WAV 拼成一个（拼接前裁静音）；参数不一致时退回第一段 */
export function joinWav(buffers: Buffer[]): Buffer {
  if (buffers.length === 0) throw new Error("没有可拼接的音频");
  if (buffers.length === 1) return buffers[0]!;
  const infos = buffers.map(parseWav);
  if (infos.some((i) => i === null)) return buffers[0]!;
  const first = infos[0] as WavInfo;
  const same = infos.every(
    (i) =>
      i !== null &&
      i.sampleRate === first.sampleRate &&
      i.channels === first.channels &&
      i.bits === first.bits &&
      i.audioFormat === first.audioFormat,
  );
  if (!same) return buffers[0]!;
  const data = Buffer.concat((infos as WavInfo[]).map(trimEdgeSilence));
  return wrapWav(first, data);
}

let wordSegmenterCache: Intl.Segmenter | null | undefined;

/** ICU 中文词边界（Node 内置，无额外依赖）；不可用时返回 null */
function wordSegmenter(): Intl.Segmenter | null {
  if (wordSegmenterCache !== undefined) return wordSegmenterCache;
  try {
    wordSegmenterCache = new Intl.Segmenter("zh", { granularity: "word" });
  } catch {
    wordSegmenterCache = null;
  }
  return wordSegmenterCache;
}

/** 仅在词边界处断开，避免把「工作人员」拆成两次合成 */
function splitByWordBoundary(text: string, max: number): string[] {
  const seg = wordSegmenter();
  const pieces = seg
    ? Array.from(seg.segment(text), (s) => s.segment)
    : Array.from(text);
  const out: string[] = [];
  let buf = "";
  for (const w of pieces) {
    if ((buf + w).length <= max) {
      buf += w;
      continue;
    }
    if (buf) out.push(buf);
    if (w.length > max) {
      for (let i = 0; i < w.length; i += max) out.push(w.slice(i, i + max));
      buf = "";
    } else {
      buf = w;
    }
  }
  if (buf) out.push(buf);
  return out.filter(Boolean);
}

/** 超长单句：先按句内标点（逗号顿号冒号），仍超长才退到词边界 */
function splitClauses(text: string, max: number): string[] {
  const out: string[] = [];
  let buf = "";
  for (const c of text.split(/(?<=[，、：,:])/u).filter(Boolean)) {
    if ((buf + c).length <= max) {
      buf += c;
      continue;
    }
    if (buf) out.push(buf);
    if (c.length > max) {
      out.push(...splitByWordBoundary(c, max));
      buf = "";
    } else {
      buf = c;
    }
  }
  if (buf.trim()) out.push(buf);
  return out.filter(Boolean);
}

/**
 * 三级切分：句末标点 → 句内标点 → 词边界。
 * 不做纯字数硬切，保证每个切点都落在语言边界上。
 */
export function splitText(text: string, max: number): string[] {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return [];
  if (t.length <= max) return [t];
  const out: string[] = [];
  let buf = "";
  for (const s of t.split(/(?<=[。！？!?；;…])/u).filter(Boolean)) {
    if ((buf + s).length <= max) {
      buf += s;
      continue;
    }
    if (buf) out.push(buf);
    if (s.length > max) {
      out.push(...splitClauses(s, max));
      buf = "";
    } else {
      buf = s;
    }
  }
  if (buf.trim()) out.push(buf);
  return out.filter(Boolean);
}
