// 数据库服务：SQLite3MultipleCiphers + 版本化迁移
//
// 加密级别（EncryptionMode）：
//   'none'  → 无密码，better-sqlite3-multiple-ciphers 不启用加密
//   'db'    → 库级加密，PRAGMA key 打开（AES-256-GCM）
//   'field' → 字段级加密（Provider apiKeys 等敏感列 AES-256-GCM 单独加解密）
//
// 明文→加密迁移流程：
//   1. 打开明文库 → 切 DELETE journal_mode → PRAGMA rekey = '<password>'
//   2. 关闭 → 再打开时先 PRAGMA key = '<password>' 再开 WAL
//   3. 密码轮换：PRAGMA key 旧密码 → PRAGMA rekey 新密码
//
import Database from 'better-sqlite3-multiple-ciphers'
import fs from 'node:fs'
import path from 'node:path'
import { DB_PATH, DATA_DIR } from '../portable'
import { errMsg } from '../error'
import { createLogger } from '../logger'
import { BUILTIN_ASSISTANT_SKILL_IDS, mergeBuiltinSkillIds } from './builtin-assistant-skills'
import { cjkSpacedText } from '../knowledge/fts-query'
import { REMINDER_HISTORY_TTL_MS } from '../../shared/schemas/reminder'

const logger = createLogger('db')

export type Migration = {
  version: number
  name: string
  /** 纯结构迁移用 SQL；需要逐行读改写（如 v56 的内置助手技能并集）时用函数形式。
   *  U-12④：boot 进度窗路径会注入 ctx（异步分批回填），其余调用点不传，保持同步语义。 */
  up: string | ((db: Database.Database, ctx?: MigrationContext) => void | Promise<void>)
  /**
   * U-12④ 分块迁移标记：为 true 时 runMigrations 不把整段迁移包进单事务
   * （大表回填一个事务独占写锁可达数十秒，中断即全部重来），由 up 函数自己
   * 按批提交（每批 = 回填 + 断点更新，同一事务）并在完成时自写版本行；
   * 中途失败不回滚已完成批次，下次启动从 app_config 断点续跑。
   */
  chunked?: true
}

/** U-12④：DB 分块回填进度（对齐 shared/types.ts 的 DataMigrationProgress db 阶段） */
export interface DbMigrationProgress {
  version: number
  label: string
  done: number
  total: number
}

/** 仅 boot 进度窗路径注入；普通 open()/runMigrations() 调用完全不走这条 */
interface MigrationContext {
  backfillWithProgress: (opts: FtsBackfillOpts) => Promise<void>
}

/** U-12④：FTS 回填每批处理的 kb_chunks 行数（一批一个短事务，批间留断点） */
const CHUNK_BATCH_SIZE = 500

/** 断点在 app_config 的键名（app_config 自 v2 建表，所有分块迁移版本号都晚于它） */
function resumeKey(version: number): string {
  return `migration_resume:${version}`
}

function getResumeRowid(db: Database.Database, version: number): number {
  const row = db.prepare('SELECT value FROM app_config WHERE key = ?').get(resumeKey(version)) as
    | { value: string | null }
    | undefined
  const v = row?.value
  if (v === null || v === undefined) return 0
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** 必须与回填插入同一事务调用：崩溃时要么「批次+断点」都在，要么都不在（无重叠窗口） */
function setResumeRowid(db: Database.Database, version: number, rowid: number): void {
  db.prepare('INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)').run(
    resumeKey(version),
    String(rowid),
    Date.now()
  )
}

function clearResumeRowid(db: Database.Database, version: number): void {
  db.prepare('DELETE FROM app_config WHERE key = ?').run(resumeKey(version))
}

/** 分块迁移完成时由 up 函数自行写版本行（不经过 runMigrations 的整段事务） */
function markMigrationApplied(db: Database.Database, version: number, name: string): void {
  db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
    version,
    name,
    Date.now()
  )
}

/** WAL checkpoint：把 WAL 文件的页合并回主库并截断 WAL，控制 WAL 文件膨胀。
 *
 *  加固（2026-12-09）：
 *   - 失败不再静默忽略——打 warn 日志，附 WAL 当前大小，便于运维定位只读 FS / 磁盘满 / 锁竞争。
 *   - WAL 超过 32MB 时额外 warn——说明 autocheckpoint 没跟上。
 *   - 2026-12-13：checkpoint 被事务挡住的判据从"合并页数<50"改为 busy 列（见函数内注释）。
 */
export function checkpointWal(db: Database.Database): void {
  let walSize = 0
  try {
    // PRAGMA wal_page_pages 返回 WAL 文件的页数（仅 WAL 模式有效）
    const pragma = db.pragma('wal_page_pages') as Array<{ wal_page_pages: number }>
    const pages = pragma?.[0]?.wal_page_pages ?? 0
    const pageSize = (db.pragma('page_size') as number) || 4096
    walSize = pages * pageSize
  } catch {
    // wal_page_pages 在 WAL 模式切换中或库关闭时会抛，忽略
  }
  if (walSize > 32 * 1024 * 1024) {
    logger.warn(`[db] WAL 已膨胀到 ${(walSize / 1024 / 1024).toFixed(1)}MB，正在 checkpoint`)
  }
  try {
    // wal_checkpoint 返回三列：busy / log / checkpointed。
    // 判"有没有事务挡住 checkpoint"只能看 busy（=1 表示有未提交写事务或未关闭读事务）；
    // checkpointed 是本次写回的页数，WAL 本就为空时天然是 0，旧版用 <50 判长事务是误报。
    const res = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{
      busy: number
      checkpointed: number
    }> | undefined
    const busy = res?.[0]?.busy ?? 0
    if (busy === 1) {
      // busy=1 才是真被事务挡住；checkpointed 的多少与此无关，不再据此判长事务。
      logger.warn('[db] WAL checkpoint 被事务阻塞（busy=1），可能存在未提交长事务或未关闭的读连接')
    }
  } catch (e) {
    logger.warn(`[db] WAL checkpoint 失败: ${errMsg(e)}（WAL 当前约 ${(walSize / 1024 / 1024).toFixed(1)}MB）`)
  }
}

/** 一个 FTS 回填目标：插入语句 + 内容变换（raw 原文 / cjk_spaced 短中文展开） */
interface FtsBackfillTarget {
  /** 仅用于日志 */
  table: string
  /** v18/v79 用 FTS 自动 rowid（4 个 ?）；v84 显式绑定源 rowid（5 个 ?） */
  insertSql: string
  transform: 'raw' | 'cjk_spaced'
}

/**
 * U-12④：kb_chunks → FTS 分块回填核心。
 *
 * 断点语义：
 *  - 断点存 app_config（resumeKey(version)），值为「已完成的源 rowid」；
 *  - resume === 0 → 视为从头开始，先执行 reset()（清目标表，清掉上次崩溃可能留下的
 *    未断点残留），再逐批回填；resume > 0 → 续跑（rowid > resume），绝不 reset；
 *  - 每批 = INSERT 批 + setResumeRowid，同一事务：批与断点原子生效，重跑无重复行；
 *  - 完成清断点。调用方随后自写版本行（markMigrationApplied）。
 */
interface FtsBackfillOpts {
  version: number
  label: string
  targets: FtsBackfillTarget[]
  /** 显式绑定源 rowid（v84 整表重灌语义）；缺省 = FTS 自动 rowid（v18/v79） */
  bindSourceRowid?: boolean
  /** 从头开始时执行（清目标表残留）；只在 resume === 0 时调用 */
  reset: () => void
}

/**
 * U-12④：kb_chunks → FTS 分块回填核心。
 *
 * 断点语义：
 *  - 断点存 app_config（resumeKey(version)），值为「已完成的源 rowid」；
 *  - resume === 0 → 视为从头开始，先执行 reset()（清目标表，清掉上次崩溃可能留下的
 *    未断点残留），再逐批回填；resume > 0 → 续跑（rowid > resume），绝不 reset；
 *  - 每批 = INSERT 批 + setResumeRowid，同一事务：批与断点原子生效，重跑无重复行；
 *  - 完成清断点。调用方随后自写版本行（markMigrationApplied）。
 *
 * 用生成器承载批循环：同步路径（所有既有调用点）一口气迭代完，boot 进度窗路径每批
 * 上报一次并 await setImmediate（让出事件循环才能重绘窗口）。两条路径共用同一份断点/
 * 事务逻辑，杜绝「异步版和同步版慢慢漂移」。
 */
function* backfillKbChunksFtsSteps(
  db: Database.Database,
  opts: FtsBackfillOpts
): Generator<DbMigrationProgress, void, void> {
  const resume = getResumeRowid(db, opts.version)
  if (resume === 0) {
    opts.reset()
  }
  const stats = db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get() as { n: number }
  const total = stats.n
  logger.info(
    `[migration] v${opts.version}（${opts.label}）${resume === 0 ? '从头开始' : `从断点续跑 rowid>${resume}`}，待回填 ${total} 条`
  )
  if (total === 0) {
    // 空表：reset（若从头开始）已清目标表；有断点则清掉，版本行交给调用方写
    if (resume > 0) clearResumeRowid(db, opts.version)
    return
  }

  const targets = opts.targets.map((t) => ({
    table: t.table,
    insert: db.prepare(t.insertSql),
    transform: t.transform
  }))
  const selectBatch = db.prepare(`
    SELECT rowid AS srcRowid, content, doc_id, kb_id, id
    FROM kb_chunks WHERE rowid > ? ORDER BY rowid LIMIT ?
  `)
  // 两目标的变换各自独立（raw / cjk_spaced），在绑定阶段逐目标计算
  const bind = (t: { transform: string; insert: Database.Statement }, row: {
    srcRowid: number
    content: string
    doc_id: string | null
    kb_id: string | null
    id: string
  }): void => {
    const c = t.transform === 'cjk_spaced' ? cjkSpacedText(row.content) : row.content
    if (opts.bindSourceRowid) t.insert.run(row.srcRowid, c, row.doc_id, row.kb_id, row.id)
    else t.insert.run(c, row.doc_id, row.kb_id, row.id)
  }

  const countUpTo = db.prepare('SELECT COUNT(*) AS n FROM kb_chunks WHERE rowid <= ?')
  let lastRowid = resume
  let batches = 0
  const startedAt = Date.now()
  while (true) {
    const batch = selectBatch.all(lastRowid, CHUNK_BATCH_SIZE) as Array<{
      srcRowid: number
      content: string
      doc_id: string | null
      kb_id: string | null
      id: string
    }>
    if (batch.length === 0) break
    const txLast = batch[batch.length - 1]!.srcRowid
    // 批内事务：回填 + 断点原子生效
    db.transaction(() => {
      for (const row of batch) {
        for (const t of targets) bind(t, row)
      }
      setResumeRowid(db, opts.version, txLast)
    })()
    lastRowid = txLast
    batches += 1
    // 每 10 批或最后一批打一次进度（百分比按源表 rowid 前缀计数，批间 O(log n)）
    const done = (countUpTo.get(lastRowid) as { n: number }).n
    if (batches % 10 === 0 || batch.length < CHUNK_BATCH_SIZE) {
      const pct = Math.min(100, Math.round((done / total) * 100))
      logger.info(`[migration] v${opts.version}（${opts.label}）回填进度 ${done}/${total}（${pct}%）`)
    }
    // 每 10 批 checkpoint 一次，控制 WAL 文件膨胀
    if (batches % 10 === 0) checkpointWal(db)
    yield { version: opts.version, label: opts.label, done, total }
  }
  // 回填完成后再 checkpoint 一次，确保 WAL 完全收缩
  checkpointWal(db)
  clearResumeRowid(db, opts.version)
  logger.info(
    `[migration] v${opts.version}（${opts.label}）回填完成：${total} 条 / ${batches} 批 / ${Date.now() - startedAt}ms`
  )
}

/** 既有同步调用点：不消费进度，行为与改动前完全一致 */
function backfillKbChunksFts(db: Database.Database, opts: FtsBackfillOpts): void {
  for (const _progress of backfillKbChunksFtsSteps(db, opts)) {
    // 进度日志已在生成器内按节流口径打出，这里不做额外工作
  }
}

/** U-12④ boot 进度窗专用：每批上报 + 让出事件循环（窗口才能实时重绘） */
async function backfillKbChunksFtsWithProgress(
  db: Database.Database,
  opts: FtsBackfillOpts,
  onProgress: (p: DbMigrationProgress) => void
): Promise<void> {
  for (const progress of backfillKbChunksFtsSteps(db, opts)) {
    onProgress(progress)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'init',
    up: `
      CREATE TABLE IF NOT EXISTS assistants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        avatar TEXT,
        system_prompt TEXT,
        default_provider_id TEXT,
        default_model TEXT,
        default_params TEXT,
        tool_permissions TEXT,
        skill_ids TEXT,
        welcome_message TEXT,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        assistant_id TEXT,
        title TEXT,
        model TEXT,
        params TEXT,
        status TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        provider TEXT,
        model TEXT,
        status TEXT,
        parent_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_traces (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        step_type TEXT NOT NULL, -- llm | tools | final | degrade
        tool_name TEXT,          -- 仅 tools 步骤
        duration_ms INTEGER,     -- 步骤耗时
        token_usage INTEGER,     -- token 用量（如 provider 返回）
        status TEXT NOT NULL,    -- success | error
        error TEXT,              -- 错误信息
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        base_url TEXT,
        api_key_encrypted TEXT,
        models TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `
  },
  {
    version: 2,
    name: 'provider_enabled',
    up: `
      ALTER TABLE providers ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
    `
  },
  {
    version: 3,
    name: 'knowledge_base',
    up: `
      CREATE TABLE IF NOT EXISTS knowledge_bases (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        embedding_provider_id TEXT,
        embedding_model TEXT,
        embedding_dim INTEGER,
        chunk_size INTEGER NOT NULL DEFAULT 800,
        chunk_overlap INTEGER NOT NULL DEFAULT 200,
        top_k INTEGER NOT NULL DEFAULT 20,
        top_n INTEGER NOT NULL DEFAULT 5,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kb_documents (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        source TEXT,
        source_type TEXT,
        title TEXT,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (kb_id) REFERENCES knowledge_bases(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS kb_chunks (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        kb_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        content TEXT NOT NULL,
        embedding BLOB,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (doc_id) REFERENCES kb_documents(id) ON DELETE CASCADE,
        FOREIGN KEY (kb_id) REFERENCES knowledge_bases(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_kb_chunks_kb ON kb_chunks(kb_id);
      CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc ON kb_chunks(doc_id);
      CREATE INDEX IF NOT EXISTS idx_kb_docs_kb ON kb_documents(kb_id);

      ALTER TABLE assistants ADD COLUMN knowledge_base_ids TEXT;
    `
  },
  {
    version: 4,
    name: 'mcp_servers',
    up: `
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        transport TEXT NOT NULL DEFAULT 'stdio',
        command TEXT,
        args TEXT,
        env TEXT,
        url TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
    `
  },
  {
    version: 5,
    name: 'license_and_encryption',
    up: `
      CREATE TABLE IF NOT EXISTS license_records (
        id TEXT PRIMARY KEY,
        license_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        plan TEXT NOT NULL,
        features TEXT NOT NULL,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        installed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_config (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS field_keys ( -- 未使用（SEC-26）：v5 设想的 per-field salt 表，代码从未读写；Drop 需同步 merge 的敏感表清单，保留不删
        id TEXT PRIMARY KEY,
        target_table TEXT NOT NULL,
        target_column TEXT NOT NULL,
        salt BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );

      ALTER TABLE providers ADD COLUMN api_key_cipher TEXT; -- 未使用（SEC-26）：真实列是 api_key_encrypted，此死列保留以兼容旧库 schema
    `
  },
  {
    version: 6,
    name: 'messages_fts5_search',
    up: `
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        conversation_id,
        message_id,
        tokenize='trigram'
      );

      -- 回填历史消息
      INSERT INTO messages_fts(content, conversation_id, message_id)
        SELECT content, conversation_id, id FROM messages WHERE content IS NOT NULL;

      -- 新增消息（status=done 时可能带最终 content）
      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(content, conversation_id, message_id)
          VALUES (new.content, new.conversation_id, new.id);
      END;

      -- 更新消息内容（只在流式完成后同步 FTS5，避免 chunk 刷屏）
      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content, status ON messages
        WHEN new.status = 'done' BEGIN
        DELETE FROM messages_fts WHERE message_id = new.id;
        INSERT INTO messages_fts(content, conversation_id, message_id)
          VALUES (new.content, new.conversation_id, new.id);
      END;

      -- 删除消息
      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
      END;
    `
  },
  {
    version: 7,
    name: 'messages_fts5_trigram_fix',
    up: `
      -- 旧 v6 用了默认 tokenizer 或无 trigram，这里 drop + recreate
      DROP TRIGGER IF EXISTS messages_ai;
      DROP TRIGGER IF EXISTS messages_au;
      DROP TRIGGER IF EXISTS messages_ad;
      DROP TABLE IF EXISTS messages_fts;

      CREATE VIRTUAL TABLE messages_fts USING fts5(
        content,
        conversation_id,
        message_id,
        tokenize='trigram'
      );

      INSERT INTO messages_fts(content, conversation_id, message_id)
        SELECT content, conversation_id, id FROM messages WHERE content IS NOT NULL;

      CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(content, conversation_id, message_id)
          VALUES (new.content, new.conversation_id, new.id);
      END;
      CREATE TRIGGER messages_au AFTER UPDATE OF content, status ON messages
        WHEN new.status = 'done' BEGIN
        DELETE FROM messages_fts WHERE message_id = new.id;
        INSERT INTO messages_fts(content, conversation_id, message_id)
          VALUES (new.content, new.conversation_id, new.id);
      END;
      CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
      END;
    `
  },
  {
    version: 8,
    name: 'skills',
    up: `
      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        icon TEXT,
        content TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    `
  },
  {
    version: 9,
    name: 'messages_tool_calls',
    up: `
      ALTER TABLE messages ADD COLUMN tool_calls TEXT;
    `
  },
  {
    version: 10,
    name: 'messages_attachments',
    up: `
      ALTER TABLE messages ADD COLUMN attachments TEXT;
    `
  },
  {
    // v11: V2 批次一——笔记模块 + MCP 运行时类型
    version: 11,
    name: 'notes_and_mcp_runtime',
    up: `
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notes_updated_at ON notes(updated_at DESC);
      ALTER TABLE mcp_servers ADD COLUMN runtime TEXT NOT NULL DEFAULT 'binary';
    `
  },
  {
    // v12: V2 批次二——翻译模块（翻译历史 + 术语表）
    version: 12,
    name: 'translation_tables',
    up: `
      CREATE TABLE IF NOT EXISTS translations (
        id TEXT PRIMARY KEY,
        source_text TEXT NOT NULL DEFAULT '',
        target_text TEXT NOT NULL DEFAULT '',
        source_lang TEXT NOT NULL DEFAULT 'auto',
        target_lang TEXT NOT NULL DEFAULT 'en',
        style TEXT NOT NULL DEFAULT 'standard',
        provider_id TEXT NOT NULL DEFAULT '',
        provider_name TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_translations_created_at ON translations(created_at DESC);
      CREATE TABLE IF NOT EXISTS translation_glossary (
        id TEXT PRIMARY KEY,
        source_term TEXT NOT NULL,
        target_term TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `
  },
  {
    // v13: V2 批次四——绘图模块（生成图片历史；图片文件存 data/images/，DB 只存相对路径）
    version: 13,
    name: 'images_table',
    up: `
      CREATE TABLE IF NOT EXISTS images (
        id TEXT PRIMARY KEY,
        prompt TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        provider_id TEXT NOT NULL DEFAULT '',
        provider_name TEXT NOT NULL DEFAULT '',
        size TEXT NOT NULL DEFAULT '1024x1024',
        file_name TEXT NOT NULL,
        bytes INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_images_created_at ON images(created_at DESC);
    `
  },
  {
    // v14: V2 批次八——沙箱基础层（HTML 产物元数据；文件本体存 data/sandbox/）
    version: 14,
    name: 'sandbox_files_table',
    up: `
      CREATE TABLE IF NOT EXISTS sandbox_files (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        file_name TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sandbox_files_created_at ON sandbox_files(created_at DESC);
    `
  },
  {
    // v15: V2 批次九——迷你应用元数据（icon/description/is_app）
    version: 15,
    name: 'sandbox_files_app_meta',
    up: `
      ALTER TABLE sandbox_files ADD COLUMN icon TEXT NOT NULL DEFAULT '📦';
      ALTER TABLE sandbox_files ADD COLUMN description TEXT NOT NULL DEFAULT '';
      ALTER TABLE sandbox_files ADD COLUMN is_app INTEGER NOT NULL DEFAULT 0;
    `
  },
  {
    // v16: V2——Python 系 MCP：每 Server 的 pip 依赖列表（配合独立 venv）
    version: 16,
    name: 'mcp_server_python_packages',
    up: `
      ALTER TABLE mcp_servers ADD COLUMN python_packages TEXT NOT NULL DEFAULT '[]';
    `
  },
  {
    // v17: 消息分支——batch_id 标识同一次生成请求的回复组（多模型对照为同批多条），
    // 同一 user 消息下多个 batch 即多条分支，渲染端按 batch 分组做 ‹ x/y › 分支切换
    version: 17,
    name: 'messages_batch_id',
    up: `
      ALTER TABLE messages ADD COLUMN batch_id TEXT;
    `
  },
  {
    // v18: 知识库检索增强——kb_chunks FTS5 全文索引，支持 BM25 混合检索
    // U-12④：回填改分块（原 INSERT...SELECT 整表一个事务，大库会独占写锁数十秒）。
    // 结构（建表+触发器）仍先行；回填走 backfillKbChunksFts（断点续跑，每批原子提交）。
    version: 18,
    name: 'kb_chunks_fts',
    chunked: true,
    up: (db, ctx) => {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
          content,
          doc_id UNINDEXED,
          kb_id UNINDEXED,
          chunk_id UNINDEXED,
          tokenize='trigram'
        );

        -- 插入触发器：chunk 插入时同步 FTS
        CREATE TRIGGER IF NOT EXISTS kb_chunks_ai AFTER INSERT ON kb_chunks BEGIN
          INSERT INTO kb_chunks_fts(content, doc_id, kb_id, chunk_id)
            VALUES (new.content, new.doc_id, new.kb_id, new.id);
        END;

        -- 删除触发器：chunk 删除时同步 FTS
        CREATE TRIGGER IF NOT EXISTS kb_chunks_ad AFTER DELETE ON kb_chunks BEGIN
          DELETE FROM kb_chunks_fts WHERE chunk_id = old.id;
        END;

        -- 更新触发器：chunk 内容更新时同步 FTS
        CREATE TRIGGER IF NOT EXISTS kb_chunks_au AFTER UPDATE OF content ON kb_chunks BEGIN
          DELETE FROM kb_chunks_fts WHERE chunk_id = old.id;
          INSERT INTO kb_chunks_fts(content, doc_id, kb_id, chunk_id)
            VALUES (new.content, new.doc_id, new.kb_id, new.id);
        END;
      `)

      const finish = (): void => markMigrationApplied(db, 18, 'kb_chunks_fts')
      const opts: FtsBackfillOpts = {
        version: 18,
        label: 'kb_chunks_fts(trigram)',
        targets: [
          {
            table: 'kb_chunks_fts',
            insertSql:
              'INSERT INTO kb_chunks_fts(content, doc_id, kb_id, chunk_id) VALUES (?, ?, ?, ?)',
            transform: 'raw'
          }
        ],
        // 从头开始时清残留：表是 IF NOT EXISTS——上次崩溃可能已建表并写入部分批次
        reset: () => {
          db.exec('DELETE FROM kb_chunks_fts')
        }
      }
      if (ctx?.backfillWithProgress) return ctx.backfillWithProgress(opts).then(finish)
      backfillKbChunksFts(db, opts)
      finish()
      return
    }
  },
  {
    // v19: 知识库引用溯源——messages 表增加 sources JSON 列，存储 RAG 检索命中的 chunk 元信息
    version: 19,
    name: 'messages_sources',
    up: `
      ALTER TABLE messages ADD COLUMN sources TEXT;
    `
  },
  {
    // v20: 用户记忆——长期记忆条目（Agent memory_save 主动保存 + 设置页手动维护）
    version: 20,
    name: 'user_memory',
    up: `
      CREATE TABLE IF NOT EXISTS user_memory (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_memory_updated_at ON user_memory(updated_at DESC);
    `
  },
  {
    // v21: Agent 定时提醒——一次性提醒条目（reminder_set/list/cancel 内置工具 + reminder scheduler 到点触发）
    version: 21,
    name: 'reminders',
    up: `
      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        fire_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', -- pending | fired | cancelled | missed
        conversation_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reminders_status_fire_at ON reminders(status, fire_at);
    `
  },
  {
    // v22: 知识库 RAG 检索重排序（LLM-based rerank）配置
    version: 22,
    name: 'kb_rerank',
    up: `
      ALTER TABLE knowledge_bases ADD COLUMN rerank_provider_id TEXT;
      ALTER TABLE knowledge_bases ADD COLUMN rerank_model TEXT;
    `
  },
  {
    // v23: 知识库 HyDE 查询重写（用 LLM 生成假设文档做向量检索）
    version: 23,
    name: 'kb_hyde',
    up: `
      ALTER TABLE knowledge_bases ADD COLUMN hyde_provider_id TEXT;
      ALTER TABLE knowledge_bases ADD COLUMN hyde_model TEXT;
    `
  },
  {
    version: 24,
    name: 'fix_agent_traces_missing',
    // 兼容：历史版本若 v1 未成功创建 agent_traces（或表被删），此处幂等补建。
    up: `
      CREATE TABLE IF NOT EXISTS agent_traces (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        step_type TEXT NOT NULL, -- llm | tools | final | degrade
        tool_name TEXT,          -- 仅 tools 步骤
        duration_ms INTEGER,     -- 步骤耗时
        token_usage INTEGER,     -- token 用量（如 provider 返回）
        status TEXT NOT NULL,    -- success | error
        error TEXT,              -- 错误信息
        created_at INTEGER NOT NULL
      );
    `
  },
  {
    // v25: 用量统计——messages 表增加 usage JSON 列（token 用量），并补 created_at 索引供范围聚合
    version: 25,
    name: 'messages_usage',
    up: `
      ALTER TABLE messages ADD COLUMN usage TEXT;
      CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at);
    `
  },
  {
    // v26: 知识库 Multi-Query 多查询扩展（用 LLM 把问题改写成多个视角查询分别检索后融合）
    version: 26,
    name: 'kb_multiquery',
    up: `
      ALTER TABLE knowledge_bases ADD COLUMN multiquery_provider_id TEXT;
      ALTER TABLE knowledge_bases ADD COLUMN multiquery_model TEXT;
    `
  },
  {
    // v27: 文档增量同步——file 文档入库时记录内容 sha256，检测源文件变更
    version: 27,
    name: 'kb_doc_content_hash',
    up: `
      ALTER TABLE kb_documents ADD COLUMN content_hash TEXT;
    `
  },
  {
    // v28: 文档级检索开关——enabled=0 的文档临时排除出检索范围（不删除、不重索引）
    version: 28,
    name: 'kb_doc_enabled',
    up: `
      ALTER TABLE kb_documents ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
    `
  },
  {
    // v29: 图片 OCR 入库——图片文档用 KB 配置的视觉模型识别文字后走常规索引（空=关闭）
    version: 29,
    name: 'kb_ocr',
    up: `
      ALTER TABLE knowledge_bases ADD COLUMN ocr_provider_id TEXT;
      ALTER TABLE knowledge_bases ADD COLUMN ocr_model TEXT;
    `
  },
  {
    // v30: 会话置顶与归档——置顶参与列表排序权重，归档后主列表隐藏（可在归档区找回）
    version: 30,
    name: 'conv_pin_archive',
    up: `
      ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE conversations ADD COLUMN archived_at INTEGER;
    `
  },
  {
    // v31: 提示词片段库——用户自存常用提示词（支持 {{变量}} 占位），在聊天输入框就地选用
    version: 31,
    name: 'prompt_snippets',
    up: `
      CREATE TABLE IF NOT EXISTS prompt_snippets (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_prompt_snippets_updated_at ON prompt_snippets(updated_at DESC);
    `
  },
  {
    // v32: 会话智能标题——title_default=1 表示标题仍是系统占位，允许首轮消息自动命名；
    // 用户手动改名/自动命名完成后置 0。存量已有真实标题的会话回填 0，避免升级后被突然改名。
    version: 32,
    name: 'conv_title_default',
    up: `
      ALTER TABLE conversations ADD COLUMN title_default INTEGER NOT NULL DEFAULT 1;
      UPDATE conversations SET title_default = 0 WHERE title IS NOT NULL AND title <> '新对话';
    `
  },
  {
    // v33: KB 问答留痕——每个问答会话一行，消息体（含引用来源）JSON 存储，
    // 关窗/切库后可回看与继续追问；KB 删除时随库级联清理
    version: 33,
    name: 'kb_ask_sessions',
    up: `
      CREATE TABLE IF NOT EXISTS kb_ask_sessions (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        messages_json TEXT NOT NULL DEFAULT '[]',
        provider_id TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kb_ask_sessions_kb ON kb_ask_sessions(kb_id, updated_at DESC);
    `
  },
  {
    // v34: 消息引用回复——user 消息可引用会话内另一条消息（reply_to_id 指向被引用消息 id）
    version: 34,
    name: 'message_reply_to',
    up: `
      ALTER TABLE messages ADD COLUMN reply_to_id TEXT;
    `
  },
  {
    // v35: 消息收藏星标——starred 标记重要消息，侧边栏收藏列表跨会话统一查看
    version: 35,
    name: 'message_starred',
    up: `
      ALTER TABLE messages ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS idx_messages_starred ON messages(starred, created_at DESC);
    `
  },
  {
    // v36: 输入草稿持久化——按会话存未发送文本，切会话/重启不丢；独立表避免列表带出草稿全文
    version: 36,
    name: 'conversation_drafts',
    up: `
      CREATE TABLE IF NOT EXISTS conversation_drafts (
        conversation_id TEXT PRIMARY KEY,
        draft TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `
  },
  {
    // v37: 会话分组文件夹——组按助手维度归集（NULL 覆盖默认/自由会话）；会话 group_id NULL=未分组
    version: 37,
    name: 'conversation_groups',
    up: `
      CREATE TABLE IF NOT EXISTS conversation_groups (
        id TEXT PRIMARY KEY,
        assistant_id TEXT,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      ALTER TABLE conversations ADD COLUMN group_id TEXT;
    `
  },
  {
    // v38: 会话备注——note NULL=无备注；不参与搜索/排序，仅列表展示与 hover
    version: 38,
    name: 'conversation_note',
    up: `
      ALTER TABLE conversations ADD COLUMN note TEXT;
    `
  },
  {
    // v39: 会话级系统提示词覆盖——NULL=使用助手默认，TEXT 存覆盖内容
    version: 39,
    name: 'conversation_system_prompt_override',
    up: `
      ALTER TABLE conversations ADD COLUMN system_prompt_override TEXT;
    `
  },
  {
    // v40: 消息置顶——会话内钉住关键消息，ChatView 顶部横幅展示；0/1 存布尔
    version: 40,
    name: 'message_pinned',
    up: `
      ALTER TABLE messages ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS idx_messages_pinned ON messages(conversation_id, pinned);
    `
  },
  {
    // v41: MCP http 传输自定义请求头（如 Authorization: Bearer）；JSON 对象字符串，NULL 视为 {}
    version: 41,
    name: 'mcp_server_headers',
    up: `
      ALTER TABLE mcp_servers ADD COLUMN headers TEXT;
    `
  },
  {
    // v42: 文本类文档（手工录入/消息附件）原文留存——source 存的是标题/msg_* 标记而非文件路径，
    // 重建索引必须有原文（否则 ingestDocument 会把 source 当路径读文件必失败）；文件/URL 类恒 NULL
    version: 42,
    name: 'kb_document_raw_text',
    up: `
      ALTER TABLE kb_documents ADD COLUMN raw_text TEXT;
    `
  },
  {
    // v43: 循环提醒规则——NULL=一次性，JSON 字符串存 daily/weekly/monthly 规则。
    // scheduler 到点先取此列，非空则 scheduleNext 重排 pending（不新建记录），空则正常 fired。
    version: 43,
    name: 'reminder_repeat_rule',
    up: `
      ALTER TABLE reminders ADD COLUMN repeat_rule TEXT;
    `
  },
  {
    // v44: SEC-5 —— MCP 工具默认需人工确认；每 Server 一个显式「只读信任」开关（默认 0=关）。
    // 开启后该 Server 命中 get/list/read 等只读前缀的工具才免确认（工具名由 Server 自报，不可信）。
    version: 44,
    name: 'mcp_server_trust_readonly',
    up: `
      ALTER TABLE mcp_servers ADD COLUMN trust_read_only INTEGER NOT NULL DEFAULT 0;
    `
  },
  {
    // v45: MCP 工具调用记录落库。此前只有渲染端内存 200 行，刷新/重启即清，
    // 「昨晚那次调用到底返了什么」答不出来。按 server 环形保留最近若干条（repo 写入后裁剪），
    // 预览字段在写入前已脱敏 + 截断（见 src/main/mcp/call-summary.ts）。
    version: 45,
    name: 'mcp_call_log',
    up: `
      CREATE TABLE IF NOT EXISTS mcp_call_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        ok INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        args_preview TEXT,
        result_preview TEXT,
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_call_log_server ON mcp_call_log(server_id, created_at);
    `
  },
  {
    // v46: Agent 分步明细拆出输入/输出。此前 trace 只有一个 total_tokens，
    // 「一次查天气 11k tokens」答不出贵在哪——输入（每步重发的上下文）与输出必须分开看。
    // 可空：旧行与不上报 usage 的端点留 NULL，读取侧按 undefined 降级为只显示合计。
    version: 46,
    name: 'agent_trace_usage_split',
    up: `
      ALTER TABLE agent_traces ADD COLUMN prompt_tokens INTEGER;
      ALTER TABLE agent_traces ADD COLUMN completion_tokens INTEGER;
    `
  },
  {
    // v47: 知识库相似度阈值（增强 B4）。此前「注入哪几条」完全由排名决定——融合后 topN 里
    // 照样混着与问题无关的片段，而「注入越多越容易被材料带偏」在本机小模型上尤其致命。
    // REAL 不是 INTEGER：0.32 这种量级才有区分度；DEFAULT 0 = 不过滤，旧库行为一字不变。
    version: 47,
    name: 'kb_min_score',
    up: `
      ALTER TABLE knowledge_bases ADD COLUMN min_score REAL NOT NULL DEFAULT 0;
    `
  },
  {
    // v48: 多角色编排的归因位（docs/agent-multi-role-plan.md 的 143；写入方在 144）。
    //
    // **决策② 用户 2026-10-15 选定「子代理用独立会话」**，于是这三列的家这样分，不是随手加的：
    //  · `conversations.parent_conversation_id` —— 子会话挂在哪个父会话下（列表隐藏、删除级联、追溯都走它）；
    //  · `conversations.role_key` —— **角色归会话**：独立会话意味着"一个子会话就是一个角色的一摊活"，
    //    所以角色只有这一个家。方案初稿写的是加在 `agent_traces` 上，那是决策②没定时的形状；
    //    两处都放＝同一份口径写两处（V4-Iter-117 那族"改一处等于把 bug 挪个地方"），故撤掉 trace 侧的 role_key。
    //  · `agent_traces.parent_request_id` —— 子运行的每一步指回**控制器那一次 request**。
    //    成本轴（146）要回答"这次编排一共花了多少 token"，靠会话归属聚合不到单次 request 这一层，
    //    而 traces 是这里唯一能承载"我的父运行是谁"的地方（没有独立的 runs 表）。
    // 三列都可空：旧行与所有现网会话读成 NULL ⇒ 渲染层按"没有父/没有角色"降级，行为一字不变。
    version: 48,
    name: 'agent_role_lineage',
    up: `
      ALTER TABLE conversations ADD COLUMN parent_conversation_id TEXT;
      ALTER TABLE conversations ADD COLUMN role_key TEXT;
      ALTER TABLE agent_traces ADD COLUMN parent_request_id TEXT;
    `
  },
  {
    // v49: 给 `agent_traces` 的三张查询脸补索引（V4-Iter-168）。
    //
    // 为什么现在加：这张表从建表起就只有主键，**每一次按 request/会话的读取都是全表扫**。
    // 探针实测（本机、每形状 300 次取中位数）：5,000 行时 0.39–0.65 ms/次，50,000 行时 4.6–7.8 ms/次
    // ⇒ 随行数线性涨，而这恰恰是全库增长最快的表（编排每落一步一行）。今天没人觉得慢，
    // 但 163 与 166 又各自新增了一类按条件的读法（`parent_request_id = ?` 的树聚合、
    // `conversation_id = ?` 的级联删除），所以趁它小的时候加，比以后带着锁去补容易得多。
    //
    // 三张索引各自对着一个真实查询形状，不加"以后可能用得上"的：
    //  · `request_id` —— listByRequest / statsByRequest / latestTracesByConversation（面板展开分步明细）
    //  · `(conversation_id, created_at)` —— listByConversation / latestRequestId / sessionStats / 166 的级联删除。
    //    带第二列不只是"顺手"：那两条读取都带 `ORDER BY created_at DESC`，只建单列时计划里还剩
    //    一句 `USE TEMP B-TREE FOR ORDER BY`（50,000 行实测 latestRequestId 0.171→0.080 ms；
    //    5,000 行时这点差落在噪声里 ⇒ 这条收益要到库大起来才看得见，如实记）。
    //  · `parent_request_id` —— 163 的整棵编排树聚合
    // 写侧代价同样量过（WAL、autocommit 逐行插）：50,000 行 0.084 → 0.189 ms/行，
    // 200,000 行 0.098 → 0.213 ms/行（V4-Iter-173 复核：每行代价基本不随表变大，B 树是 log），
    // 而一步 LLM 调用是几百 ms 量级；库文件 50,000 行 3.7 → 6.1 MB、200,000 行 18.0 → 29.1 MB。
    //
    // 2026-10-17（V4-Iter-173）把上面那组数在 200,000 行上重跑了一遍，两点值得留在代码里：
    //  · 全表扫侧 5k→200k（40× 行数）实测涨 35–51 倍，加完索引后三档中位数都平（0.07–0.20 ms）；
    //  · **复合那一支（带 `created_at`）的收益真正的自变量是「单个会话有多少行」，不是表多大**——
    //    同样 200,000 行的库，把某个会话堆到 50,000 行时只建单列的那版 `latestRequestId` 要 20.2 ms、
    //    `listByConversation` 47.9 ms，复合版 0.073 / 0.114 ms 不变（`USE TEMP B-TREE FOR ORDER BY` 被消掉）。
    //    长会话是这个表的常态（一个会话反复跑编排），所以这一列不是"以后可能用得上"。
    // `IF NOT EXISTS` 是必须的：老库可能已有同名索引（幂等重跑，同 v46/v48 那条规矩）。
    version: 49,
    name: 'agent_traces_indexes',
    up: `
      CREATE INDEX IF NOT EXISTS idx_agent_traces_request ON agent_traces(request_id);
      CREATE INDEX IF NOT EXISTS idx_agent_traces_conversation ON agent_traces(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_agent_traces_parent_request ON agent_traces(parent_request_id);
    `
  },
  {
    // v50: 给 `agent_traces` 补上「这一步到底做了什么」的三列（V4-Iter-232）。
    //
    // 为什么非加不可：这张表从建表起只有 step_type／tool_name／耗时／token／status／error，
    // 于是**参数与返回值一个都没落**。后果不是"调试不方便"，是两件事做不了：
    //  ① 事后诊断——"第 4 步失败了"这句话里没有参数，用户和我们都只能靠猜；
    //  ② 断点续跑——主流 harness 的恢复形状是"快照 + 从中断点重放"，而重放要知道当时传了什么；
    //     现在审批弹窗挂在半路时进程崩了，连"停在哪个工具的哪一次调用"都没存（§231 的台账里记着这条）。
    // 顺带把 `model` 落进每一行：跨模型角色（§145／§150）之后，"这一步是哪台模型跑的"
    // 不再能由会话上的那一个 `model` 推出来（子运行可以换模型），而委派的整棵树聚合正需要它。
    //
    // 三列都可空且默认 NULL ⇒ 老库行为不变（旧行照旧读得出）；写入端**必须自己截断**
    // （上限见 `agent/engine.ts` 的 TRACE_TEXT_MAX_CHARS），库这一层不兜——兜了就没人管体积了。
    // 体积是有代价的：v49 那批实测每行 18–150 字节量级，加上这两列最多能到 2×TRACE_TEXT_MAX_CHARS
    // ≈ 8 KB/行，所以卸载／截断上限要跟着数据健康屏那个观察口一起看（台账 §232 的"未做"段）。
    version: 50,
    name: 'agent_trace_step_payload',
    up: `
      ALTER TABLE agent_traces ADD COLUMN tool_args TEXT;
      ALTER TABLE agent_traces ADD COLUMN tool_result TEXT;
      ALTER TABLE agent_traces ADD COLUMN model TEXT;
    `
  },
  {
    // §236 第三层的地基：技能正文之外的东西落 <DATA_DIR>/skills/<id>/（路径由 id 推出，不占列），
    // 库里只需要回答一件事——这条技能的正文要不要常驻。默认 1 = 今天的行为，
    // 老库升上来一个字节都不用改；把它做成一列而不是拍个全局开关，是因为"哪些技能该常驻"
    // 只有用户知道（本机小模型很可能不去调 load_skill，默认关掉等于把技能废掉）。
    version: 51,
    name: 'skill_resident',
    up: `
      ALTER TABLE skills ADD COLUMN resident INTEGER NOT NULL DEFAULT 1;
    `
  },
  {
    version: 52,
    name: 'kb_doc_updated_at',
    up: `
      ALTER TABLE kb_documents ADD COLUMN updated_at INTEGER;
    `
  },
  {
    version: 53,
    name: 'approval_events',
    up: `
      CREATE TABLE IF NOT EXISTS approval_events (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        assistant_id TEXT,
        step_index INTEGER,
        tool_call_id TEXT,
        tool_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('auto_allow', 'user_approve', 'user_deny', 'timeout_deny', 'policy_deny')),
        reason_code TEXT,
        scope TEXT NOT NULL DEFAULT 'once' CHECK (scope IN ('once', 'session')),
        args_digest TEXT,
        args_redacted TEXT,
        actor TEXT NOT NULL DEFAULT 'local_user',
        requested_at INTEGER NOT NULL,
        decided_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_approval_events_conversation
        ON approval_events(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_approval_events_created
        ON approval_events(created_at);
      CREATE INDEX IF NOT EXISTS idx_approval_events_request
        ON approval_events(request_id);
    `
  },
  {
    // v54：让「某一步的工具输出」能反查到全文（P0-5 冷 blob 第一批，方案 B）。
    //
    // 为什么是引用而不是搬家：工具的完整返回值**本来就已全量落在 `messages.content`**
    // （engine.ts 写 tool 消息时原样存），卸载文件只是同一份内容的可读缓存。
    // 所以这里只补一条指针，不新建 blob 存储、不做引用计数表。
    //
    // 三列都由写入端按需填，旧行与「内容没超过截断上限」的行一律 NULL——
    // NULL 的语义是**从未留全文**，不是"清理过"；判定函数见 `agent/trace-replay.ts`。
    //
    // `result_chars` 存的是 **JS String.length（Unicode 字符数）**，不是字节数，也不是 UTF-8 编码后的长度：
    // 它要与 `capTraceText` 尾巴里那句"完整 N 字符"一致，名字带 `_chars` 就是为了不再出现
    // "叫 bytes 却装字符数"的口径混用。
    //
    // ALTER 不可重入，但迁移表（schema_migrations）保证这条只执行一次；
    // 测试会退回版本号重跑，验证重复执行与旧行兼容。
    version: 54,
    name: 'agent_trace_cold_ref',
    up: `
      ALTER TABLE agent_traces ADD COLUMN message_id TEXT;
      ALTER TABLE agent_traces ADD COLUMN cold_ref TEXT;
      ALTER TABLE agent_traces ADD COLUMN result_chars INTEGER;
    `
  },
  {
    // v55：执行后变更清单（P0-3b，只读事实，不提供回滚）。
    //
    // 为什么挂在 `agent_traces` 上而不是新建表：会话删除、重跑清理、脱敏、回放三档等生命周期
    // 都已经围绕这一行转；新开一张表就得把它们逐条复制一遍，且很容易漏级联。
    // 这一列只存 JSON 字符串（形状见 `shared/types.ts` 的 `WorkspaceChangeSet`），
    // 写入端有硬上限（100 条 / 32k 字符），超限整次降级为「本次未记录变更」。
    //
    // NULL 的语义是**没记录**（旧行、本步没有 shell/MCP 调用、前扫失败），
    // 与"没有变更"不是一回事；渲染端必须分开说。
    version: 55,
    name: 'agent_trace_change_set',
    up: `
      ALTER TABLE agent_traces ADD COLUMN change_set TEXT;
    `
  },
  {
    // v56：给**已存在**的内置助手补初始技能绑定（技能"启用即空转"的第二半）。
    //
    // 新装机的绑定来自 `extensions/assistants/*.json`（首次插入时由 upsertBuiltin 写入）；
    // 老库里的内置行早已存在，而 upsertBuiltin 对已有行**故意不写 skill_ids**（保留用户改动），
    // 于是新加的 json 绑定永远补不上——这一版只补这一件事。
    //
    // 三条硬口径：
    //  · 只动 `is_builtin=1` 的行；"我的助手"（含用户复制出来的副本）连条件都匹配不上；
    //  · **只做并集**：已有 skill_ids（用户/历史内容）原顺序保留，只追加缺失的内置 id，不覆盖；
    //  · **不动 enabled**：用户停用过的技能绑定后仍不生效（运行期 listEnabledByIds 还要 enabled=1），
    //    绑定是惰性的；本迁移不碰 skills 表。
    // 幂等：并集后长度没变就不落盘；重复执行（含退回版本号重跑）结果相同。
    version: 56,
    name: 'builtin_assistant_skill_bindings',
    up: (db) => {
      for (const [assistantId, skillIds] of Object.entries(BUILTIN_ASSISTANT_SKILL_IDS)) {
        mergeBuiltinSkillIds(db, assistantId, skillIds)
      }
    }
  },
  {
    // v57：会话级 Agent 模式开关（P0-4b-1）。
    //
    // 改前它只活在渲染层 state（`agentModeByConv`），重启即丢；产品语义一直是"每会话各自记住"，
    // 所以持久边界必须是会话行本身（删会话即随之清除，备份/恢复也天然一致）。
    //
    // 老会话口径**明确为关闭**：`NOT NULL DEFAULT 0`，不是 NULL。迁移前"没有条目"读出来的就是
    // false，迁移后行为逐字一致；不用 NULL 留一个"不知道开没开"的第三态。
    version: 57,
    name: 'conversation_agent_mode',
    up: `
      ALTER TABLE conversations ADD COLUMN agent_mode INTEGER NOT NULL DEFAULT 0;
    `
  },
  {
    // v58：删除 mcp_servers.enabled（死字段）。
    //
    // 它从来没有判定式：启动/重启/对账只校验记录存在，全仓没有一处用 enabled 决定行为；
    // 上一批（96cd45a）已摘掉表单里的「启用」勾选框，这一版把列本身删掉。
    //
    // 不可重入：SQLite 的 DROP COLUMN 没有 IF EXISTS，重复执行会报 "no such column"。
    // 本仓库测试惯例是删掉 schema_migrations 行再跑一遍，所以先用 table_info 守卫。
    // 内置 SQLite 3.53.4（>= 3.35），支持 ALTER TABLE ... DROP COLUMN，不倒表、不 VACUUM。
    version: 58,
    name: 'drop_mcp_servers_enabled',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(mcp_servers)').all() as Array<{ name: string }>
      if (!cols.some((c) => c.name === 'enabled')) return
      db.exec('ALTER TABLE mcp_servers DROP COLUMN enabled;')
    }
  },
  {
    // v59：历史 `agent:` 前缀一次性剥离（v2 方案 §4.1）。
    //
    // 前缀是把展示字段当类型标签，正是"跑一轮就从对话列表消失"的根因；v2 起能力只认
    // `conversations.agent_mode`，`model` 只存 `provider:model`。
    //
    // 只改 `model` 与 `agent_mode` 两列值，不新增表/列；`length(model) > 6` 排除正好是
    // `agent:` 的空模型行（保留原样，不写成空串）。幂等：正常升级后再次命中 0 行。
    version: 59,
    name: 'strip_agent_model_label',
    up: `
      UPDATE conversations
      SET model = substr(model, 7),
          agent_mode = 1
      WHERE model LIKE 'agent:%'
        AND length(model) > 6;
    `
  },
  {
    // v60：运行态持久化（B-3 / D4 已定）。
    //
    // 与 v59 的关系：v59 只改写 `conversations` 的既有列值，v60 **只新建表**、不读不改
    // `conversations` 任何一列，也不做历史回填（旧 run 只存在于 `agent_traces`，保留现状）。
    // 因此 v59 → v60 是纯增量，降级回旧版本时这张表会被忽略。
    //
    // 幂等：`CREATE TABLE/INDEX IF NOT EXISTS`，测试按惯例删掉 schema_migrations 的 v60 行
    // 再跑一遍迁移，第二遍是空操作；空库直接跑到 v60 与带数据升级得到同一结构。
    //
    // 为什么单独一张表而不是继续用 `conversations.status`：后者只容得下「每会话一个当前态」，
    // 既回答不了「上一轮怎么结束的」，也会把运行态混进身份表。这里按 requestId 一行一 run，
    // 终态（done/failed/aborted/interrupted）都可回溯；启动时把残留的 running/pending_approval
    // 标为 interrupted（见 runtime-registry.reconcileInterruptedRuns）。
    version: 60,
    name: 'conversation_runs',
    up: `
      CREATE TABLE IF NOT EXISTS conversation_runs (
        request_id      TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        mode            TEXT NOT NULL CHECK (mode IN ('chat','agent')),
        status          TEXT NOT NULL CHECK (status IN ('running','pending_approval','done','failed','aborted','interrupted')),
        started_at      INTEGER NOT NULL,
        ended_at        INTEGER,
        error_code      TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_conversation_runs_conv
        ON conversation_runs(conversation_id, started_at DESC);
    `
  },
  {
    // v61：会话未读（B-4 / D3 已定）。
    //
    // 为什么不另建表、也不放 app_config KV：未读是「每个会话一个布尔」，生命周期与会话完全一致
    // （删除会话即消失），放身份表的这一列最省清理逻辑，也天然满足「重启后保留」。
    // 唯一事实源就是这一列；运行时内存只记「哪扇窗在读哪个会话」，事件只是这一列的投影。
    // 幂等：先查 PRAGMA，列已在就跳过（SQLite 的 ADD COLUMN 没有 IF NOT EXISTS）。
    version: 61,
    name: 'conversation_unread',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>
      if (cols.some((c) => c.name === 'unread')) return
      db.exec('ALTER TABLE conversations ADD COLUMN unread INTEGER NOT NULL DEFAULT 0;')
    }
  },
  {
    // v62：MCP 调用记录补「来源」（V4-Iter-469）。
    //
    // v45 建表时这张表同时承接 Agent 循环与 MCP 面板的手工试运行，但两者在库里长得一模一样——
    // 「这次调用是模型发起的，还是用户在面板点试运行」只能靠猜。新列只做归因，不参与任何
    // 权限/审批判定，也不改原有打码与截断（见 src/main/mcp/call-summary.ts）。
    //
    // 历史行口径：v62 之前的记录没有来源信息，无法回溯区分，统一记为 'agent'——
    // 该表当年的主链路就是 Agent；不伪造 'manual'，也不引入第三态。
    // 幂等：SQLite 的 ADD COLUMN 没有 IF NOT EXISTS，先查 PRAGMA（同 v58/v61）。
    version: 62,
    name: 'mcp_call_log_source',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(mcp_call_log)').all() as Array<{ name: string }>
      if (cols.some((c) => c.name === 'source')) return
      db.exec("ALTER TABLE mcp_call_log ADD COLUMN source TEXT NOT NULL DEFAULT 'agent';")
    }
  },
  {
    // v63：技能的 `tags` / `category` 落库（导入链路此前解析出来又丢掉，界面永远看不到）。
    //
    // 两列都是**作者写的自由文本**，不是需要四语翻译的枚举：category 是一个短字符串，
    // tags 用 JSON 数组文本存——逗号拼接会把含逗号的标签切碎，而标签本来就是自由文本。
    // 默认值保证老库升上来可读：tags='[]'、category=''，读取端统一成 []/''，界面只在非空时渲染。
    // 空值语义是"作者未写"，不是"无分类"这个缺失态；与 v61/v62 一致，ADD COLUMN 先查 PRAGMA 保证可重跑。
    version: 63,
    name: 'skill_tags_category',
    up: (db) => {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(skills)').all() as Array<{ name: string }>).map((c) => c.name)
      )
      if (!cols.has('tags')) {
        db.exec("ALTER TABLE skills ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';")
      }
      if (!cols.has('category')) {
        db.exec("ALTER TABLE skills ADD COLUMN category TEXT NOT NULL DEFAULT '';")
      }
    }
  },
  {
    // v64：技能导入审计（装前静态扫描的旁路账本）。
    //
    // 只记「什么时候、从哪来、扫描分级」，不存 findings 的命中片段——那些是正文原文，
    // 可能带用户密钥；审计表不该成为第二个泄漏面。finding_codes 只是稳定码数组，
    // 供后续界面/诊断按码聚合，不随文案变化。
    // 不复用 approval_events：那张表的语义是「会话内工具审批」，conversation_id 必填，
    // 技能导入没有会话维度，硬塞会把两种事件混成一张脸。
    // 幂等：CREATE TABLE/INDEX IF NOT EXISTS；测试按惯例删掉 schema_migrations 的 v64 行再跑。
    version: 64,
    name: 'skill_import_audits',
    up: `
      CREATE TABLE IF NOT EXISTS skill_import_audits (
        id             TEXT PRIMARY KEY,
        skill_id       TEXT NOT NULL,
        skill_name     TEXT NOT NULL,
        source         TEXT NOT NULL CHECK (source IN ('file','folder','url')),
        source_detail  TEXT NOT NULL,
        scan_level     TEXT NOT NULL CHECK (scan_level IN ('none','info','notice','attention')),
        finding_codes  TEXT NOT NULL,
        finding_count  INTEGER NOT NULL,
        created_at     INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_skill_import_audits_skill
        ON skill_import_audits(skill_id, created_at DESC);
    `
  },
  {
    // v65：用户记忆可追溯——写入者来源、来源会话、软删除。
    //
    // 此前 `user_memory` 只有内容与时间戳：设置页手写与 Agent `memory_save` 写出来的行长得一模一样，
    // 删除是物理 DELETE，用户点错就再也找不回来。这三列只做归因与可撤销，不参与召回阈值
    // （仍是最新 50 条 / 单条 200 字 / 总 2000 字，见 shared/schemas/memory.ts）。
    //
    // 历史行口径：迁移前的两条写入路径无法回溯区分，统一记为 'legacy'——不猜 'user' 也不猜
    // 'agent'（同 v62 对历史 MCP 调用的处理思路：认不出来的就不假装认得）。
    // `deleted_at` 用可空时间戳而不是布尔：删除时间本身可回溯，NULL/非 NULL 天然是软删除判据。
    //
    // 幂等：SQLite 的 ADD COLUMN 没有 IF NOT EXISTS，先查 PRAGMA（同 v58/v61/v62/v63）；
    // 测试按惯例删掉 schema_migrations 的 v65 行再跑，第二遍是空操作。
    version: 65,
    name: 'user_memory_provenance',
    up: (db) => {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(user_memory)').all() as Array<{ name: string }>).map((c) => c.name)
      )
      if (!cols.has('source')) {
        db.exec(
          "ALTER TABLE user_memory ADD COLUMN source TEXT NOT NULL DEFAULT 'legacy' CHECK (source IN ('user','agent','legacy'));"
        )
      }
      if (!cols.has('conversation_id')) {
        db.exec('ALTER TABLE user_memory ADD COLUMN conversation_id TEXT;')
      }
      if (!cols.has('deleted_at')) {
        db.exec('ALTER TABLE user_memory ADD COLUMN deleted_at INTEGER;')
      }
    }
  },
  {
    // v66：运行检查点（可恢复的任务状态，第一层：只持久化"跑到哪"）。
    //
    // v60 的 `conversation_runs` 只记「跑过」：`status` 回答"怎么结束的"，`started_at/ended_at`
    // 回答"跑了多久"，但**没有一处**记"跑到第几步、下一步是什么"。于是重启后只能把残留一律
    // 标成 interrupted，用户看到的与实际情况一样粗糙——不知道这一轮是"从没动过手"还是
    // "工具已经改过文件"，也就无法判断能不能接着跑（两者风险完全不同）。
    //
    // 这一版只加**事实**，不自动续跑（续跑要工具幂等与补偿，下一轮再说）：
    //  · `stage`：进程倒下时正处于哪个阶段（preparing/model/tools/approval/final）；
    //  · `steps_done`：已完整走完的步数边界（第几步之前的工作已经落库/生效）；
    //  · `tool_steps_done`：已经进入过几次工具步。它是"有没有副作用"的唯一判据——
    //    没有幂等就不能假装工具没执行过，哪怕只进过一次工具步也只能判"重来"；
    //  · `resume_state`：重启对账时写下的判定（resumable=可从边界继续 / restart=只能重来）。
    //    只由 `interruptActive()` 写，运行中的行恒为 NULL（没被中断就没有"要不要续"的问题）。
    //
    // 历史行口径（同 v62/v65 的思路：认不出来就不假装认得）：三列事实字段保持 NULL，
    // **不给老记录编造阶段**；`interruptActive()` 对 stage IS NULL 的行判 'restart'——
    // 这正是 v60 的既有语义（残留=重来），只是从"默认行为"变成"写下来的结论"。
    //
    // 幂等：SQLite 的 ADD COLUMN 没有 IF NOT EXISTS，先查 PRAGMA（同 v58/v61/v62/v63/v65）；
    // 测试按惯例删掉 schema_migrations 的 v66 行再跑，第二遍是空操作。
    version: 66,
    name: 'conversation_runs_checkpoint',
    up: (db) => {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(conversation_runs)').all() as Array<{ name: string }>).map((c) => c.name)
      )
      if (!cols.has('stage')) {
        db.exec(
          "ALTER TABLE conversation_runs ADD COLUMN stage TEXT CHECK (stage IN ('preparing','model','tools','approval','final'));"
        )
      }
      if (!cols.has('steps_done')) {
        db.exec('ALTER TABLE conversation_runs ADD COLUMN steps_done INTEGER;')
      }
      if (!cols.has('tool_steps_done')) {
        db.exec('ALTER TABLE conversation_runs ADD COLUMN tool_steps_done INTEGER;')
      }
      if (!cols.has('resume_state')) {
        db.exec(
          "ALTER TABLE conversation_runs ADD COLUMN resume_state TEXT CHECK (resume_state IN ('resumable','restart'));"
        )
      }
    }
  },
  {
    // v67：成品文件登记表（文件本体在 DATA_DIR/generated/，这里只存索引与归属）。
    //
    // 不建 `(request_id, step_index)` 唯一索引：一个工具步里可能并行发出多个工具调用，
    // 同一 stepIndex 生成两份产物是合法行为；幂等只在 service 层按「request + step + kind + title」
    // 查已有行（重启重放时返回原产物），用唯一索引会把并行调用误判成冲突。
    //
    // 幂等：CREATE TABLE/INDEX IF NOT EXISTS，测试删掉 schema_migrations 的 v67 行重跑是空操作。
    version: 67,
    name: 'artifacts',
    up: `
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('pptx','md')),
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        size INTEGER NOT NULL,
        conversation_id TEXT,
        request_id TEXT,
        step_index INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_artifacts_created ON artifacts(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_artifacts_conversation ON artifacts(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_artifacts_run_step ON artifacts(request_id, step_index);
    `
  },
  {
    // v68：artifacts.kind 的 CHECK 扩到 docx（SQLite 不能改 CHECK，只能重建表）。
    // 口径与 v67 一致：不建唯一索引，幂等由 service 层按「request + step + kind + title」兜；
    // 重建时保留全部行与三个索引，允许重复执行（先 IF EXISTS 清掉中间表与旧索引）。
    version: 68,
    name: 'artifacts-docx-kind',
    up: `
      DROP INDEX IF EXISTS idx_artifacts_created;
      DROP INDEX IF EXISTS idx_artifacts_conversation;
      DROP INDEX IF EXISTS idx_artifacts_run_step;
      DROP TABLE IF EXISTS artifacts_v67;
      ALTER TABLE artifacts RENAME TO artifacts_v67;
      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('pptx','docx','md')),
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        size INTEGER NOT NULL,
        conversation_id TEXT,
        request_id TEXT,
        step_index INTEGER,
        created_at INTEGER NOT NULL
      );
      INSERT INTO artifacts (id, kind, title, file_name, size, conversation_id, request_id, step_index, created_at)
        SELECT id, kind, title, file_name, size, conversation_id, request_id, step_index, created_at
        FROM artifacts_v67;
      DROP TABLE artifacts_v67;
      CREATE INDEX IF NOT EXISTS idx_artifacts_created ON artifacts(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_artifacts_conversation ON artifacts(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_artifacts_run_step ON artifacts(request_id, step_index);
    `
  },
  {
    // v69：artifacts.kind 的 CHECK 再扩到 xlsx（SQLite 不能改 CHECK，只能重建表）。
    // 口径与 v67/v68 一致：不建唯一索引，幂等由 service 层按「request + step + kind + title」兜；
    // 重建时保留全部行与三个索引，允许重复执行（先 IF EXISTS 清掉中间表与旧索引）。
    version: 69,
    name: 'artifacts-xlsx-kind',
    up: `
      DROP INDEX IF EXISTS idx_artifacts_created;
      DROP INDEX IF EXISTS idx_artifacts_conversation;
      DROP INDEX IF EXISTS idx_artifacts_run_step;
      DROP TABLE IF EXISTS artifacts_v68;
      ALTER TABLE artifacts RENAME TO artifacts_v68;
      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('pptx','docx','xlsx','md')),
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        size INTEGER NOT NULL,
        conversation_id TEXT,
        request_id TEXT,
        step_index INTEGER,
        created_at INTEGER NOT NULL
      );
      INSERT INTO artifacts (id, kind, title, file_name, size, conversation_id, request_id, step_index, created_at)
        SELECT id, kind, title, file_name, size, conversation_id, request_id, step_index, created_at
        FROM artifacts_v68;
      DROP TABLE artifacts_v68;
      CREATE INDEX IF NOT EXISTS idx_artifacts_created ON artifacts(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_artifacts_conversation ON artifacts(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_artifacts_run_step ON artifacts(request_id, step_index);
    `
  },
  {
    // v70：多文件项目（目录形态产物）。artifacts 只表示单文件，这里单独建两张表：
    // projects 存项目元数据与幂等键，project_files 存写盘前的 {path, sha256, size} 清单。
    // 只新增表，不重建 artifacts，既有行与索引原样保留。
    version: 70,
    name: 'projects',
    up: `
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        dir_name TEXT NOT NULL,
        file_count INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        conversation_id TEXT,
        request_id TEXT,
        step_index INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_files (
        project_id TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        PRIMARY KEY (project_id, path),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_projects_created ON projects(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_projects_conversation ON projects(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_projects_run_step ON projects(request_id, step_index);
      CREATE INDEX IF NOT EXISTS idx_project_files_project ON project_files(project_id);
    `
  },
  {
    // v71：旁路 LLM 调用计费（规划/上下文摘要/降级收尾）。
    // 不并进 messages.usage：旁路调用不是对话消息，混写会污染逐轮明细与按消息跳转；
    // 这里单独存一条事件，usage JSON 与 messages 同形，聚合时与主循环同一套单价计算。
    // 历史会话不回填，只从本版起记录；conversation_id 允许为空（防御老调用链）。
    version: 71,
    name: 'usage_events',
    up: `
      CREATE TABLE IF NOT EXISTS usage_events (
        id TEXT PRIMARY KEY,
        conversation_id TEXT,
        request_id TEXT,
        step_index INTEGER,
        kind TEXT NOT NULL CHECK (kind IN ('planning','summary','degrade')),
        provider TEXT,
        model TEXT,
        usage TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_events_created ON usage_events(created_at);
      CREATE INDEX IF NOT EXISTS idx_usage_events_conversation ON usage_events(conversation_id, created_at);
    `
  },
  {
    // v72：安全动作审计（SEC-1 降级留痕）。
    // 只记「加密模式切换让凭据保护发生了什么变化」，不记凭据值；
    // 与 approval_events（工具调用审批）分开：这里没有会话/步骤语义，且必须在禁用/启用加密后仍可读。
    version: 72,
    name: 'security_events',
    up: `
      CREATE TABLE IF NOT EXISTS security_events (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        detail TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at DESC);
    `
  },
  {
    // v73：长任务续跑（P1-3a）的三列前置条件。
    // 为什么不靠时间戳猜锚点：用户可能在崩溃后先发了别的消息，`started_at` 之后的第一条 user 消息
    // 不一定是这一轮的用户消息；把锚点写死在 run 行上，续跑才知道该接哪段上下文（也不重复插用户消息）。
    // `workspace_dir` / `tool_permissions_sig` 是**起点快照**：续跑时与当前值比对，不一致就 fail-closed，
    // 而不是拿着旧计划在新目录/新授权下继续跑。三列都可为 NULL（老行 / 还没走到第一个检查点），
    // 老行一律按 restart 判定，不猜。
    version: 73,
    name: 'conversation_runs_resume_anchor',
    up: `
      ALTER TABLE conversation_runs ADD COLUMN anchor_user_message_id TEXT;
      ALTER TABLE conversation_runs ADD COLUMN workspace_dir TEXT;
      ALTER TABLE conversation_runs ADD COLUMN tool_permissions_sig TEXT;
    `
  },
  {
    // v74：流程模板（P1-5 第一刀）。
    // 只存「一次成功 run 的形状」：工具序列（含参数键名，不含参数值）、提示词摘要、引用清单。
    // `tool_permissions` 是**本机**的授权决定：导出时剔除，导入时一律写 '[]'（SEC-3 同口径）。
    // 引用（技能/知识库/MCP/绝对路径）按原样存下来，启动前再校验——跨机失效要能说清缺的是哪个，
    // 所以不在这里做「导入时过滤」，那是助手导入的策略（助手缺引用还能用，模板缺引用就跑不出那条流程）。
    version: 74,
    name: 'agent_runbooks',
    up: `
      CREATE TABLE IF NOT EXISTS agent_runbooks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt_summary TEXT NOT NULL,
        steps TEXT NOT NULL,
        refs TEXT NOT NULL,
        tool_permissions TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_runbooks_updated ON agent_runbooks(updated_at DESC);
    `
  },
  {
    // v75：per-run 工具授权（P1-5 第三刀）。
    // 只加一列、不回填：老 run 为 NULL ⇒ 续跑继续走 v73 的「当前助手签名」口径，历史不被误判。
    // 新 run 在第一个检查点与 sig 同一句写入：mode/toolIds/来源模板 id 都在这列里，
    // 续跑才能区分「助手收回了权限」「用户改了模板勾选」「工具已不存在」三种拦截原因。
    version: 75,
    name: 'conversation_runs_tool_scope',
    up: `
      ALTER TABLE conversation_runs ADD COLUMN tool_scope_json TEXT;
    `
  },
  {
    // v76：模型级启用白名单（providers.enabled_models）。
    //
    // 三态语义（与 models 的「空」区分开）：
    //  · NULL = 未配置（老库 / 新服务商）⇒ 全部 models 视为启用，升级零感知；
    //  · []   = 用户明确全部停用；
    //  · ["a"] = 白名单，读取时与 models 求交集。
    // 不回填：回填会让老用户重新拉取后新模型默认变成「未启用」，与定稿决策 3 相反。
    // 一旦用户在设置页动过启用集，才物化成显式数组。
    // 幂等：SQLite 的 ADD COLUMN 没有 IF NOT EXISTS，先查 PRAGMA（同 v61/v62/v63）。
    version: 76,
    name: 'provider_enabled_models',
    up: (db) => {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(providers)').all() as Array<{ name: string }>).map(
          (c) => c.name
        )
      )
      if (!cols.has('enabled_models')) {
        db.exec('ALTER TABLE providers ADD COLUMN enabled_models TEXT;')
      }
    }
  },
  {
    // v77：连接器「启用/自动连接」状态与目录来源。
    //
    // auto_connect：只在用户显式启用（启动成功/目录安装）后置 1，应用重启时据此恢复连接；
    // 显式停止/删除会清 0。不复用 v58 已删除的 enabled 列（语义不同，且那列已作为历史债清掉）。
    // catalog_id：从连接器目录安装时记录目录 id，列表卡片据此展示「它能干什么」。
    // 幂等：SQLite 的 ADD COLUMN 没有 IF NOT EXISTS，先查 PRAGMA（同 v61/v62/v63）。
    version: 77,
    name: 'mcp_auto_connect_catalog',
    up: (db) => {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(mcp_servers)').all() as Array<{ name: string }>).map(
          (c) => c.name
        )
      )
      if (!cols.has('auto_connect')) {
        db.exec('ALTER TABLE mcp_servers ADD COLUMN auto_connect INTEGER NOT NULL DEFAULT 0;')
      }
      if (!cols.has('catalog_id')) {
        db.exec('ALTER TABLE mcp_servers ADD COLUMN catalog_id TEXT;')
      }
    }
  },
  {
    // v78：远程 MCP 的 OAuth 授权方式与凭据表。
    //
    // auth_mode：none | headers | oauth。旧记录默认 headers（保留原有静态 Header 行为），
    // stdio 由仓储归一化为 none。OAuth token/client_secret 只以字段级密文落盘，
    // 明文 token 不进入 IPC/日志。
    version: 78,
    name: 'mcp_oauth_credentials',
    up: (db) => {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(mcp_servers)').all() as Array<{ name: string }>).map(
          (c) => c.name
        )
      )
      if (!cols.has('auth_mode')) {
        db.exec("ALTER TABLE mcp_servers ADD COLUMN auth_mode TEXT NOT NULL DEFAULT 'headers';")
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS mcp_oauth_credentials (
          server_id TEXT PRIMARY KEY,
          issuer TEXT,
          authorization_endpoint TEXT,
          token_endpoint TEXT,
          registration_endpoint TEXT,
          revocation_endpoint TEXT,
          client_id TEXT,
          client_secret_enc TEXT,
          token_endpoint_auth_method TEXT,
          access_token_enc TEXT,
          refresh_token_enc TEXT,
          token_type TEXT,
          scope TEXT,
          expires_at INTEGER,
          status TEXT NOT NULL DEFAULT 'needs_reauth',
          last_error TEXT,
          updated_at INTEGER NOT NULL
        )
      `)
    }
  },
  {
    // v79：短中文（1–2 字）全文检索辅助表。
    // trigram 表（v18）对 <3 字符的 CJK 恒空，向量路是语义相似而非字面命中；
    // 新增 unicode61 表写入 cjk_spaced() 单字展开文本，配合查询侧相邻短语 MATCH 精确命中短词。
    // 触发器与 v18 同构：chunk 插入/删除/内容更新自动同步，不改 kb-chunk.repo 的写入链路。
    // U-12④：回填改分块断点续跑（同 v18）。
    version: 79,
    name: 'kb_chunks_fts_short',
    chunked: true,
    up: (db, ctx) => {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts_short USING fts5(
          content,
          doc_id UNINDEXED,
          kb_id UNINDEXED,
          chunk_id UNINDEXED,
          tokenize='unicode61'
        );

        CREATE TRIGGER IF NOT EXISTS kb_chunks_short_ai AFTER INSERT ON kb_chunks BEGIN
          INSERT INTO kb_chunks_fts_short(content, doc_id, kb_id, chunk_id)
            VALUES (cjk_spaced(new.content), new.doc_id, new.kb_id, new.id);
        END;

        CREATE TRIGGER IF NOT EXISTS kb_chunks_short_ad AFTER DELETE ON kb_chunks BEGIN
          DELETE FROM kb_chunks_fts_short WHERE chunk_id = old.id;
        END;

        CREATE TRIGGER IF NOT EXISTS kb_chunks_short_au AFTER UPDATE OF content ON kb_chunks BEGIN
          DELETE FROM kb_chunks_fts_short WHERE chunk_id = old.id;
          INSERT INTO kb_chunks_fts_short(content, doc_id, kb_id, chunk_id)
            VALUES (cjk_spaced(new.content), new.doc_id, new.kb_id, new.id);
        END;
      `)

      const finish = (): void => markMigrationApplied(db, 79, 'kb_chunks_fts_short')
      const opts: FtsBackfillOpts = {
        version: 79,
        label: 'kb_chunks_fts_short(unicode61)',
        targets: [
          {
            table: 'kb_chunks_fts_short',
            insertSql:
              'INSERT INTO kb_chunks_fts_short(content, doc_id, kb_id, chunk_id) VALUES (?, ?, ?, ?)',
            transform: 'cjk_spaced'
          }
        ],
        reset: () => {
          db.exec('DELETE FROM kb_chunks_fts_short')
        }
      }
      if (ctx?.backfillWithProgress) return ctx.backfillWithProgress(opts).then(finish)
      backfillKbChunksFts(db, opts)
      finish()
      return
    }
  },
  {
    // 技能升级阶段 1：版本/来源/内容哈希 + 历史版本表。
    // 老库全部走默认值（''/0），不改变任何现有技能的注入与启停行为；
    // 历史表只在"同来源更新/用户编辑"时写入，给回滚提供依据，不自动清理。
    version: 80,
    name: 'skill_versions',
    up: (db) => {
      const skillColumns = new Set(
        (db.prepare('PRAGMA table_info(skills)').all() as Array<{ name: string }>).map((c) => c.name)
      )
      const addColumn = (name: string, decl: string): void => {
        if (!skillColumns.has(name)) db.exec(`ALTER TABLE skills ADD COLUMN ${name} ${decl}`)
      }
      addColumn('version', "TEXT NOT NULL DEFAULT ''")
      addColumn('author', "TEXT NOT NULL DEFAULT ''")
      addColumn('license', "TEXT NOT NULL DEFAULT ''")
      addColumn('source_url', "TEXT NOT NULL DEFAULT ''")
      addColumn('source_commit', "TEXT NOT NULL DEFAULT ''")
      addColumn('content_hash', "TEXT NOT NULL DEFAULT ''")
      addColumn('installed_at', 'INTEGER NOT NULL DEFAULT 0')

      db.exec(`
        CREATE TABLE IF NOT EXISTS skill_versions (
          id TEXT PRIMARY KEY,
          skill_id TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          icon TEXT NOT NULL DEFAULT '',
          content TEXT NOT NULL DEFAULT '',
          category TEXT NOT NULL DEFAULT '',
          tags TEXT NOT NULL DEFAULT '[]',
          version TEXT NOT NULL DEFAULT '',
          author TEXT NOT NULL DEFAULT '',
          license TEXT NOT NULL DEFAULT '',
          source_url TEXT NOT NULL DEFAULT '',
          source_commit TEXT NOT NULL DEFAULT '',
          content_hash TEXT NOT NULL DEFAULT '',
          imported_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_skill_versions_skill_at
          ON skill_versions(skill_id, imported_at DESC);
      `)
    }
  },
  {
    // P1-3d：run 起点的工作目录内容指纹。NULL＝v81 之前的老 run，续跑继续走 v73 路径口径；
    // 新 run 必须写指纹（读不全时写 degraded），续跑侧 fail-closed。
    version: 81,
    name: 'conversation_runs_workspace_fingerprint',
    up: (db) => {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(conversation_runs)').all() as Array<{ name: string }>).map((c) => c.name)
      )
      if (!cols.has('workspace_fingerprint_json')) {
        db.exec('ALTER TABLE conversation_runs ADD COLUMN workspace_fingerprint_json TEXT;')
      }
    }
  },
  {
    // P2-3：导入结果审计（与 v64 的静态扫描分级分开）。
    // 只存来源/校验状态/计数/错误码，不存包正文、findings examples、env/headers 值。
    version: 82,
    name: 'import_result_audits',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS import_result_audits (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          source TEXT NOT NULL,
          source_detail TEXT NOT NULL DEFAULT '',
          checksum TEXT NOT NULL DEFAULT '',
          ok INTEGER NOT NULL,
          error_code TEXT NOT NULL DEFAULT '',
          imported_count INTEGER NOT NULL DEFAULT 0,
          failed_count INTEGER NOT NULL DEFAULT 0,
          cleared_key_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_import_result_audits_kind_at
          ON import_result_audits(kind, created_at DESC);
      `)
    }
  },
  {
    // v83: messages 补 `(conversation_id, created_at)` 复合索引（PERF-04）。
    //
    // 为什么非加不可：messages 现有三张索引（idx_messages_created_at / idx_messages_starred /
    // idx_messages_pinned(conversation_id, pinned)）都同时服务不了
    // `WHERE conversation_id=? ORDER BY created_at` —— listByConversation / last_preview 相关子查询
    // （conversations 列表每行一次 `ORDER BY created_at DESC LIMIT 1`）全走 TEMP B-TREE 排序。
    // 与 v49 给 agent_traces 加复合索引时记下的结论同构：收益的自变量是「单个会话有多少行」，
    // 长会话是这个表的常态。消息列表与会话列表都是每次进入界面必触发的读路径。
    //
    // 写侧代价参照 v49 的量法（agent_traces 50,000 行 0.084 → 0.189 ms/行）：
    // messages 的写入频率远低于 agent_traces（每条消息一次 vs 每步编排一次），代价可忽略。
    version: 83,
    name: 'messages_conv_created_index',
    up: `
      CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at);
    `
  },
  {
    // v84: kb_chunks 的两张 FTS5 同步触发器改按 rowid 精确命中（PERF-05）。
    //
    // 现状：v18/v79 的 DELETE 触发器按 `chunk_id = old.id` 删，而 chunk_id 在 FTS5 表里是
    // UNINDEXED 列（:427/:1507），条件无法走索引 —— 每删一行 chunk 就扫一遍整张 FTS 表，
    // 且 kb_chunks 挂了两张 FTS 表（trigram + unicode61），扫描量翻倍。实测 1 万 chunk
    // 删除耗时 82 秒；删除触发于重建索引 / 删文档 / 清库等常规操作。
    //
    // 改法：INSERT/UPDATE 显式绑定 rowid（`new.rowid`，触发器内引用 rowid 已在
    // better-sqlite3-multiple-ciphers 上实测可用），DELETE/UPDATE-删按 `rowid = old.rowid`
    // O(log n) 命中。存量 FTS 行的 rowid 是自动分配的、与源表无对应，所以必须整表重灌。
    // 触发器内引用 rowid 的前提（kb_chunks 主键是 id TEXT，无 INTEGER PRIMARY KEY 别名）
    // 与「按 rowid 删除」的语义都以真实库验证过；万一未来 SQLite 行为变化导致建触发器失败，
    // 迁移会在启动时显式报错而不是静默丢同步。
    version: 84,
    name: 'kb_chunks_fts_rowid_triggers',
    // U-12④：整表重灌改分块断点续跑（注释自证的 1 万 chunk 82s 双遍重灌，原来是一个事务）。
    chunked: true,
    up: (db, ctx) => {
      // 旧触发器先拆（幂等）：重灌期间绝不能让 rowid 语义的触发器插进来
      db.exec(`
        DROP TRIGGER IF EXISTS kb_chunks_ai;
        DROP TRIGGER IF EXISTS kb_chunks_ad;
        DROP TRIGGER IF EXISTS kb_chunks_au;
        DROP TRIGGER IF EXISTS kb_chunks_short_ai;
        DROP TRIGGER IF EXISTS kb_chunks_short_ad;
        DROP TRIGGER IF EXISTS kb_chunks_short_au;
      `)

      // 存量 FTS 行的 rowid 与源表无对应，整表重灌（trigram 原文；unicode61 走 cjk_spaced 展开），
      // 显式绑定源 rowid。从头开始（断点为 0）先清两表；续跑绝不 reset（会抹掉已完成批次）。
      const finish = (): void => {
        db.exec(`
          CREATE TRIGGER kb_chunks_ai AFTER INSERT ON kb_chunks BEGIN
          INSERT INTO kb_chunks_fts(rowid, content, doc_id, kb_id, chunk_id)
            VALUES (new.rowid, new.content, new.doc_id, new.kb_id, new.id);
        END;
        CREATE TRIGGER kb_chunks_ad AFTER DELETE ON kb_chunks BEGIN
          DELETE FROM kb_chunks_fts WHERE rowid = old.rowid;
        END;
        CREATE TRIGGER kb_chunks_au AFTER UPDATE OF content ON kb_chunks BEGIN
          DELETE FROM kb_chunks_fts WHERE rowid = old.rowid;
          INSERT INTO kb_chunks_fts(rowid, content, doc_id, kb_id, chunk_id)
            VALUES (new.rowid, new.content, new.doc_id, new.kb_id, new.id);
        END;

        CREATE TRIGGER kb_chunks_short_ai AFTER INSERT ON kb_chunks BEGIN
          INSERT INTO kb_chunks_fts_short(rowid, content, doc_id, kb_id, chunk_id)
            VALUES (new.rowid, cjk_spaced(new.content), new.doc_id, new.kb_id, new.id);
        END;
        CREATE TRIGGER kb_chunks_short_ad AFTER DELETE ON kb_chunks BEGIN
          DELETE FROM kb_chunks_fts_short WHERE rowid = old.rowid;
        END;
        CREATE TRIGGER kb_chunks_short_au AFTER UPDATE OF content ON kb_chunks BEGIN
          DELETE FROM kb_chunks_fts_short WHERE rowid = old.rowid;
          INSERT INTO kb_chunks_fts_short(rowid, content, doc_id, kb_id, chunk_id)
            VALUES (new.rowid, cjk_spaced(new.content), new.doc_id, new.kb_id, new.id);
        END;
      `)
        markMigrationApplied(db, 84, 'kb_chunks_fts_rowid_triggers')
      }
      const opts: FtsBackfillOpts = {
        version: 84,
        label: 'kb_chunks_fts rowid 重灌',
        bindSourceRowid: true,
        targets: [
          {
            table: 'kb_chunks_fts',
            insertSql:
              'INSERT INTO kb_chunks_fts(rowid, content, doc_id, kb_id, chunk_id) VALUES (?, ?, ?, ?, ?)',
            transform: 'raw'
          },
          {
            table: 'kb_chunks_fts_short',
            insertSql:
              'INSERT INTO kb_chunks_fts_short(rowid, content, doc_id, kb_id, chunk_id) VALUES (?, ?, ?, ?, ?)',
            transform: 'cjk_spaced'
          }
        ],
        reset: () => {
          db.exec('DELETE FROM kb_chunks_fts')
          db.exec('DELETE FROM kb_chunks_fts_short')
        }
      }
      if (ctx?.backfillWithProgress) return ctx.backfillWithProgress(opts).then(finish)
      backfillKbChunksFts(db, opts)
      finish()
      return
    }
  },
  {
    version: 85,
    name: 'kb_docs_source_index',
    // PERF-07：消息附件清理按 source=msg_<id> 精确匹配，此前全表扫 kb_documents。
    up: `
      CREATE INDEX IF NOT EXISTS idx_kb_docs_source ON kb_documents(source);
    `
  },
  {
    // v86: MCP 工具定义指纹（U-02 / rug pull 防护）。
    //
    // 为什么必须落库：tools/list 只存在于运行时内存，重启后“上次授权过的工具长什么样”无从对账。
    // 这张表把每个工具的稳定哈希存下来，下一次握手直接和库里比对；描述/参数 schema/注解任一变化都算变更。
    // `hasBaseline` 用单独一张一行表记“这个 server 已经建立过基线”，避免零工具 server 在后续新增工具时漏报。
    version: 86,
    name: 'mcp_tool_definitions',
    up: `
      CREATE TABLE IF NOT EXISTS mcp_tool_definitions (
        server_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        definition_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, tool_name),
        FOREIGN KEY (server_id) REFERENCES mcp_servers(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS mcp_tool_definition_baselines (
        server_id TEXT PRIMARY KEY,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (server_id) REFERENCES mcp_servers(id) ON DELETE CASCADE
      );
    `
  },
  {
    // v87: MCP 调用记录补 trace_id（U-08 第一步）。
    //
    // 同一次 Agent run 的多次工具调用共用同一个 requestId（run 异步上下文自动携带，
    // 见 agent/run-context.ts）；把"这个 server 昨晚被调了什么"升级成"这次 run 里
    // 按什么顺序调了什么"。面板试运行与 v86 及之前的历史行为 NULL（如实显示，不编造）。
    // ALTER TABLE 加可空列是加法迁移，旧行不动。
    version: 87,
    name: 'mcp_call_log_trace_id',
    up: `
      ALTER TABLE mcp_call_log ADD COLUMN trace_id TEXT;
    `
  },
  {
    // v88: MCP 调用记录补 protocol_version（U-08 第二步）。
    // 记录这次调用所属连接协商出的协议版本；与 trace_id 同属可空加法迁移，旧行不动。
    version: 88,
    name: 'mcp_call_log_protocol_version',
    up: `
      ALTER TABLE mcp_call_log ADD COLUMN protocol_version TEXT;
    `
  },
  {
    // v89: MCP Server 文件/网络策略（U-01 批次 4 第一步）。
    //
    // 每 server 独立声明允许目录 / 允许域名 / 出网档位，默认空 + deny（默认拒绝）。
    // OS 级强制（Windows 沙箱适配器）尚未落地：这三列当前只做保存、启动确认展示与启动审计，
    // UI 明确写「已保存但尚未由操作系统强制」，不宣称已隔离。默认值不改变任何现有行为。
    version: 89,
    name: 'mcp_server_policy',
    up: `
      ALTER TABLE mcp_servers ADD COLUMN allowed_dirs TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE mcp_servers ADD COLUMN allowed_hosts TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE mcp_servers ADD COLUMN network_mode TEXT NOT NULL DEFAULT 'deny';
    `
  },
  {
    // v90: 助手级 per-run 工具授权三态（U-04④）。
    //
    // NULL = 跟随全局开关 `agent.perRunToolGrant`（缺省，旧行全部 NULL ⇒ 行为不变）；
    // 1 = 本助手显式允许；0 = 本助手显式禁用（即使全局开着）。全局开关是总闸，
    // 这里只做助手侧收窄——「只收窄不放大」与工具授权/注解同一口径。
    version: 90,
    name: 'assistant_per_run_tool_grant',
    up: `
      ALTER TABLE assistants ADD COLUMN per_run_tool_grant INTEGER;
    `
  },
  {
    // v91: MCP Server 解释器引用方式（便携 MCP 第一期）。
    //
    // 'portable' = 绑定便携运行时逻辑身份（RUNTIME_DIR/python-{platform}-{arch}，随盘走，
    // 启动/安装时按当前平台解析）；'custom' = 旧语义，command 存绝对路径。
    // 默认 'custom' 不改变任何现有行为。回填尽力而为：存量 stdio+python 记录的 command
    // 若指向便携运行时目录特征（…/runtime/python-{platform}-{arch}/python/…，兼容两种分隔符），
    // 改写为 portable——这些记录在换盘符/换机场景下本就必 stale，改绑逻辑身份只赚不赔；
    // 判不准的一律保持 custom，绝不猜。
    version: 91,
    name: 'mcp_server_interpreter_ref',
    up: `
      ALTER TABLE mcp_servers ADD COLUMN interpreter_ref TEXT NOT NULL DEFAULT 'custom';
      UPDATE mcp_servers SET interpreter_ref='portable'
        WHERE transport='stdio' AND runtime='python' AND command IS NOT NULL
          AND (
            command LIKE '%/runtime/python-%-%/python/%'
            OR command LIKE '%\\runtime\\python-%-%\\python\\%'
            OR command LIKE '%\\runtime/python-%-%\\python/%'
            OR command LIKE '%/runtime\\python-%-%/python\\%'
          );
    `
  },
  {
    // v92: 工具目录模式词表闭环统计（U-07 后续，2026-12-03）。
    //
    // 目录模式的漏判信号：模型自取（tools_load）了某组、而该 run 的关键词命中集没带上它——
    // 说明触发词表对这类说法有盲区。按组原子自增落库（并发 run 各自 handleToolsLoad，
    // 单条 upsert 免去读改写竞态），供数据健康面板看漏判率、后续按高频漏判补词表。
    // 纯观测表：无外键、无清理需求（行数 ≤ 组数），统计缺失不影响任何行为。
    version: 92,
    name: 'agent_group_load_stats',
    up: `
      CREATE TABLE IF NOT EXISTS agent_group_load_stats (
        group_id TEXT PRIMARY KEY,
        self_loads INTEGER NOT NULL DEFAULT 0,
        self_misses INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `
  },
  {
    // v93：会话记住「用户手选的目标」，与 modelLabel（本轮实际使用的模型）分家。
    //
    // 模型策略会在 Agent 模式改写 target：modelLabel 写路由后的实际模型，供导出/续跑用；
    // 顶部下拉却应恢复用户手选的那一个。新列只存手选值，不参与任何路由/能力判定。
    // 老会话没有这一列 ⇒ 读成 null，自动回退到旧的 modelLabel 恢复逻辑。
    // 幂等：先查 PRAGMA，列已在就跳过（SQLite 的 ADD COLUMN 没有 IF NOT EXISTS）。
    version: 93,
    name: 'conversation_selected_model_label',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>
      if (cols.some((c) => c.name === 'selected_model_label')) return
      db.exec('ALTER TABLE conversations ADD COLUMN selected_model_label TEXT;')
    }
  },
  {
    // v94：artifacts.kind 的 CHECK 扩到 pdf（SQLite 不能改 CHECK，只能重建表）。
    // 修复工具层已支持 pdf、但 DB 约束仍停在 v69 四选一，导致 PDF 先落盘后入库失败被回滚删除。
    // 口径与 v67/v68/v69 一致：先删索引、改表名、建新表、迁行、drop 旧表、重建索引，可重复执行。
    version: 94,
    name: 'artifacts-pdf-kind',
    up: `
      DROP INDEX IF EXISTS idx_artifacts_created;
      DROP INDEX IF EXISTS idx_artifacts_conversation;
      DROP INDEX IF EXISTS idx_artifacts_run_step;
      DROP TABLE IF EXISTS artifacts_v93;
      ALTER TABLE artifacts RENAME TO artifacts_v93;
      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('pptx','docx','xlsx','pdf','md')),
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        size INTEGER NOT NULL,
        conversation_id TEXT,
        request_id TEXT,
        step_index INTEGER,
        created_at INTEGER NOT NULL
      );
      INSERT INTO artifacts (id, kind, title, file_name, size, conversation_id, request_id, step_index, created_at)
        SELECT id, kind, title, file_name, size, conversation_id, request_id, step_index, created_at
        FROM artifacts_v93;
      DROP TABLE artifacts_v93;
      CREATE INDEX IF NOT EXISTS idx_artifacts_created ON artifacts(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_artifacts_conversation ON artifacts(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_artifacts_run_step ON artifacts(request_id, step_index);
    `
  },
  {
    // v95：OAuth 记住受保护资源标识（RFC 8707 resource / RFC 9728 metadata.resource）。
    // 授权请求与 token/refresh 请求都带同一个 resource，token 的 audience 才会锁到本 server；
    // 换授权服务器时该行整体清空，不会把旧 AS 的 token 沿用过来。
    // 老行没有这一列 ⇒ 读成 null，刷新时不带 resource（与升级前行为一致）。
    // 幂等：先查 PRAGMA，列已在就跳过（SQLite 的 ADD COLUMN 没有 IF NOT EXISTS）。
    version: 95,
    name: 'mcp_oauth_resource',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(mcp_oauth_credentials)').all() as Array<{
        name: string
      }>
      if (cols.some((c) => c.name === 'resource')) return
      db.exec('ALTER TABLE mcp_oauth_credentials ADD COLUMN resource TEXT;')
    }
  },
  {
    // v96：kb_documents 加 (kb_id, source) 唯一索引，堵住「两个窗口同时导入同一个文件 ⇒ 两份文档、
    // 两遍解析与 embedding」。
    // - 迁移前先去重存量：同库同来源只留最早插入的一篇，其余连同分块与向量索引一并删掉；
    // - msg_<messageId> 是「一条消息的附件」的共用来源标记（同一条消息的多个附件各占一行），
    //   所以索引写成**部分索引**把该前缀排除在外，附件入库的既有形状不变；
    // - 因为是部分索引，kb-doc.repo 的 UPSERT 冲突目标也带同一个 WHERE。
    version: 96,
    name: 'kb_docs_unique_source',
    up: (db) => {
      const notMsg = `substr(source,1,4) <> 'msg_'`
      const dupDocIds = (
        db
          .prepare(
            `SELECT id FROM kb_documents
             WHERE source IS NOT NULL AND ${notMsg}
               AND rowid NOT IN (
                 SELECT MIN(rowid) FROM kb_documents
                 WHERE source IS NOT NULL AND ${notMsg}
                 GROUP BY kb_id, source
               )`
          )
          .all() as Array<{ id: string }>
      ).map((r) => r.id)

      const hasVecMap = !!db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kb_vec_map'")
        .get()

      // 分批处理：doc id 要拼进 IN (...)，别撞 SQLite 的绑定参数上限
      for (let i = 0; i < dupDocIds.length; i += 400) {
        const batch = dupDocIds.slice(i, i + 400)
        const ph = batch.map(() => '?').join(',')
        if (hasVecMap) {
          const rows = db
            .prepare(
              `SELECT m.chunk_id, m.vec_rowid, m.dim FROM kb_vec_map m
               JOIN kb_chunks c ON c.id = m.chunk_id
               WHERE c.doc_id IN (${ph})`
            )
            .all(...batch) as Array<{ chunk_id: string; vec_rowid: number; dim: number }>
          const byDim = new Map<number, Array<{ chunkId: string; rowid: number }>>()
          for (const r of rows) {
            if (!Number.isInteger(r.dim) || r.dim <= 0) continue
            const list = byDim.get(r.dim) ?? []
            list.push({ chunkId: r.chunk_id, rowid: r.vec_rowid })
            byDim.set(r.dim, list)
          }
          for (const [dim, list] of byDim) {
            // vec0 虚表按维度分表，只能逐行删；先删向量行再删映射
            const delVec = db.prepare(`DELETE FROM kb_vec_${dim} WHERE rowid=?`)
            const delMap = db.prepare('DELETE FROM kb_vec_map WHERE chunk_id=?')
            for (const item of list) {
              delVec.run(item.rowid)
              delMap.run(item.chunkId)
            }
          }
        }
        db.prepare(`DELETE FROM kb_chunks WHERE doc_id IN (${ph})`).run(...batch)
        db.prepare(`DELETE FROM kb_documents WHERE id IN (${ph})`).run(...batch)
      }

      db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_kb_docs_kb_source
           ON kb_documents(kb_id, source) WHERE ${notMsg}`
      )
    }
  },
  {
    // v97：文件夹来源实体 + URL 条件抓取元数据。
    // - kb_sources：记录「这个库导入过哪个文件夹、上次扫描到什么时候」，增量刷新只处理
    //   mtime 晚于 last_scanned_at 的文件；老库没有这张表 ⇒ 迁移后为空，既有导入行为不变
    //   （下次导入同一文件夹才会补上来源行）。
    // - kb_documents.source_etag / source_last_modified / fetched_at：URL 文档按
    //   If-None-Match / If-Modified-Since 条件抓取，304 时只更新抓取时间不重建索引。
    //   老行三列为 NULL ⇒ 首次刷新走无条件请求，与升级前一致。
    // 幂等：表用 IF NOT EXISTS，列先查 PRAGMA（SQLite 的 ADD COLUMN 没有 IF NOT EXISTS）。
    version: 97,
    name: 'kb_sources_and_fetch_meta',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS kb_sources (
          id TEXT PRIMARY KEY,
          kb_id TEXT NOT NULL,
          path TEXT,
          kind TEXT NOT NULL DEFAULT 'folder',
          last_scanned_at INTEGER,
          created_at INTEGER NOT NULL,
          UNIQUE (kb_id, path),
          FOREIGN KEY (kb_id) REFERENCES knowledge_bases(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_kb_sources_kb ON kb_sources(kb_id);
      `)
      const cols = db.prepare('PRAGMA table_info(kb_documents)').all() as Array<{ name: string }>
      const has = (name: string): boolean => cols.some((c) => c.name === name)
      if (!has('source_etag')) db.exec('ALTER TABLE kb_documents ADD COLUMN source_etag TEXT;')
      if (!has('source_last_modified')) {
        db.exec('ALTER TABLE kb_documents ADD COLUMN source_last_modified TEXT;')
      }
      if (!has('fetched_at')) db.exec('ALTER TABLE kb_documents ADD COLUMN fetched_at INTEGER;')
    }
  },
  {
    version: 98,
    name: 'add_reminder_history_ttl',
    up: (db) => {
      // 终态提醒 30 天 TTL：列 + 索引 + 老行回填，TTL 真正执行在 scheduler.tick / 历史查询前
      const cols = db.prepare('PRAGMA table_info(reminders)').all() as Array<{ name: string }>
      if (!cols.some((c) => c.name === 'history_expires_at')) {
        db.exec('ALTER TABLE reminders ADD COLUMN history_expires_at INTEGER;')
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_reminders_history_ttl ON reminders(status, history_expires_at);')
      db.exec(
        `UPDATE reminders SET history_expires_at = fire_at + ${REMINDER_HISTORY_TTL_MS} ` +
          `WHERE status IN ('fired','missed','cancelled') AND history_expires_at IS NULL;`
      )
    }
  },
  {
    version: 99,
    name: 'add_message_pin_order',
    up: (db) => {
      // Iter-64 置顶增强：pin_order 决定顶部横幅里的展示/拖拽顺序；老置顶行默认 0 ⇒ 回退按 created_at 排
      const cols = db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
      if (!cols.some((c) => c.name === 'pin_order')) {
        db.exec('ALTER TABLE messages ADD COLUMN pin_order INTEGER NOT NULL DEFAULT 0;')
      }
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_messages_pinned_order ON messages(conversation_id, pinned, pin_order, created_at);'
      )
    }
  },
  {
    version: 100,
    name: 'add_kb_retrieval_log',
    up: (db) => {
      // 检索日志持久化（闭环 Iter-70 推迟项）：只存摘要/指纹，不存查询原文与分块正文
      db.exec(`
        CREATE TABLE IF NOT EXISTS kb_retrieval_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source TEXT NOT NULL DEFAULT 'other',
          kb_ids TEXT NOT NULL DEFAULT '[]',
          query_digest TEXT NOT NULL,
          query_chars INTEGER NOT NULL DEFAULT 0,
          ok INTEGER NOT NULL DEFAULT 1,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          chunk_count INTEGER NOT NULL DEFAULT 0,
          top_score REAL,
          degraded_count INTEGER NOT NULL DEFAULT 0,
          degradations TEXT NOT NULL DEFAULT '[]',
          error TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_kb_retrieval_log_created ON kb_retrieval_log(created_at DESC, id DESC);
      `)
    }
  },
  {
    version: 101,
    name: 'add_conversation_context_summary',
    up: (db) => {
      // 手动压缩上下文（上下文管理 P2）：把早期对话合并成摘要存在会话行上。
      // covered_ids 是 JSON 数组（被摘要覆盖的消息 id）；老行三列为 NULL ⇒ 未压缩，行为不变。
      // 幂等：先查 PRAGMA，列已在就跳过（SQLite 的 ADD COLUMN 没有 IF NOT EXISTS）。
      const cols = db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>
      const has = (name: string): boolean => cols.some((c) => c.name === name)
      if (!has('context_summary')) db.exec('ALTER TABLE conversations ADD COLUMN context_summary TEXT;')
      if (!has('context_summary_covered_ids')) {
        db.exec('ALTER TABLE conversations ADD COLUMN context_summary_covered_ids TEXT;')
      }
      if (!has('context_summary_updated_at')) {
        db.exec('ALTER TABLE conversations ADD COLUMN context_summary_updated_at INTEGER;')
      }
    }
  },
  {
    // v102：窗口摘要持久化（P0-3）。以前摘要缓存只在内存 LRU 里，重启即失、多进程/多目标各算各的；
    // 落到表里后重启仍能命中，增量摘要也有稳定基线。covered_keys 是「消息 id:长度:状态」序列的 JSON，
    // 与 summary-cache 同口径；键变了（消息被编辑/删除）自然 miss，不需要额外失效逻辑。
    version: 102,
    name: 'add_history_summaries',
    up: `
      CREATE TABLE IF NOT EXISTS history_summaries (
        conversation_id TEXT PRIMARY KEY,
        covered_keys TEXT NOT NULL,
        summary TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `
  },
  {
    // v103：术语表按语向生效。旧行保持 auto/'' 的全局通配语义，新条目必须写明确的源/目标语言。
    version: 103,
    name: 'glossary_language_pair',
    up: `
      ALTER TABLE translation_glossary ADD COLUMN source_lang TEXT NOT NULL DEFAULT 'auto';
      ALTER TABLE translation_glossary ADD COLUMN target_lang TEXT NOT NULL DEFAULT '';
    `
  },
  {
    version: 104,
    name: 'agent_traces_cold_ref_partial_index',
    // 冷 blob 活引用查询（listLiveColdRefs）原先全表扫 agent_traces；
    // 部分索引只覆盖有 cold_ref 的行，并带 message_id 形成覆盖索引
    up: `
      CREATE INDEX IF NOT EXISTS idx_agent_traces_cold_ref
        ON agent_traces(cold_ref, message_id)
        WHERE cold_ref IS NOT NULL;
    `
  },
  {
    version: 105,
    name: 'messages_fts_status_rollback',
    // 旧 messages_au 只在 new.status='done' 时同步 FTS：已入库的 done 消息若被改回
    // error/stopped，FTS 行会残留（搜索命中幽灵消息）。补「离开 done」清理触发器并清历史残留。
    up: `
      DROP TRIGGER IF EXISTS messages_au;
      CREATE TRIGGER messages_au AFTER UPDATE OF content, status ON messages
        WHEN new.status = 'done' BEGIN
        DELETE FROM messages_fts WHERE message_id = new.id;
        INSERT INTO messages_fts(content, conversation_id, message_id)
          VALUES (new.content, new.conversation_id, new.id);
      END;

      DROP TRIGGER IF EXISTS messages_au_leave_done;
      CREATE TRIGGER messages_au_leave_done AFTER UPDATE OF status ON messages
        WHEN old.status = 'done' AND new.status IS NOT 'done' BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
      END;

      DELETE FROM messages_fts
        WHERE message_id IN (SELECT id FROM messages WHERE status IS NULL OR status <> 'done');
    `
  },
  {
    version: 106,
    name: 'notes_fts_search',
    // 笔记搜索 FTS5 预筛表：存 title/content/tags 的 cjk_spaced 展开文本，
    // 与转义 LIKE 复核配合加速纯中文子串搜索；触发器随 notes 增删改同步。
    up: `
      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        body,
        tokenize='unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS notes_fts_ai AFTER INSERT ON notes BEGIN
        INSERT INTO notes_fts(rowid, body)
          VALUES (new.rowid, cjk_spaced(new.title || ' ' || new.content || ' ' || new.tags));
      END;

      CREATE TRIGGER IF NOT EXISTS notes_fts_ad AFTER DELETE ON notes BEGIN
        DELETE FROM notes_fts WHERE rowid = old.rowid;
      END;

      CREATE TRIGGER IF NOT EXISTS notes_fts_au AFTER UPDATE OF title, content, tags ON notes BEGIN
        DELETE FROM notes_fts WHERE rowid = old.rowid;
        INSERT INTO notes_fts(rowid, body)
          VALUES (new.rowid, cjk_spaced(new.title || ' ' || new.content || ' ' || new.tags));
      END;

      INSERT INTO notes_fts(rowid, body)
        SELECT rowid, cjk_spaced(title || ' ' || content || ' ' || tags) FROM notes;
    `
  }
]

/** 代码内最新迁移版本（诊断模块用来判断库结构是否落后） */
export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version

export type EncryptionMode = 'none' | 'db'

/** schema_migrations 表就位 + 已应用版本集合（runMigrations 与 boot 进度路径共用） */
function appliedMigrationVersions(db: Database.Database): Set<number> {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `)
  return new Set(
    (db
      .prepare('SELECT version FROM schema_migrations')
      .all() as Array<{ version: number }>)
      .map((r) => r.version)
  )
}

export class DatabaseService {
  private db: Database.Database | null = null
  private encryptionMode: EncryptionMode = 'none'
  /** sqlite-vec 向量扩展是否加载成功 */
  private vecEnabled = false

  /**
   * 打开数据库。
   * - masterKey 为空 / 未提供：无密码模式（不启用加密，兼容现有明文库）
   * - masterKey 提供：库级加密模式（SQLite3MultipleCiphers AES-256-GCM）
   */
  open(masterKey?: Buffer): void {
    if (this.db) return

    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true })
    }

    const encrypted = Boolean(masterKey)
    this.encryptionMode = encrypted ? 'db' : 'none'

    this.db = new Database(DB_PATH)
    this.db.pragma('cipher = sqlcipher')
    this.db.pragma('legacy = 0')

    if (encrypted && masterKey) {
      const hex = masterKey.toString('hex')
      // L2：SQLCipher PRAGMA key 不进入 SQLite 查询日志；启动时绝不把 hex 密钥写日志，
      // 仅输出「加密模式已启用」这类无密钥信息。
      this.db.pragma(`key = "x'${hex}'"`)
    }

    // WAL 在加密/无加密模式下都可用
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('wal_autocheckpoint = 1000')
    // 显式声明同步级别：WAL + NORMAL 不损坏库（一致性由 WAL 保证），仅在系统断电/崩溃时可能
    // 丢失最近若干已提交事务；换来每次提交免 fsync，聊天气泡落库、翻译批量写入等高频小事务明显更快。
    this.db.pragma('synchronous = NORMAL')
    this.db.pragma('foreign_keys = ON')

    // v79 短中文辅助 FTS 表的触发器/回填要用 cjk_spaced；必须早于 runMigrations 注册。
    // deterministic 允许 SQLite 在索引构建时安全缓存结果。
    this.db.function('cjk_spaced', { deterministic: true }, (text: string) => cjkSpacedText(text))

    // 尝试加载 sqlite-vec 向量扩展（失败不阻断，降级为纯 JS KNN）
    try {
      // 兼容打包后 asar.unpacked 路径：require.resolve 返回 app.asar/...，需替换为 app.asar.unpacked/...
      const vec = require('sqlite-vec') as { getLoadablePath: () => string; load: (db: unknown, path: string) => void }
      let extPath = vec.getLoadablePath()
      extPath = extPath.replace('app.asar', 'app.asar.unpacked')
      // L4：只加载 sqlite-vec 自带的原生扩展文件，路径被篡改时拒绝 loadExtension
      const resolvedExt = path.resolve(extPath)
      if (
        !/sqlite-vec/i.test(resolvedExt) ||
        !/\.(node|dll|so|dylib)$/i.test(resolvedExt) ||
        (fs.existsSync(resolvedExt) && fs.lstatSync(resolvedExt).isSymbolicLink())
      ) {
        throw new Error(`sqlite-vec 扩展路径不在允许范围: ${resolvedExt}`)
      }
      this.db.loadExtension(extPath)
      this.vecEnabled = true
      logger.info('sqlite-vec 向量扩展已加载')
    } catch (e) {
      this.vecEnabled = false
      logger.warn(`sqlite-vec 加载失败，向量检索降级为纯 JS KNN：${errMsg(e)}`)
    }
  }

  /** sqlite-vec 向量扩展是否可用 */
  isVecEnabled(): boolean {
    return this.vecEnabled
  }

  /** 对现有明文数据库启用加密（迁移流程） */
  enableEncryption(masterKey: Buffer): void {
    if (!this.db) throw new Error('Database not opened')
    if (this.encryptionMode === 'db') throw new Error('Database already encrypted')

    // rekey 必须在 DELETE journal_mode 下
    this.db.pragma('journal_mode = DELETE')
    const hex = masterKey.toString('hex')
    this.db.pragma(`rekey = "x'${hex}'"`)
    this.encryptionMode = 'db'

    // 重新打开以确保加密生效
    this.db.close()
    this.db = null
    this.open(masterKey)
  }

  /** 从加密库移除加密（迁移流程） */
  disableEncryption(masterKey: Buffer): void {
    if (!this.db) throw new Error('Database not opened')
    if (this.encryptionMode !== 'db') throw new Error('Database is not encrypted')

    // 先验证密码
    this.db.pragma('journal_mode = DELETE')
    const hex = masterKey.toString('hex')
    this.db.pragma(`key = "x'${hex}'"`)
    // 用空密码 rekey = 去掉加密（SQLite3MultipleCiphers 特有）
    this.db.pragma("rekey = ''")
    this.encryptionMode = 'none'

    this.db.close()
    this.db = null
    this.open()
  }

  /** 获取当前加密模式 */
  getEncryptionMode(): EncryptionMode {
    return this.encryptionMode
  }

  /** DB 当前是否持有打开句柄（解锁 handler 预验证前判断，避免 open() 幂等跳过密码校验） */
  isOpen(): boolean {
    return this.db !== null
  }

  /** U-12④：本轮是否还有未应用的分块迁移（boot 用它决定是否开进度窗） */
  hasPendingChunkedMigrations(): boolean {
    if (!this.db) throw new Error('Database not opened')
    // 分块迁移（v18/v79/v84）全部以 kb_chunks 为前提：回填从它读行，触发器建在它上面。
    // 全新空库此时连 v3 都没应用——预跑会跳过 v3 直接建 `CREATE TRIGGER ... ON kb_chunks`，
    // SQLite 报 "no such table: main.kb_chunks"，首装首启当场弹「数据库损坏」退出
    // （真机探针 2026-12-03，f0251fc 引入）。返回 false 让 runMigrations 从 v1 顺序应用；
    // 分块迁移在其内部到点照跑（0 行回填，瞬时），老库不受影响（kb_chunks 必已存在）。
    const hasPrereq = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kb_chunks'")
      .get()
    if (!hasPrereq) return false
    const applied = appliedMigrationVersions(this.db)
    return MIGRATIONS.some((m) => m.chunked && !applied.has(m.version))
  }

  /**
   * U-12④ boot 进度窗专用：只跑未应用的**分块**迁移，逐批上报进度并在批间让出事件循环。
   * 非分块迁移仍由紧随其后的 runMigrations() 同步处理（已应用的分块版本会被它跳过）。
   * 兼容语义：断点、批事务、版本行写入与同步路径完全相同（共用 backfill 生成器 + up 函数）。
   */
  async runChunkedMigrationsWithProgress(onProgress: (p: DbMigrationProgress) => void): Promise<void> {
    if (!this.db) throw new Error('Database not opened')
    const db = this.db
    const applied = appliedMigrationVersions(db)
    const ctx: MigrationContext = {
      backfillWithProgress: (opts) => backfillKbChunksFtsWithProgress(db, opts, onProgress)
    }
    for (const m of MIGRATIONS) {
      if (!m.chunked || applied.has(m.version) || typeof m.up !== 'function') continue
      await m.up(db, ctx)
    }
  }

  runMigrations(): void {
    if (!this.db) throw new Error('Database not opened')
    // 局部变量 db 收窄后闭包内能保持类型，避免 this.db! 非空断言（this 类成员在闭包内会丢失收窄）
    const db = this.db

    const applied = appliedMigrationVersions(db)

    const now = Date.now()
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue
      if (m.chunked && typeof m.up === 'function') {
        // U-12④：分块迁移不走整段事务——大表回填每批独立提交（批+断点原子），
        // up 自己在完成时写版本行；中途失败不回滚已完成批次，下次启动从断点续跑。
        m.up(db)
        continue
      }
      const tx = db.transaction(() => {
        if (typeof m.up === 'function') m.up(db)
        else db.exec(m.up)
        db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(m.version, m.name, now)
      })
      tx()
    }
  }

  /**
   * 启动时一次性清扫：把上一次进程生命周期里没写完终态的 streaming 占位消息标记为 error。
   * 只允许在「进程刚独占数据、渲染层尚未开始任何流式生成」的启动路径调用
   * （boot 开库 / 解锁后开库）；绝不能挂进 runMigrations 或会话加载路径——
   * 那两处运行期可被触发，会把正在流式输出的活消息误杀成 error。
   */
  sweepStaleStreamingMessages(): void {
    if (!this.db) throw new Error('Database not opened')
    const r = this.db
      .prepare("UPDATE messages SET status='error' WHERE status='streaming'")
      .run()
    if (r.changes > 0) logger.info(`清扫中断的流式占位消息 ${r.changes} 条`)
  }

  /**
   * v59 的幂等修复（v2 方案 §4.4）：旧版本在降级期间又会把 `agent:` 前缀写回会话行，
   * 回到新版本时用同一条 UPDATE 再剥一次，不依赖第二次迁移。
   *
   * 只允许在「进程刚独占数据」的启动路径调用（boot 开库 / 解锁后开库）；不挂进会话加载路径。
   * 对已修复行是空操作（命中 0 行），可反复调用不抛。
   * @returns 本次真正修复的行数
   */
  repairLegacyAgentLabels(): number {
    if (!this.db) throw new Error('Database not opened')
    const r = this.db
      .prepare(
        `UPDATE conversations
         SET model = substr(model, 7),
             agent_mode = 1
         WHERE model LIKE 'agent:%'
           AND length(model) > 6`
      )
      .run()
    if (r.changes > 0) logger.info(`修复降级期残留的 agent: 前缀会话 ${r.changes} 条`)
    return r.changes
  }

  integrityCheck(): { ok: boolean; details: string } {
    if (!this.db) return { ok: false, details: 'Database not opened' }
    try {
      // simple 模式：正常返回 'ok' 字符串；异常时驱动可能返回结果行数组
      const row = this.db.pragma('integrity_check', { simple: true }) as
        | string
        | Array<{ integrity_check: string }>
      const result = Array.isArray(row) ? row[0]?.integrity_check : row
      return { ok: result === 'ok', details: String(result) }
    } catch (e) {
      return { ok: false, details: errMsg(e) }
    }
  }

  getHandle(): Database.Database {
    if (!this.db) throw new Error('Database not opened')
    return this.db
  }

  close(): void {
    if (this.db) {
      checkpointWal(this.db)
      this.db.close()
      this.db = null
    }
  }
}

export const dbService = new DatabaseService()
