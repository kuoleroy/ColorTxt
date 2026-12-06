import {
  isMimoTtsVoiceCloneModel,
  normalizeMimoTtsModel,
} from "@shared/voiceReadMimoModels";
import {
  getVoiceReadEngineMeta,
  voiceReadEngineBakesSpeechRate,
  voiceReadEngineUsesPcmPlayback,
  type VoiceReadEngineId,
} from "@shared/voiceReadEngines";
import type { VoiceReadSettings } from "../../constants/voiceRead";
import { isLocalVoiceCatalogEngine } from "./localVoiceCatalog";
import {
  VOICE_READ_CHUNK_UNITS_DEFAULT,
  VOICE_READ_CHUNK_UNITS_EDGE,
} from "./voiceReadTextChunks";

export type VoiceReadPlaybackKind = "system" | "pcm" | "decoded";

export function voiceReadPlaybackKind(
  engine: VoiceReadEngineId,
): VoiceReadPlaybackKind {
  if (engine === "system") return "system";
  if (voiceReadEngineUsesPcmPlayback(engine)) return "pcm";
  return "decoded";
}

export function voiceReadChunkUnitsForEngine(engine: VoiceReadEngineId): number {
  return getVoiceReadEngineMeta(engine).shortChunks
    ? VOICE_READ_CHUNK_UNITS_EDGE
    : VOICE_READ_CHUNK_UNITS_DEFAULT;
}

/** MiMo 声音复刻每段都上传参考音，并行预取易导致 API/排播乱序 */
export function voiceReadRequiresSerialChunkFetch(
  settings: VoiceReadSettings,
): boolean {
  // 本机引擎（SAPI COM / VoiceStudio / audio.cpp）串行更稳，也避免抢显存
  if (isLocalVoiceCatalogEngine(settings.engine)) return true;
  if (settings.engine !== "mimo") return false;
  return isMimoTtsVoiceCloneModel(
    normalizeMimoTtsModel(settings.engineConfig.mimoModel),
  );
}

/** 本地模型预取段数：播第一段时就绪后续段，消除「播完一段再等合成」的空档 */
const LOCAL_TTS_FETCH_BUFFER = 3;

export function voiceReadEdgeFetchBufferSize(settings: VoiceReadSettings): number {
  // VoiceStudio / audio.cpp 内部已串行排队推理，客户端可以放心预取
  if (settings.engine === "voiceStudio" || settings.engine === "audiocpp") {
    return LOCAL_TTS_FETCH_BUFFER;
  }
  // Windows SAPI COM / PowerShell 桥不宜并行多段合成
  return voiceReadRequiresSerialChunkFetch(settings) ? 1 : 4;
}

/** PCM 引擎客户端播放速率：火山已在合成时写入 speech_rate，此处固定 1 */
export function voiceReadPcmClientPlaybackRate(
  engine: VoiceReadEngineId,
  rate: number,
): number {
  if (voiceReadEngineBakesSpeechRate(engine)) return 1;
  const n = Number.isFinite(rate) ? rate : 1;
  return Math.max(0.5, Math.min(2, n));
}
