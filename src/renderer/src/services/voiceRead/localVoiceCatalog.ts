import { ref, shallowRef, type Ref, type ShallowRef } from "vue";
import type { VoiceReadEngineConfig } from "@shared/voiceReadEngineConfig";
import type { VoiceReadVoiceOption } from "@shared/voiceReadSynthesis";
import { listVoiceReadVoicesViaIpc } from "./voiceReadSynthesisClient";

/** 音色来自本机服务 / 系统的引擎 */
export type LocalVoiceCatalogEngine = "winSapi" | "voiceStudio" | "audiocpp";

export const LOCAL_VOICE_CATALOG_ENGINES: readonly LocalVoiceCatalogEngine[] = [
  "winSapi",
  "voiceStudio",
  "audiocpp",
];

export function isLocalVoiceCatalogEngine(
  engine: string,
): engine is LocalVoiceCatalogEngine {
  return (LOCAL_VOICE_CATALOG_ENGINES as readonly string[]).includes(engine);
}

type CatalogEntry = {
  voices: ShallowRef<VoiceReadVoiceOption[] | null>;
  loading: Ref<boolean>;
  error: Ref<string>;
  /** 至少成功拉取过一次（含空列表） */
  fetched: Ref<boolean>;
};

function createEntry(): CatalogEntry {
  return {
    voices: shallowRef<VoiceReadVoiceOption[] | null>(null),
    loading: ref(false),
    error: ref(""),
    fetched: ref(false),
  };
}

/** 设置页 / 角色卡共用的本地音色目录，按引擎分别缓存 */
export const localVoiceCatalogs: Record<LocalVoiceCatalogEngine, CatalogEntry> =
  {
    winSapi: createEntry(),
    voiceStudio: createEntry(),
    audiocpp: createEntry(),
  };

export function localVoiceOptions(
  engine: LocalVoiceCatalogEngine,
): readonly VoiceReadVoiceOption[] {
  return localVoiceCatalogs[engine].voices.value ?? [];
}

export async function fetchLocalVoiceCatalog(
  engine: LocalVoiceCatalogEngine,
  config: VoiceReadEngineConfig,
  options?: { force?: boolean },
): Promise<VoiceReadVoiceOption[]> {
  const entry = localVoiceCatalogs[engine];
  if (
    !options?.force &&
    entry.fetched.value &&
    entry.voices.value &&
    entry.voices.value.length > 0
  ) {
    return entry.voices.value;
  }

  entry.loading.value = true;
  entry.error.value = "";
  try {
    const r = await listVoiceReadVoicesViaIpc(engine, config);
    if (!r.ok) throw new Error(r.error);
    entry.voices.value = r.voices;
    entry.fetched.value = true;
    return r.voices;
  } catch (e) {
    entry.error.value = e instanceof Error ? e.message : String(e);
    return entry.voices.value ?? [];
  } finally {
    entry.loading.value = false;
  }
}
