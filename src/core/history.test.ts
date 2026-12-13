import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  HISTORY_DB_FILE,
  LEGACY_HISTORY_FILE,
  OLD_HISTORY_FILE,
  createHistoryStore,
  resultItemsOf,
  type HistoryFiles,
  type SqlExecutor,
} from "./history";
import { createPathTools } from "./paths";
import { formatLocalTime } from "./py";
import { nodeSqliteExecutor } from "../testing/nodeSqlite";
import { createMemoryDatabase } from "../platform/memoryDb";

/** 源项目最早那版表还没有的列。 */
const ADDED_LATER = new Set([
  "duration",
  "seed",
  "ref_audios",
  "first_frame",
  "last_frame",
  "ref_videos",
  "ref_video_options",
  "result_filename",
  "thumbnail",
  "result_sha256",
  "result_items",
]);
const ALL_COLUMNS = [
  "id", "prompt", "model", "aspect_ratio", "image_size", "ref_images", "duration", "seed", "ref_audios",
  "first_frame", "last_frame", "ref_videos", "ref_video_options", "status", "created_at", "result_path",
  "result_filename", "preview_url", "thumbnail", "result_sha256", "result_items", "failure_reason", "error_message", "updated_at",
];

const realFiles: HistoryFiles = {
  async exists(path) {
    return readFile(path).then(
      () => true,
      () => false,
    );
  },
  readText: (path) => readFile(path, "utf8"),
  async replaceWithBackup(target, backup) {
    await rm(backup, { force: true });
    await rename(target, backup);
  },
};

/**
 * 一套能跑 history.ts 那套 SQL 的执行器，外加用例里直接问库的两件事。
 * 真 SQLite 是参照，内存库是浏览器 mock 用的那份。
 */
interface ExecutorKit {
  /** 同一个路径拿到的是同一个库，关掉再打开也还在，和真文件一样。 */
  open(file: string): SqlExecutor & { close(): void };
  /** 收尾：关掉打开过的连接。 */
  release(): void;
  /** 列出索引名的语句。内存库把 CREATE INDEX 当空操作，没有可查的地方，所以不给。 */
  indexNamesSql?: string;
  /** 库把整数报成的类型名：SQLite 按列的类型报 integer，内存库原样存着 JS 的 number。 */
  integerType: string;
  /** 直接问库：这一行的 duration、seed 存成了什么。 */
  readNumbers(
    executor: SqlExecutor,
    id: string,
  ): Promise<{ duration: unknown; seed: unknown; typeof: unknown }>;
}

function sqliteKit(): ExecutorKit {
  // 打开过的连接都记下来，收尾时统一关闭：Windows 上文件被占用时删不掉临时目录
  const opened: Array<{ close(): void }> = [];
  return {
    integerType: "integer",
    indexNamesSql: "SELECT name FROM sqlite_master WHERE type = 'index'",
    open(file) {
      const executor = nodeSqliteExecutor(file);
      opened.push(executor);
      return executor;
    },
    release() {
      for (const executor of opened) {
        try {
          executor.close();
        } catch {
          // 已经关过的连接再关一次会报错，不用管
        }
      }
    },
    async readNumbers(executor, id) {
      const rows = await executor.select<{ duration: unknown; seed: unknown; typeof: unknown }>(
        "SELECT duration, seed, typeof(duration) AS typeof FROM history_tasks WHERE id = ?",
        [id],
      );
      return rows[0];
    },
  };
}

function memoryKit(): ExecutorKit {
  const databases = new Map<string, SqlExecutor>();
  return {
    integerType: "number",
    open(file) {
      let database = databases.get(file);
      if (!database) {
        database = createMemoryDatabase();
        databases.set(file, database);
      }
      // 内存库没有连接可关；留一个空函数，两边的用例才写得一样
      return { ...database, close() {} };
    },
    release() {},
    async readNumbers(executor, id) {
      const rows = await executor.select<{ duration: unknown; seed: unknown }>(
        "SELECT * FROM history_tasks WHERE id = ?",
        [id],
      );
      return { duration: rows[0].duration, seed: rows[0].seed, typeof: typeof rows[0].duration };
    },
  };
}

/** 整套用例原样跑一遍；每个执行器有自己的临时目录、数据库和时钟，两边看到的输入完全相同。 */
function historySuite(kit: ExecutorKit) {
  const paths = createPathTools("\\");
  const clock = { now: new Date(2026, 10, 24, 23, 58, 9) };
  const tick = (seconds: number) => {
    clock.now = new Date(clock.now.getTime() + seconds * 1000);
  };
  const stamp = () => formatLocalTime(clock.now);

  let workDir = "";
  let dbPath = "";

  function open(file = dbPath) {
    const executor = kit.open(file);
    const store = createHistoryStore({
      db: executor,
      dataDir: workDir,
      join: paths.join,
      files: realFiles,
      now: () => clock.now,
    });
    return { store, executor };
  }

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), "grsai-history-test-"));
    dbPath = join(workDir, "grsai_test.db");
  });

  afterAll(async () => {
    kit.release();
    await rm(workDir, { recursive: true, force: true });
  });

  describe("history schema", () => {
    it(
      // 内存库不建索引，这一条在那里只管表
      kit.indexNamesSql
        ? "creates the table with all 24 columns and the index"
        : "creates the table with all 24 columns",
      async () => {
        const { store, executor } = open();
        await store.ensureSchema();
        const columns = await executor.select<{ name: string }>("PRAGMA table_info(history_tasks)");
        expect(columns.map((column) => column.name)).toEqual(ALL_COLUMNS);
        if (kit.indexNamesSql) {
          const indexes = await executor.select<{ name: string }>(kit.indexNamesSql);
          expect(indexes.map((index) => index.name)).toContain("idx_history_created_at");
        }
        // 重复执行不出错
        await store.ensureSchema();
        executor.close();
      },
    );

    it("adds the video columns to a database from an older version", async () => {
      const legacyPath = join(workDir, "grsai_old.db");
      const legacy = kit.open(legacyPath);
      // 建表和插行的写法两种执行器都认，所以两边共用同一份准备数据
      await legacy.execute(`CREATE TABLE IF NOT EXISTS history_tasks (
      id TEXT PRIMARY KEY, prompt TEXT NOT NULL, model TEXT NOT NULL, aspect_ratio TEXT NOT NULL,
      image_size TEXT NOT NULL, ref_images TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL,
      result_path TEXT, preview_url TEXT, failure_reason TEXT, error_message TEXT, updated_at TEXT NOT NULL)`);
      // 旧记录的 ref_images 可能是单个路径的 JSON 字符串
      await legacy.execute(
        "INSERT OR REPLACE INTO history_tasks (id, prompt, model, aspect_ratio, image_size, ref_images, status, created_at, result_path, preview_url, failure_reason, error_message, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ["old-1", "p", "nano-banana", "auto", "1K", JSON.stringify("C:\\pics\\a.png"), "succeeded", "2026-01-02 03:04:05", "C:\\out\\grsai_2026-01-02-03-04-05.png", null, null, null, "2026-01-02 03:04:05"],
      );
      await legacy.execute(
        "INSERT OR REPLACE INTO history_tasks (id, prompt, model, aspect_ratio, image_size, ref_images, status, created_at, result_path, preview_url, failure_reason, error_message, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ["old-2", "p2", "nano-banana", "auto", "1K", null, "failed", "2026-01-02 03:04:00", null, null, "Unknown", "err", "2026-01-02 03:04:00"],
      );
      legacy.close();

      const { store, executor } = open(legacyPath);
      await store.ensureSchema();
      const columns = await executor.select<{ name: string }>("PRAGMA table_info(history_tasks)");
      // 补的列接在旧表末尾，所以升级后的库和新库的列序不同（源项目也一样）；按列名访问不受影响
      expect(columns.slice(13).map((column) => column.name)).toEqual([...ADDED_LATER]);
      expect(new Set(columns.map((column) => column.name))).toEqual(new Set(ALL_COLUMNS));
      const tasks = await store.getAllTasks();
      expect(tasks).toHaveLength(2);
      expect(tasks[0]).toMatchObject({
        id: "old-1",
        ref_images: "C:\\pics\\a.png",
        result_path: "C:\\out\\grsai_2026-01-02-03-04-05.png",
        result_filename: "grsai_2026-01-02-03-04-05.png",
        duration: null,
        seed: null,
        ref_audios: null,
        first_frame: null,
        last_frame: null,
        ref_videos: null,
        ref_video_options: null,
      });
      expect(tasks[1]).toMatchObject({
        id: "old-2",
        status: "failed",
        result_path: null,
        result_filename: null,
      });
      // 确认升级时已真正写回数据库列（不仅在 JS 层兜底）
      const rawSucc = await executor.select<{ result_filename: string | null }>(
        "SELECT * FROM history_tasks WHERE id = ?",
        ["old-1"],
      );
      const rawFail = await executor.select<{ result_filename: string | null }>(
        "SELECT * FROM history_tasks WHERE id = ?",
        ["old-2"],
      );
      expect(rawSucc[0]?.result_filename).toBe("grsai_2026-01-02-03-04-05.png");
      expect(rawFail[0]?.result_filename).toBeNull();
      executor.close();
    });
  });

  describe("history records", () => {
    it("adds a running task and only overwrites fields that are given", async () => {
      const { store, executor } = open();
      await store.ensureSchema();
      tick(1);
      const created = stamp();
      const added = await store.addTask({
        id: "task-1",
        prompt: "a cat",
        model: "wan-3.0",
        aspectRatio: "16:9",
        imageSize: "720p",
        refImages: ["C:\\in\\a.png", "C:\\in\\b.png"],
        duration: 7,
        seed: 123,
        refAudios: ["C:\\in\\a.mp3"],
        firstFrame: "C:\\in\\first.png",
        refVideos: ["C:\\in\\clip.mp4"],
        refVideoOptions: [{ startSeconds: 2, requireAudio: true }],
      });
      expect(added).toMatchObject({
        status: "running",
        created_at: created,
        updated_at: created,
        result_path: null,
        result_filename: null,
        preview_url: null,
        last_frame: null,
        ref_videos: ["C:\\in\\clip.mp4"],
        ref_video_options: [{ startSeconds: 2, requireAudio: true }],
      });

      tick(2);
      const failedAt = stamp();
      const updated = await store.updateTask("task-1", "failed", {
        failureReason: "output_moderation",
        errorMessage: "nope",
      });
      expect(updated).toMatchObject({
        status: "failed",
        result_filename: null,
        failure_reason: "output_moderation",
        error_message: "nope",
        updated_at: failedAt,
        duration: 7,
        seed: 123,
        ref_images: ["C:\\in\\a.png", "C:\\in\\b.png"],
        ref_audios: ["C:\\in\\a.mp3"],
        first_frame: "C:\\in\\first.png",
      });

      tick(3);
      // 空值不覆盖已有内容，与源项目一致
      const again = await store.updateTask("task-1", "succeeded", {
        failureReason: "",
        errorMessage: null,
        resultPath: "C:\\out\\grsai_x.png",
        previewUrl: "https://cdn/x.png",
      });
      expect(again).toMatchObject({
        status: "succeeded",
        failure_reason: "output_moderation",
        error_message: "nope",
        result_path: "C:\\out\\grsai_x.png",
        result_filename: "grsai_x.png",
        preview_url: "https://cdn/x.png",
      });

      expect(await store.updateTask("missing", "failed")).toBeNull();

      // 两列整数在库里真的是整数
      expect(await kit.readNumbers(executor, "task-1")).toEqual({
        duration: 7,
        seed: 123,
        typeof: kit.integerType,
      });
      executor.close();
    });

    it("pages through the newest first, breaking ties by id", async () => {
      const { store, executor } = open();
      // task-1 建于 2026-11-24 23:59:14
      const createdAt = ["2026-11-20 10:00:00", "2026-11-24 09:00:00", "2026-11-24 09:00:00", "2026-11-22 09:00:00"];
      for (const [index, created] of createdAt.entries()) {
        await executor.execute(
          "INSERT OR REPLACE INTO history_tasks (id, prompt, model, aspect_ratio, image_size, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [`page-${index}`, "p", "m", "auto", "1K", "failed", created, created],
        );
      }
      expect(await store.getTaskCount()).toBe(5);
      const ids = async (page: number, size: number) => (await store.getTasksPage(page, size)).map((task) => task.id);
      expect(await ids(1, 2)).toEqual(["task-1", "page-2"]);
      expect(await ids(2, 2)).toEqual(["page-1", "page-3"]);
      expect(await ids(3, 2)).toEqual(["page-0"]);
      expect(await ids(4, 2)).toEqual([]);
      // 页码和每页数量至少是 1
      expect(await ids(0, 0)).toEqual(["task-1"]);
      expect((await store.getAllTasks()).map((task) => task.id)).toEqual(["task-1", "page-2", "page-1", "page-3", "page-0"]);
      executor.close();
    });

    it("clears by status and reports how many went away", async () => {
      const { store, executor } = open();
      expect(await store.clearRunningTasks()).toBe(0);
      expect(await store.clearViolationTasks()).toBe(0);
      expect(await store.clearFailedTasks()).toBe(4);
      expect(await store.getTaskCount()).toBe(1);
      expect(await store.clearAllTasks()).toBe(1);
      expect(await store.getTaskCount()).toBe(0);
      // 清理之后表还在，可以继续写
      await store.addTask({ id: "after-clear", prompt: "p", model: "m", aspectRatio: "auto", imageSize: "1K" });
      expect(await store.getTaskCount()).toBe(1);
      executor.close();
    });
    it("deletes specified task IDs while preserving the independent usage_events ledger", async () => {
      const { store, executor } = open();
      await store.ensureSchema();
      await store.addTask({ id: "del-1", prompt: "p1", model: "nano-banana-pro", aspectRatio: "1:1", imageSize: "1K" });
      await store.addTask({ id: "del-2", prompt: "p2", model: "wan-3.0", aspectRatio: "16:9", imageSize: "720p" });
      await store.addTask({ id: "keep-1", prompt: "p3", model: "gpt-image-2.6", aspectRatio: "1:1", imageSize: "1K" });

      await store.recordUsageEvent({
        taskId: "del-1",
        date: "2026-11-26",
        model: "nano-banana-pro",
        kind: "image",
        credits: 1800,
        status: "succeeded",
        createdAt: "2026-11-26 10:00:00",
        ignoreIfExists: true,
      });
      // ignoreIfExists: true 不会覆盖已锁定的单价快照
      await store.recordUsageEvent({
        taskId: "del-1",
        date: "2026-11-26",
        model: "nano-banana-pro",
        kind: "image",
        credits: 9999,
        status: "succeeded",
        createdAt: "2026-11-26 10:00:00",
        ignoreIfExists: true,
      });

      const deleted = await store.deleteTasks(["del-1", "del-2", "del-1", "nonexistent"]);
      expect(deleted).toBe(2);
      const remaining = (await store.getAllTasks()).map((t) => t.id);
      expect(remaining).toContain("keep-1");
      expect(remaining).not.toContain("del-1");
      expect(remaining).not.toContain("del-2");

      // 历史记录删了，但用量台账原封不动
      const ledger = await store.getUsageEvents();
      expect(ledger).toHaveLength(1);
      expect(ledger[0]).toMatchObject({
        task_id: "del-1",
        model: "nano-banana-pro",
        kind: "image",
        credits: 1800,
      });
      // 清理掉本用例留下的 keep-1，不影响后续测试
      await store.deleteTasks(["keep-1"]);
      executor.close();
    });

    it("persists multi-file result_items and falls back to scalar fields for single-file rows", async () => {
      const { store, executor } = open();
      await store.ensureSchema();
      await store.addTask({
        id: "multi-1",
        prompt: "split layers",
        model: "nano-banana-3",
        aspectRatio: "auto",
        imageSize: "2K",
      });
      const updated = await store.updateTask("multi-1", "succeeded", {
        resultPath: "C:\\out\\grsai_2026-12-13-21-00-00_00000001_0123456789abcdef.png",
        previewUrl: "https://cdn/layer1.png",
        thumbnail: "data:image/webp;base64,AAA",
        resultSha256: "a".repeat(64),
        resultItems: [
          {
            path: "C:\\out\\grsai_2026-12-13-21-00-00_00000001_0123456789abcdef.png",
            filename: "grsai_2026-12-13-21-00-00_00000001_0123456789abcdef.png",
            preview_url: "https://cdn/layer1.png",
            thumbnail: "data:image/webp;base64,AAA",
            sha256: "a".repeat(64),
          },
          {
            path: "C:\\out\\grsai_2026-12-13-21-00-00_00000002_0123456789abcdef.mp3",
            filename: "grsai_2026-12-13-21-00-00_00000002_0123456789abcdef.mp3",
            preview_url: "https://cdn/bgm.mp3",
            thumbnail: null,
            sha256: "b".repeat(64),
          },
        ],
      });
      expect(updated?.result_items).toHaveLength(2);
      expect(resultItemsOf(updated!)).toEqual([
        {
          path: "C:\\out\\grsai_2026-12-13-21-00-00_00000001_0123456789abcdef.png",
          filename: "grsai_2026-12-13-21-00-00_00000001_0123456789abcdef.png",
          preview_url: "https://cdn/layer1.png",
          thumbnail: "data:image/webp;base64,AAA",
          sha256: "a".repeat(64),
        },
        {
          path: "C:\\out\\grsai_2026-12-13-21-00-00_00000002_0123456789abcdef.mp3",
          filename: "grsai_2026-12-13-21-00-00_00000002_0123456789abcdef.mp3",
          preview_url: "https://cdn/bgm.mp3",
          thumbnail: null,
          sha256: "b".repeat(64),
        },
      ]);

      // 单文件旧记录无 result_items 时，resultItemsOf 从标量列回退构造 1 项
      await store.addTask({
        id: "single-legacy",
        prompt: "one",
        model: "nano-banana-pro",
        aspectRatio: "1:1",
        imageSize: "1K",
      });
      const single = await store.updateTask("single-legacy", "succeeded", {
        resultPath: "C:\\out\\grsai_2026-12-13-21-00-00_fedcba9876543210.png",
        previewUrl: "https://cdn/one.png",
        resultSha256: "c".repeat(64),
      });
      expect(single?.result_items).toBeNull();
      expect(resultItemsOf(single!)).toEqual([
        {
          path: "C:\\out\\grsai_2026-12-13-21-00-00_fedcba9876543210.png",
          filename: "grsai_2026-12-13-21-00-00_fedcba9876543210.png",
          preview_url: "https://cdn/one.png",
          thumbnail: null,
          sha256: "c".repeat(64),
        },
      ]);

      await store.deleteTasks(["multi-1", "single-legacy"]);
      executor.close();
    });
  });

  describe("legacy history.json migration", () => {
    const pathOf = (name: string) => join(workDir, name);
    const writeLegacy = (name: string, content: string) => writeFile(pathOf(name), content, "utf8");
    const listWorkDir = async () => (await readdir(workDir)).sort();

    it("does nothing when there is no legacy file", async () => {
      const { store, executor } = open();
      await store.ensureSchema();
      await store.migrateLegacyJson();
      expect(await store.getTaskCount()).toBe(1);
      executor.close();
    });

    it("imports history.json, then renames it to .bak", async () => {
      await writeLegacy(
        LEGACY_HISTORY_FILE,
        JSON.stringify([
          {
            id: "legacy-1",
            prompt: "first",
            model: "nano-banana",
            status: "succeeded",
            created_at: "2025-05-06 07:08:09",
            ref_images: "C:\\old.png",
            result_path: "C:\\old.png",
          },
          { id: "legacy-2", prompt: "second", model: "gpt-image-2" },
          { prompt: "no id, skipped" },
          "not even an object",
        ]),
      );
      const { store, executor } = open();
      await store.ensureSchema();
      tick(10);
      const stamped = stamp();
      await store.migrateLegacyJson();
      const byId = Object.fromEntries((await store.getAllTasks()).map((task) => [task.id, task]));
      expect(byId["legacy-1"]).toMatchObject({
        prompt: "first",
        aspect_ratio: "auto",
        image_size: "1K",
        status: "succeeded",
        created_at: "2025-05-06 07:08:09",
        updated_at: stamped,
        ref_images: "C:\\old.png",
        result_path: "C:\\old.png",
      });
      expect(byId["legacy-2"]).toMatchObject({ status: "running", created_at: stamped });
      expect(Object.keys(byId).some((id) => id.includes("no id"))).toBe(false);

      const files = await listWorkDir();
      expect(files).toContain(`${LEGACY_HISTORY_FILE}.bak`);
      expect(files).not.toContain(LEGACY_HISTORY_FILE);
      // 再跑一遍不会重复导入
      await store.migrateLegacyJson();
      expect(await store.getTaskCount()).toBe(3);
      executor.close();
    });

    it("prefers grsai_history.json over history.json and replaces an old .bak", async () => {
      await writeFile(pathOf(`${OLD_HISTORY_FILE}.bak`), "stale", "utf8");
      await writeLegacy(OLD_HISTORY_FILE, JSON.stringify([{ id: "old-file", prompt: "from old file", model: "m" }]));
      await writeLegacy(LEGACY_HISTORY_FILE, JSON.stringify([{ id: "legacy-ignored", prompt: "ignored", model: "m" }]));
      const { store, executor } = open();
      await store.migrateLegacyJson();
      const ids = (await store.getAllTasks()).map((task) => task.id);
      expect(ids).toContain("old-file");
      expect(ids).not.toContain("legacy-ignored");
      // grsai_history.json 先迁并改名，history.json 原样留到下一次
      const files = await listWorkDir();
      expect(files).not.toContain(OLD_HISTORY_FILE);
      expect(files).toContain(LEGACY_HISTORY_FILE);
      expect(await readFile(pathOf(`${OLD_HISTORY_FILE}.bak`), "utf8")).toContain("from old file");
      executor.close();
    });

    it("leaves broken or empty files alone", async () => {
      await rm(pathOf(LEGACY_HISTORY_FILE), { force: true });
      await writeLegacy(LEGACY_HISTORY_FILE, "{ not json");
      const { store, executor } = open();
      const before = await store.getTaskCount();
      await store.migrateLegacyJson();
      expect(await store.getTaskCount()).toBe(before);
      expect(await listWorkDir()).toContain(LEGACY_HISTORY_FILE);

      await writeLegacy(LEGACY_HISTORY_FILE, "[]");
      await store.migrateLegacyJson();
      expect(await listWorkDir()).toContain(LEGACY_HISTORY_FILE);
      executor.close();
    });

    it("uses the same file name as the source project", () => {
      expect(HISTORY_DB_FILE).toBe("grsai_history.db");
    });
  });
}

describe.each([
  { name: "node:sqlite", kit: sqliteKit() },
  { name: "memory database", kit: memoryKit() },
])("history store on $name", ({ kit }) => historySuite(kit));
