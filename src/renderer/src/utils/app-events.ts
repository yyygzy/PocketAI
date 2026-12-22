// 渲染进程 window 级自定义事件名统一出口（审计 四.2）：
// 原先裸字符串散落在多个文件，拼错即静默失联；发送端与接收端统一引用这里。
/** 切换主模块：detail = { moduleId: string } */
export const SWITCH_MODULE_EVENT = 'pocketai:switch-module'
/** 提醒数据已变更（到点广播 / 本地增删改成功） */
export const REMINDERS_CHANGED_EVENT = 'pocketai:reminders-changed'
