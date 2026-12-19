// 路线④深化：知识库 embedding 的「隐私不出机」判定（纯函数，无 IO，便于单测与多处复用）。
//
// 背景：知识库的向量化（入库切块 embedding + 检索查询 embedding）用的是每个库自己配置的
// embedding provider，可能是云端 API。隐私开关开启时，这条链路就是知识库正文唯一的出机口。
// 处理口径（宁严不松）：
//  - 查询侧：该库用云端 embedding ⇒ 本轮直接跳过向量路，只走 BM25，并在降级记录里说明；
//  - 入库侧：拒绝把文档内容发往云端 embedding，要求先把嵌入模型改为本地（内置）并重建索引。
// 不做「偷偷切成本地模型」：那会让已有向量与新向量处于不同空间，检索结果失真却看不出来。
import { BUILTIN_EMBED_PROVIDER_ID } from './types'

/** 查询侧跳过向量路时的降级原因（会出现在检索降级记录与界面上） */
export const PRIVACY_EMBEDDING_SKIP_REASON =
  '隐私开关开启：该知识库使用云端 embedding，已跳过向量路。请把嵌入模型改为本地（内置）并重建索引'

/** 入库侧拒绝云端 embedding 的错误文案 */
export const PRIVACY_EMBEDDING_INGEST_ERROR =
  '隐私开关开启：已拒绝把文档内容发往云端 embedding。请先把该知识库的嵌入模型改为本地（内置），再重建索引'

/** 是否内置本地 embedding（builtin 为内置 bge 本地模型） */
export function isBuiltinEmbedding(providerId: string | null | undefined): boolean {
  return providerId === BUILTIN_EMBED_PROVIDER_ID
}

/**
 * 本轮是否必须跳过该库的向量路：隐私开关开启 + 该库配了非内置（=云端）embedding。
 * 未配置 embedding 的库本来就不走向量路，这里不参与判定。
 */
export function mustSkipCloudEmbedding(
  providerId: string | null | undefined,
  privacyLocalEnabled: boolean
): boolean {
  return privacyLocalEnabled && !!providerId && !isBuiltinEmbedding(providerId)
}
