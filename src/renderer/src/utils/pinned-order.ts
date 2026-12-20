/**
 * 置顶横幅拖拽排序（纯函数）：把 dragId 移到 targetId 原本所在的位置，返回新 id 数组。
 * 入参无效（同一个 / 不在列表里）时原样返回同一引用，调用方据此跳过 IPC。
 */
export function movePinnedId(ids: string[], dragId: string, targetId: string): string[] {
  if (dragId === targetId) return ids
  const from = ids.indexOf(dragId)
  const to = ids.indexOf(targetId)
  if (from < 0 || to < 0) return ids
  const next = ids.slice()
  next.splice(from, 1)
  next.splice(to, 0, dragId)
  return next
}
