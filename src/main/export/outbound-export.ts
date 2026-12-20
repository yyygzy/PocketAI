// 出网清单导出：把当前注册表视图序列化为本地 CSV。
// 复用审批导出的 RFC 4180 单元格转义，表头固定英文——脚本解析不随界面语言漂移。
// 这里只做纯序列化，不碰文件对话框、不碰网络；落盘由 IPC handler 负责。
import type { OutboundEntryView } from '../../shared/types'
import { csvCell } from './approval-export'

/** 固定英文字段名：表头是数据契约，不随界面语言变化 */
export const OUTBOUND_CSV_HEADERS = [
  'id',
  'category_i18n_key',
  'purpose_i18n_key',
  'kind',
  'transport',
  'config_source',
  'fixed_endpoints',
  'current_addresses',
  'resolve_error',
  'loopback',
  'child_process'
] as const

/** 当前真实地址：保留标签，未配置时留空（不把 resolveError 伪装成未配置） */
function currentAddresses(entry: OutboundEntryView): string {
  return entry.addresses
    .map((a) => (a.label ? `${a.label}=${a.value}` : a.value))
    .join(';')
}

/** CSV 文本：BOM + 固定表头 + CRLF 行（Excel/WPS 都吃） */
export function buildOutboundCsv(entries: OutboundEntryView[]): string {
  const lines = [OUTBOUND_CSV_HEADERS.join(',')]
  for (const e of entries) {
    lines.push(
      [
        e.id,
        e.labelKey,
        e.purposeKey,
        e.kind,
        e.transport,
        e.configSource,
        e.endpoints.join(';'),
        currentAddresses(e),
        e.resolveError ?? '',
        e.kind === 'local-loopback' ? 'yes' : 'no',
        e.transport === 'child-process' ? 'yes' : 'no'
      ]
        .map(csvCell)
        .join(',')
    )
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}
