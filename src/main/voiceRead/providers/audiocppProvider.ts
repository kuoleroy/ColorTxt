/**
 * audio.cpp 通用本地引擎：一个进程按需加载多个 GGUF 模型，OpenAI 兼容接口。
 *
 * 配置读取 userData/audiocpp-tts.json（可用 engineConfig.audiocppConfigPath 覆盖）：
 * {
 *   "engineExe": "D:\\models\\audiocpp_server.exe",
 *   "baseUrl": "http://127.0.0.1:18999",
 *   "models": [
 *     { "id": "qwen3-tts-0.6b", "family": "qwen3_tts", "label": "Qwen3-TTS 0.6B",
 *       "path": "D:\\models\\qwen3_tts_0.6b_q8.gguf", "size": "0.6B" }
 *   ],
 *   "voiceRef": "",
 *   "referenceText": "",
 *   "defaultModel": "",
 *   "ffmpegPath": ""
 * }
 *
 * 服务未在线且配置了 engineExe 时，会写入引擎配置并拉起 audiocpp_server。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import { arrayBufferForIpc } from "@shared/voiceReadIpcSerialize";
import type { VoiceReadEngineConfig } from "@shared/voiceReadEngineConfig";
import type {
  VoiceReadHealthCheckResult,
  VoiceReadSynthesisRequest,
  VoiceReadSynthesisResult,
  VoiceReadVoiceOption,
} from "@shared/voiceReadSynthesis";
import type { VoiceReadTtsProvider } from "./types";

const ENGINE_ID = "audiocpp" as const;
const DEFAULT_BASE_URL = "http://127.0.0.1:18999";
const DEFAULT_PORT = 18999;
const REQUEST_TIMEOUT_MS = 600_000;
const STARTUP_TIMEOUT_MS = 180_000;
const MAX_CHARS_PER_REQUEST = 200;

type AudiocppModel = {
  id: string;
  family: string;
  path: string;
  label?: string;
  size?: string;
  task?: string;
};

type AudiocppConfig = {
  engineExe: string;
  baseUrl: string;
  port: number;
  models: AudiocppModel[];
  voiceRef: string;
  referenceText: string;
  defaultModel: string;
  ffmpegPath: string;
  maxCharsPerRequest: number;
};

const DEFAULT_MODELS: AudiocppModel[] = [];

function configPath(override?: string): string {
  if (override?.trim()) return override.trim();
  return path.join(app.getPath("userData"), "audiocpp-tts.json");
}

function log(msg: string): void {
  try {
    const p = path.join(app.getPath("userData"), "audiocpp-tts.log");
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    try {
      if (fs.statSync(p).size > 262_144) fs.writeFileSync(p, "");
    } catch {
      // 忽略
    }
    fs.appendFileSync(p, line);
  } catch {
    // 忽略
  }
}

function normalizeModel(raw: unknown): AudiocppModel | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const id = typeof m.id === "string" ? m.id.trim() : "";
  const family = typeof m.family === "string" ? m.family.trim() : "";
  const modelPath = typeof m.path === "string" ? m.path.trim() : "";
  if (!id || !family || !modelPath) return null;
  return {
    id,
    family,
    path: modelPath,
    label: typeof m.label === "string" ? m.label : undefined,
    size: typeof m.size === "string" ? m.size : undefined,
    task: typeof m.task === "string" ? m.task : undefined,
  };
}

function readConfig(override?: string): AudiocppConfig {
  const file = configPath(override);
  const fallback: AudiocppConfig = {
    engineExe: "",
    baseUrl: DEFAULT_BASE_URL,
    port: DEFAULT_PORT,
    models: DEFAULT_MODELS,
    voiceRef: "",
    referenceText: "",
    defaultModel: "",
    ffmpegPath: "",
    maxCharsPerRequest: MAX_CHARS_PER_REQUEST,
  };
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    const models = Array.isArray(raw.models)
      ? raw.models
          .map(normalizeModel)
          .filter((m): m is AudiocppModel => m !== null)
      : [];
    return {
      engineExe: typeof raw.engineExe === "string" ? raw.engineExe : "",
      baseUrl:
        (typeof raw.baseUrl === "string" && raw.baseUrl.trim()) ||
        DEFAULT_BASE_URL,
      port: Number(raw.port) || DEFAULT_PORT,
      models,
      voiceRef: typeof raw.voiceRef === "string" ? raw.voiceRef : "",
      referenceText:
        typeof raw.referenceText === "string" ? raw.referenceText : "",
      defaultModel:
        typeof raw.defaultModel === "string" ? raw.defaultModel : "",
      ffmpegPath: typeof raw.ffmpegPath === "string" ? raw.ffmpegPath : "",
      maxCharsPerRequest: Math.max(
        60,
        Number(raw.maxCharsPerRequest) || MAX_CHARS_PER_REQUEST,
      ),
    };
  } catch {
    return fallback;
  }
}

/** 首次使用且没有配置文件时生成模板，方便新机器直接改路径 */
function ensureConfigTemplate(override?: string): void {
  const file = configPath(override);
  if (fs.existsSync(file)) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          engineExe: "",
          baseUrl: DEFAULT_BASE_URL,
          port: DEFAULT_PORT,
          models: [],
          voiceRef: "",
          referenceText: "",
          defaultModel: "",
          ffmpegPath: "",
          maxCharsPerRequest: MAX_CHARS_PER_REQUEST,
        },
        null,
        2,
      ),
      "utf8",
    );
    log(`created config template ${file}`);
  } catch (e) {
    log(`create template failed ${e instanceof Error ? e.message : e}`);
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function endpoint(cfg: AudiocppConfig, suffix: string): string {
  return `${cfg.baseUrl.replace(/\/+$/, "")}${suffix}`;
}

async function request(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(1000, timeoutMs));
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function isHealthy(
  cfg: AudiocppConfig,
  timeoutMs = 2000,
): Promise<boolean> {
  try {
    const r = await request(endpoint(cfg, "/v1/models"), {}, timeoutMs);
    return r.ok;
  } catch {
    return false;
  }
}

function engineConfigBody(cfg: AudiocppConfig): Record<string, unknown> {
  return {
    backend: "cuda",
    device: 0,
    host: "127.0.0.1",
    port: cfg.port,
    threads: 8,
    idle_unload_ms: 600_000,
    lazy_load: true,
    log_request_body: false,
    max_loaded_models: 1,
    max_request_body_bytes: 8_388_608,
    models: cfg.models.map((m) => ({
      family: m.family,
      id: m.id,
      mode: "offline",
      task: m.task || "tts",
      path: m.path,
    })),
  };
}

function writeEngineConfig(cfg: AudiocppConfig, override?: string): string {
  const target = path.join(
    path.dirname(configPath(override)),
    "audiocpp-engine.json",
  );
  const text = JSON.stringify(engineConfigBody(cfg), null, 1);
  try {
    let previous = "";
    try {
      previous = fs.readFileSync(target, "utf8");
    } catch {
      // 不存在
    }
    if (previous !== text) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text, "utf8");
      log(`engine config written ${target} models=${cfg.models.length}`);
    }
  } catch (e) {
    log(`engine config write failed ${e instanceof Error ? e.message : e}`);
  }
  return target;
}

let child: ReturnType<typeof spawn> | null = null;

async function ensureServer(
  cfg: AudiocppConfig,
  override?: string,
): Promise<void> {
  if (await isHealthy(cfg)) return;
  const alive = child && child.exitCode === null && !child.killed;
  if (!alive) {
    if (!cfg.engineExe || !fs.existsSync(cfg.engineExe)) {
      throw new Error(
        `找不到 audio.cpp 引擎：${cfg.engineExe || "(未配置)"}。请在 audiocpp-tts.json 里填写 engineExe，或手动启动服务。`,
      );
    }
    const engineConfig = writeEngineConfig(cfg, override);
    log(`spawn ${cfg.engineExe} --config ${engineConfig}`);
    child = spawn(cfg.engineExe, ["--config", engineConfig], {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    });
    try {
      child.unref();
    } catch {
      // 忽略
    }
    child.on("error", (e) => log(`engine error ${e.message}`));
    child.on("exit", (code, sig) =>
      log(`engine exit code=${code} sig=${sig}`),
    );
  }
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(500);
    if (await isHealthy(cfg)) {
      log("engine ready");
      return;
    }
  }
  throw new Error(
    `audio.cpp 引擎启动超时（${Math.round(STARTUP_TIMEOUT_MS / 1000)} 秒），详见 audiocpp-tts.log`,
  );
}

type WavInfo = {
  chunks: Buffer[];
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bits: number;
};

function parseWav(buf: Buffer): WavInfo | null {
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

function joinWav(buffers: Buffer[]): Buffer {
  if (buffers.length === 0) throw new Error("没有可拼接的音频");
  if (buffers.length === 1) return buffers[0];
  const infos = buffers.map(parseWav);
  if (infos.some((i) => i === null)) return buffers[0];
  const first = infos[0] as WavInfo;
  const same = infos.every(
    (i) =>
      i !== null &&
      i.sampleRate === first.sampleRate &&
      i.channels === first.channels &&
      i.bits === first.bits &&
      i.audioFormat === first.audioFormat,
  );
  if (!same) return buffers[0];
  const data = Buffer.concat((infos as WavInfo[]).flatMap((i) => i.chunks));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(first.audioFormat, 20);
  header.writeUInt16LE(first.channels, 22);
  header.writeUInt32LE(first.sampleRate, 24);
  const blockAlign = first.channels * Math.max(1, Math.round(first.bits / 8));
  header.writeUInt32LE(first.sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(first.bits, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function wavSeconds(buf: Buffer): number {
  const info = parseWav(buf);
  if (!info) return 0;
  const bytes = info.chunks.reduce((n, c) => n + c.length, 0);
  const bps =
    info.sampleRate * info.channels * Math.max(1, Math.round(info.bits / 8));
  return bps > 0 ? bytes / bps : 0;
}

function splitText(text: string, max: number): string[] {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return [];
  if (t.length <= max) return [t];
  const parts: string[] = [];
  let buf = "";
  const segments = t.split(/(?<=[。！？!?；;…])/u);
  for (const s of segments) {
    if (!s) continue;
    if ((buf + s).length <= max) {
      buf += s;
      continue;
    }
    if (buf) {
      parts.push(buf);
      buf = "";
    }
    if (s.length <= max) {
      buf = s;
      continue;
    }
    for (let i = 0; i < s.length; i += max) {
      parts.push(s.slice(i, i + max));
    }
  }
  if (buf) parts.push(buf);
  return parts;
}

async function synthesizeOnce(
  cfg: AudiocppConfig,
  modelId: string,
  text: string,
): Promise<Buffer> {
  const body: Record<string, unknown> = {
    model: modelId,
    input: text,
    response_format: "wav",
  };
  if (cfg.voiceRef) body.voice_ref = cfg.voiceRef;
  if (cfg.referenceText) body.reference_text = cfg.referenceText;
  const r = await request(
    endpoint(cfg, "/v1/audio/speech"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    REQUEST_TIMEOUT_MS,
  );
  if (!r.ok) {
    let detail = "";
    try {
      const raw = await r.text();
      try {
        const parsed = JSON.parse(raw) as {
          error?: { message?: string } | string;
          detail?: string;
        };
        const err = parsed.error;
        detail =
          (typeof err === "string" ? err : err?.message) || parsed.detail || raw;
      } catch {
        detail = raw;
      }
    } catch {
      // 忽略
    }
    throw new Error(
      `本地模型合成失败 HTTP ${r.status}${detail ? `：${detail.slice(0, 300)}` : ""}`,
    );
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length) throw new Error("本地模型未返回音频数据");
  return buf;
}

/** 用 ffmpeg atempo 调整语速；没有 ffmpeg 时保持原速 */
function applyTempo(
  cfg: AudiocppConfig,
  wav: Buffer,
  factor: number,
): Promise<Buffer> {
  return new Promise((resolve) => {
    if (!cfg.ffmpegPath || !fs.existsSync(cfg.ffmpegPath)) {
      log("ffmpeg missing, skip atempo");
      resolve(wav);
      return;
    }
    const args = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      "pipe:0",
      "-filter:a",
      `atempo=${factor.toFixed(3)}`,
      "-f",
      "wav",
      "pipe:1",
    ];
    const p = spawn(cfg.ffmpegPath, args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d: Buffer) => chunks.push(d));
    p.stderr.on("data", (d: Buffer) => {
      if (err.length < 800) err += String(d);
    });
    p.on("error", (e) => {
      log(`ffmpeg error ${e.message}`);
      resolve(wav);
    });
    p.on("close", (code) => {
      if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
      else {
        log(`ffmpeg atempo failed code=${code} ${err.slice(0, 200)}`);
        resolve(wav);
      }
    });
    try {
      p.stdin.end(wav);
    } catch {
      resolve(wav);
    }
  });
}

let chain: Promise<unknown> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export const audiocppTtsProvider: VoiceReadTtsProvider = {
  engineId: ENGINE_ID,

  async synthesize(
    req: VoiceReadSynthesisRequest,
    signal: AbortSignal,
  ): Promise<VoiceReadSynthesisResult> {
    const cfg = readConfig(req.engineConfig.audiocppConfigPath);
    const text = req.text.replace(/\s+/g, " ").trim();
    if (!text) throw new Error("合成文本为空");
    if (cfg.models.length === 0) {
      throw new Error(
        "还没有配置任何 audio.cpp 模型，请在 audiocpp-tts.json 的 models 里填写模型路径",
      );
    }
    const wanted = req.voiceId.trim() || cfg.defaultModel;
    const picked =
      cfg.models.find((m) => m.id === wanted) ?? cfg.models[0];
    const rate = Number.isFinite(req.rate) && req.rate > 0 ? req.rate : 1;
    const speed = Math.max(0.5, Math.min(2, rate));

    return enqueue(async () => {
      if (signal.aborted) throw new Error("interrupted");
      await ensureServer(cfg, req.engineConfig.audiocppConfigPath);
      if (signal.aborted) throw new Error("interrupted");
      const parts = splitText(text, cfg.maxCharsPerRequest);
      const expectedSecs = text.replace(/\s/g, "").length / 5;
      let best: Buffer | null = null;
      // 本地小模型偶发漏读，重试取较长结果
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const buffers: Buffer[] = [];
        for (const part of parts) {
          if (signal.aborted) throw new Error("interrupted");
          buffers.push(await synthesizeOnce(cfg, picked.id, part));
        }
        if (signal.aborted) throw new Error("interrupted");
        const joined = joinWav(buffers);
        const secs = wavSeconds(joined);
        if (!best || secs > wavSeconds(best)) best = joined;
        if (secs >= expectedSecs * 0.45) break;
        log(
          `short output attempt=${attempt} secs=${secs.toFixed(2)} expected~${expectedSecs.toFixed(1)} model=${picked.id}`,
        );
        await sleep(1500);
      }
      if (!best) throw new Error("本地模型没有返回可用音频");
      let wav = best;
      if (Math.abs(speed - 1) > 0.02) {
        wav = await applyTempo(cfg, wav, speed);
      }
      const out = new Uint8Array(wav.length);
      out.set(wav);
      return { format: "wav", data: arrayBufferForIpc(out.buffer) };
    });
  },

  async listVoices(
    config: VoiceReadEngineConfig,
    _signal?: AbortSignal,
  ): Promise<VoiceReadVoiceOption[]> {
    const cfg = readConfig(config.audiocppConfigPath);
    if (cfg.models.length === 0) ensureConfigTemplate(config.audiocppConfigPath);
    return cfg.models.map((m) => ({
      id: m.id,
      label: m.label || m.id,
      description: `audio.cpp · ${m.family}${m.size ? ` · ${m.size}` : ""}`,
    }));
  },

  async healthCheck(
    config: VoiceReadEngineConfig,
    _signal?: AbortSignal,
  ): Promise<VoiceReadHealthCheckResult> {
    const cfg = readConfig(config.audiocppConfigPath);
    if (cfg.models.length === 0) {
      ensureConfigTemplate(config.audiocppConfigPath);
      return {
        ok: false,
        message: `未配置模型。已生成模板：${configPath(config.audiocppConfigPath)}，请填入 models 后重试。`,
      };
    }
    try {
      if (await isHealthy(cfg)) {
        return {
          ok: true,
          message: `audio.cpp 引擎在线（${cfg.baseUrl}，已配置 ${cfg.models.length} 个模型）`,
        };
      }
      await ensureServer(cfg, config.audiocppConfigPath);
      return {
        ok: true,
        message: `已启动 audio.cpp 引擎（${cfg.baseUrl}），首次合成需加载模型，约 20–45 秒`,
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },
};
