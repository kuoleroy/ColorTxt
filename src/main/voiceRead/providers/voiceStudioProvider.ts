/**
 * VoiceStudio 本地语音引擎（audio.cpp 内核，OpenAI 兼容接口）。
 *
 * 默认连接 http://127.0.0.1:3900：
 *   POST /v1/audio/speech  { model, input, voice, response_format, speed }
 *   GET  /profiles         音色（克隆 / 设计）列表
 *   GET  /health           存活探测
 *
 * 服务已在线时直接使用；不在线且配置了可执行文件路径时自动拉起。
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
import { joinWav, splitText } from "./audioUtils";

const ENGINE_ID = "voiceStudio" as const;
const DEFAULT_BASE_URL = "http://127.0.0.1:3900";
const DEFAULT_APP_PATH = "C:\\Program Files\\VoiceStudio\\VoiceStudio.exe";
const DEFAULT_MODEL = "tts-1";
const REQUEST_TIMEOUT_MS = 600_000;
const STARTUP_TIMEOUT_MS = 150_000;
/**
 * 单次请求字数上限。
 * 彩读渲染层最大切段为 250 汉字（VOICE_READ_CHUNK_UNITS_DEFAULT 500 单位 ÷ 2），
 * 此处留足余量，避免同一句被二次切分导致语调重启。
 */
const MAX_CHARS_PER_REQUEST = 400;

type VoiceStudioConfig = {
  baseUrl: string;
  appPath: string;
  model: string;
  maxCharsPerRequest: number;
};

function resolveConfig(config?: VoiceReadEngineConfig): VoiceStudioConfig {
  return {
    baseUrl: (config?.voiceStudioBaseUrl?.trim() || DEFAULT_BASE_URL).replace(
      /\/+$/,
      "",
    ),
    appPath: config?.voiceStudioAppPath?.trim() || DEFAULT_APP_PATH,
    model: DEFAULT_MODEL,
    maxCharsPerRequest: MAX_CHARS_PER_REQUEST,
  };
}

function logPath(): string {
  try {
    return path.join(app.getPath("userData"), "voicestudio-tts.log");
  } catch {
    return "";
  }
}

function log(msg: string): void {
  const p = logPath();
  if (!p) return;
  try {
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    try {
      if (fs.statSync(p).size > 262_144) fs.writeFileSync(p, "");
    } catch {
      // 日志文件不存在时忽略
    }
    fs.appendFileSync(p, line);
  } catch {
    // 日志失败不影响主流程
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function endpoint(cfg: VoiceStudioConfig, suffix: string): string {
  return `${cfg.baseUrl}${suffix}`;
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
  cfg: VoiceStudioConfig,
  timeoutMs = 2500,
): Promise<boolean> {
  try {
    const r = await request(endpoint(cfg, "/health"), {}, timeoutMs);
    return r.ok;
  } catch {
    return false;
  }
}

let child: ReturnType<typeof spawn> | null = null;

async function ensureServer(cfg: VoiceStudioConfig): Promise<void> {
  if (await isHealthy(cfg)) return;
  const alive = child && child.exitCode === null && !child.killed;
  if (!alive) {
    if (!cfg.appPath || !fs.existsSync(cfg.appPath)) {
      throw new Error(
        `VoiceStudio 未运行，且找不到程序：${cfg.appPath || "(未配置)"}。请在设置里填写 VoiceStudio 程序路径，或手动启动它。`,
      );
    }
    log(`spawn ${cfg.appPath}`);
    child = spawn(cfg.appPath, [], {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    });
    try {
      child.unref();
    } catch {
      // unref 失败不影响
    }
    child.on("error", (e) => log(`app error ${e.message}`));
  }
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(500);
    if (await isHealthy(cfg)) {
      log("server ready");
      return;
    }
  }
  throw new Error(
    `VoiceStudio 启动超时（${Math.round(STARTUP_TIMEOUT_MS / 1000)} 秒），详见 voicestudio-tts.log`,
  );
}

async function synthesizeOnce(
  cfg: VoiceStudioConfig,
  voiceId: string,
  text: string,
  speed: number,
): Promise<Buffer> {
  const body: Record<string, unknown> = {
    model: cfg.model,
    input: text,
    voice: voiceId,
    response_format: "wav",
  };
  if (speed && Math.abs(speed - 1) > 0.01) {
    body.speed = Number(speed.toFixed(3));
  }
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
          (typeof err === "string" ? err : err?.message) ||
          parsed.detail ||
          raw;
      } catch {
        detail = raw;
      }
    } catch {
      // 读取错误体失败时忽略
    }
    throw new Error(
      `VoiceStudio 合成失败 HTTP ${r.status}${detail ? `：${detail.slice(0, 300)}` : ""}`,
    );
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length) throw new Error("VoiceStudio 未返回音频数据");
  return buf;
}

/** 本地引擎串行执行，避免显存/进程被打爆 */
let chain: Promise<unknown> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export const voiceStudioTtsProvider: VoiceReadTtsProvider = {
  engineId: ENGINE_ID,

  async synthesize(
    req: VoiceReadSynthesisRequest,
    signal: AbortSignal,
  ): Promise<VoiceReadSynthesisResult> {
    const cfg = resolveConfig(req.engineConfig);
    const text = req.text.replace(/\s+/g, " ").trim();
    if (!text) throw new Error("合成文本为空");
    const rate = Number.isFinite(req.rate) && req.rate > 0 ? req.rate : 1;
    const speed = Math.max(0.5, Math.min(2, rate));
    const voiceId = req.voiceId.trim();
    if (!voiceId) {
      throw new Error("未选择 VoiceStudio 音色，请先在设置里选择或克隆一个音色");
    }

    return enqueue(async () => {
      if (signal.aborted) throw new Error("interrupted");
      await ensureServer(cfg);
      if (signal.aborted) throw new Error("interrupted");
      const parts = splitText(text, cfg.maxCharsPerRequest);
      const buffers: Buffer[] = [];
      for (const part of parts) {
        if (signal.aborted) throw new Error("interrupted");
        buffers.push(await synthesizeOnce(cfg, voiceId, part, speed));
      }
      if (signal.aborted) throw new Error("interrupted");
      const wav = joinWav(buffers);
      const out = new Uint8Array(wav.length);
      out.set(wav);
      return { format: "wav", data: arrayBufferForIpc(out.buffer) };
    });
  },

  async listVoices(
    config: VoiceReadEngineConfig,
    _signal?: AbortSignal,
  ): Promise<VoiceReadVoiceOption[]> {
    const cfg = resolveConfig(config);
    try {
      const r = await request(endpoint(cfg, "/profiles"), {}, 4000);
      if (!r.ok) return [];
      const list = (await r.json()) as Array<{
        id?: string;
        name?: string;
        language?: string;
        kind?: string;
      }>;
      if (!Array.isArray(list)) return [];
      return list
        .filter((p) => Boolean(p?.id))
        .map((p) => ({
          id: String(p.id),
          label: `${p.name || p.id}${p.language ? ` · ${p.language}` : ""}`,
          locale: p.language,
          description:
            p.kind === "design" ? "VoiceStudio 设计音色" : "VoiceStudio 克隆音色",
        }));
    } catch (e) {
      log(`listVoices failed ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  },

  async healthCheck(
    config: VoiceReadEngineConfig,
    _signal?: AbortSignal,
  ): Promise<VoiceReadHealthCheckResult> {
    const cfg = resolveConfig(config);
    try {
      if (await isHealthy(cfg)) {
        return { ok: true, message: `VoiceStudio 在线（${cfg.baseUrl}）` };
      }
      await ensureServer(cfg);
      return {
        ok: true,
        message: `已启动 VoiceStudio（${cfg.baseUrl}）。首次合成需加载模型，约 10–30 秒。`,
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },
};
