// MCP 解释器解析（v91 便携 MCP 的单一解析点）
//
// McpServerRecord.command 有两种语义：
//   interpreterRef='portable' → 绑定「便携运行时」逻辑身份，按当前平台解析到
//     RUNTIME_DIR/python-{platform}-{arch}/python/…（随盘走：换盘符/换电脑不用改配置）；
//   interpreterRef='custom'（缺省）→ command 即绝对路径，旧行为原样。
//
// 口径：manager（spawn 脚本模式）与 python-env（venv base 解释器/安装）必须一律经
// resolveInterpreter 取解释器，禁止各自直读 record.command——解析口径漂移会让
// 「表单显示就绪、启动却用错解释器」这类错位悄悄发生。

import { resolvePortablePythonExe } from '../python-runtime'
import type { McpServerRecord } from '../../shared/types'

/**
 * 解析记录的实际解释器。
 * - portable：返回当前平台便携解释器路径（文件可能不存在，由调用方判断；
 *   附带幂等修复：原地 chmod 无效时（exFAT 等盘）复制到本机缓存后执行）。
 * - custom：原样返回 command（可能是裸命令 'python'，也可能绝对路径）——与旧版
 *   spawn 行为完全一致，不做任何 resolve；需要绝对路径的调用方自行 resolve。
 * 非 python runtime 的记录恒走 custom 分支（portable 只对 python 解释器有定义）。
 */
export function resolveInterpreter(record: McpServerRecord): string | null {
  const ref =
    record.transport === 'stdio' && record.runtime === 'python'
      ? record.interpreterRef ?? 'custom'
      : 'custom'
  if (ref === 'portable') {
    return resolvePortablePythonExe()
  }
  return record.command ?? null
}
