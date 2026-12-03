// B-001 回归：claim 快照不许扫描 Git 忽略文件、不许逐文件问 Git、
// 不许在算指纹时持有 SQLite 写锁。
//
// 真实症状（Agent Studio，6.0.0-alpha.7）：被 .gitignore 忽略的 278MB 测试文件
// 被拖进任务快照，claim 超时并锁库。这里用刚过 5MB 阈值的大文件复现同一条路径，
// 不用真写 278MB。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeRepo, initFlow, newTask, sh } from "./helpers.js";
import { isIgnored, lsFilesCached, lsFilesOthers, head } from "../src/git.js";
import { scopeFiles, fingerprint, MAX_FILE_BYTES } from "../src/fingerprint.js";
import { taskClaim } from "../src/gates.js";

test("check-ignore 退出码语义：0=已忽略，1=未忽略，128=真实错误必须抛", () => {
  const root = makeRepo();
  fs.writeFileSync(path.join(root, ".gitignore"), "*.bin\n");
  sh(root, "git", "add", ".gitignore");
  sh(root, "git", "commit", "-qm", "ignore");
  fs.writeFileSync(path.join(root, "blob.bin"), "x");
  assert.equal(isIgnored(root, "blob.bin"), true, "退出码 0 = 已忽略");
  assert.equal(isIgnored(root, "src/a.js"), false, "退出码 1 = 未忽略");
  // 非仓库目录里 check-ignore 退出 128：旧实现吞成 false（误判「未忽略」），必须抛
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "mpk-nogit-"));
  assert.throws(() => isIgnored(plain, "whatever"), (e) => e.code === "E_GIT" && e.status === 128);
});

test("带通配符的忽略规则仍然命中：check-ignore 不被全局字面路径开关干扰", () => {
  const root = makeRepo();
  fs.mkdirSync(path.join(root, "test-data"));
  fs.writeFileSync(path.join(root, "test-data/huge.bin"), "x");
  fs.writeFileSync(path.join(root, ".gitignore"), "test-data/**\n*.log\n");
  sh(root, "git", "add", ".gitignore");
  sh(root, "git", "commit", "-qm", "ignore");
  fs.writeFileSync(path.join(root, "run.log"), "x");
  assert.equal(isIgnored(root, "test-data/huge.bin"), true, "目录通配符规则要命中");
  assert.equal(isIgnored(root, "run.log"), true, "扩展名通配符规则要命中");
  assert.equal(isIgnored(root, "src/a.js"), false);
});

test("批量枚举：已跟踪 + 未跟踪未忽略，去重，NUL 解析（含空格路径）", () => {
  const root = makeRepo();
  fs.writeFileSync(path.join(root, "src/with space.js"), "1\n");
  fs.writeFileSync(path.join(root, "src/new.js"), "1\n");
  assert.ok(lsFilesCached(root).includes("src/a.js"), "cached 枚举已跟踪文件");
  const others = lsFilesOthers(root);
  assert.ok(others.includes("src/with space.js"), "NUL 分隔不该切坏带空格的路径");
  assert.ok(others.includes("src/new.js"));
  const files = scopeFiles(root, ["src"]);
  for (const f of ["src/a.js", "src/with space.js", "src/new.js"]) assert.ok(files.includes(f), `${f} 应在候选集`);
  assert.equal(new Set(files).size, files.length, "合并后必须去重");
});

test("忽略的大文件不进快照；忽略目录变化不影响指纹；源码变更仍能检测", () => {
  const root = makeRepo();
  fs.mkdirSync(path.join(root, "big"));
  fs.writeFileSync(path.join(root, ".gitignore"), "big/\n");
  sh(root, "git", "add", ".gitignore");
  sh(root, "git", "commit", "-qm", "ignore big");
  // 刚过 MAX_FILE_BYTES：若被误纳入快照，fingerprint 会抛 E_FILE_TOO_LARGE
  fs.writeFileSync(path.join(root, "big/blob.bin"), Buffer.alloc(MAX_FILE_BYTES + 1, 0x61));
  const files = scopeFiles(root, ["."]);
  assert.ok(!files.includes("big/blob.bin"), "被忽略的大文件绝不能被枚举");
  const anchor = head(root);
  const fp1 = fingerprint(root, ["."], anchor);
  fs.writeFileSync(path.join(root, "big/blob.bin"), Buffer.alloc(MAX_FILE_BYTES + 2, 0x62));
  assert.equal(fingerprint(root, ["."], anchor), fp1, "忽略目录内容变化不影响源码指纹");
  fs.writeFileSync(path.join(root, "src/a.js"), "export const a = 2;\n");
  assert.notEqual(fingerprint(root, ["."], anchor), fp1, "正常源码变更必须仍被检测");
});

test("已跟踪文件不因 vendor 目录名被排除；未跟踪的 vendor 文件仍排除", () => {
  const root = makeRepo();
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.writeFileSync(path.join(root, "node_modules/keep.js"), "export const keep = 1;\n");
  sh(root, "git", "add", "-f", "node_modules/keep.js");
  sh(root, "git", "commit", "-qm", "track vendor file");
  fs.writeFileSync(path.join(root, "node_modules/loose.js"), "export const loose = 1;\n");
  const files = scopeFiles(root, ["."]);
  assert.ok(files.includes("node_modules/keep.js"), "已跟踪的是有人特意提交的，内核不翻案");
  assert.ok(!files.includes("node_modules/loose.js"), "未跟踪的依赖文件仍按 vendor 规则排除");
});

test("工作区里已删除的已跟踪文件：仍在候选集，指纹能检测删除", () => {
  const root = makeRepo();
  const anchor = head(root);
  const fp1 = fingerprint(root, ["src"], anchor);
  fs.unlinkSync(path.join(root, "src/a.js"));
  assert.ok(scopeFiles(root, ["src"]).includes("src/a.js"), "删除检查靠 cached 枚举留住已删除文件");
  assert.notEqual(fingerprint(root, ["src"], anchor), fp1, "删除必须被指纹检测");
});

test("Git 枚举失败必须抛，不许静默降级成文件系统遍历", () => {
  const root = makeRepo();
  // 损坏 index：rev-parse 仍认得仓库（模式判定为 git），但 ls-files --cached 必失败（128）。
  // 旧实现 catch 后当弱模式继续，会把忽略文件拖进快照——这正是 P0 的根源之一。
  fs.writeFileSync(path.join(root, ".git/index"), Buffer.from("corrupted index"));
  assert.throws(() => scopeFiles(root, ["."]), (e) => e.code === "E_GIT");
});

test("弱模式（无 Git）仍走文件系统遍历，vendor 排除照旧", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpk-weak-"));
  fs.writeFileSync(path.join(dir, "a.js"), "1\n");
  fs.mkdirSync(path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "node_modules/x.js"), "1\n");
  assert.deepEqual(scopeFiles(dir, ["."]), ["a.js"]);
});

test("claim 端到端：忽略大文件在场仍能领取；持有他人 / scope 冲突门禁保持有效", () => {
  const root = makeRepo();
  fs.mkdirSync(path.join(root, "src/big"));
  fs.writeFileSync(path.join(root, ".gitignore"), "src/big/\n");
  sh(root, "git", "add", ".gitignore");
  sh(root, "git", "commit", "-qm", "ignore big");
  fs.writeFileSync(path.join(root, "src/big/blob.bin"), Buffer.alloc(MAX_FILE_BYTES + 1, 0x61));
  const { db, reqId } = initFlow(root, { allowed: ["src", "docs"] });
  const t = newTask(db, root, reqId, { scope: ["src"], title: "整片 src" });
  const claimed = taskClaim(db, root, { id: t.id }, "agentA");
  assert.equal(claimed.id, t.id, "忽略大文件在场，claim 必须成功（旧实现会 E_FILE_TOO_LARGE 或超时）");
  assert.ok(claimed.claimExpiresAt);
  assert.throws(() => taskClaim(db, root, { id: t.id }, "agentB"), (e) => e.code === "E_CLAIMED_BY_OTHER");
  const overlap = newTask(db, root, reqId, { scope: ["src/a.js"], title: "细粒度冲突" });
  assert.throws(() => taskClaim(db, root, { id: overlap.id }, "agentB"), (e) => e.code === "E_SCOPE_OVERLAP");
  const apart = newTask(db, root, reqId, { scope: ["docs"], title: "不相交" });
  assert.doesNotThrow(() => taskClaim(db, root, { id: apart.id }, "agentC"), "不相交的任务照常能领");
  db.close();
});

test("写锁持有时间：指纹计算必须在写事务外（B-001 核心回归）", () => {
  const root = makeRepo();
  fs.mkdirSync(path.join(root, "bulk"));
  for (let i = 0; i < 1200; i += 1) fs.writeFileSync(path.join(root, `bulk/f${i}.js`), `export const v = ${i};\n`);
  sh(root, "git", "add", "-A");
  sh(root, "git", "commit", "-qm", "bulk");
  const { db, reqId } = initFlow(root, { allowed: ["bulk"] });
  const t = newTask(db, root, reqId, { scope: ["bulk"], title: "大目录领取" });
  // 包住 db.exec，量 BEGIN IMMEDIATE → COMMIT 的真实持锁时长。
  // 旧实现：1200 个 check-ignore 子进程在事务里，Windows 上数十秒；
  // 新实现：事务里只有毫秒级重检 + CAS。5s 上限远高于新实现（含并行负载下的
  // 子进程抖动），又远低于旧实现的下限，不靠运气。
  let beginAt = 0;
  let commitAt = 0;
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === "exec") {
        return (sql) => {
          if (sql === "BEGIN IMMEDIATE") beginAt = Date.now();
          if (sql === "COMMIT") commitAt = Date.now();
          return target.exec(sql);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  taskClaim(wrapped, root, { id: t.id }, "agent");
  assert.ok(beginAt > 0 && commitAt > 0, "claim 应当经过写事务");
  const held = commitAt - beginAt;
  assert.ok(held < 5000, `写锁持有了 ${held}ms：文件遍历/哈希不许在写事务里跑`);
  db.close();
});
