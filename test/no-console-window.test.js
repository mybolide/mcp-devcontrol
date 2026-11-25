// devcontrol — 子进程不许自己弹控制台窗口
//
// 为什么值得一条测试：Windows 上，**父进程没有控制台**时（serve daemon 被桌面端拉起、MCP 被
// 客户端拉起、CI/agent 拿没有控制台的 shell 跑 CLI 或跑测试），没有 windowsHide 的
// spawn / execFileSync 会让子进程新建一个可见的控制台窗口 —— 屏幕上闪黑框。实测（同一台机器，
// 父进程 detached + windowsHide）：
//   windowsHide: false          -> 有可见窗口 hwnd=265376
//   windowsHide: false + pipe   -> 有可见窗口 hwnd=134438（stdio 用 pipe 也挡不住）
//   windowsHide: true           -> 无窗口
// 这个问题在开发者自己敲命令时不会出现（继承控制台），所以不会自然暴露，只能静态钉住：
// src / test / scripts 里每一处子进程调用都必须显式写 windowsHide。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dirname, "..");
// src 是内核本体；test 与 scripts 也会被无控制台的 harness 调用，同样要藏窗口
const DIRS = ["src", "test", "scripts"];

// 只认真正的 child_process 调用：db.exec( / re.exec( / APPROVE.exec( 这些前面带点，被 lookbehind 排除
const CALL = /(?<![\w.$])(spawn|spawnSync|execFileSync|execFile|execSync)\(/g;

function scan() {
  const found = [];
  for (const dir of DIRS) {
    for (const name of fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(".js") || f.endsWith(".mjs")).sort()) {
      const src = fs.readFileSync(path.join(ROOT, dir, name), "utf8");
      for (const m of src.matchAll(CALL)) {
        const start = src.lastIndexOf("\n", m.index) + 1;
        const line = src.slice(start, src.indexOf("\n", m.index));
        const options = src.slice(m.index, m.index + 400);
        found.push({
          file: `${dir}/${name}`,
          fn: m[1],
          line: line.trim(),
          hasHide: /windowsHide:\s*true/.test(options),
        });
      }
    }
  }
  return found;
}

test("src / test / scripts 里每处子进程调用都写了 windowsHide: true", () => {
  const found = scan();
  // 检查器自身别悄悄失效：这三处是已知的（git / 验收命令 / console daemon）
  assert.ok(found.length > 50, `只扫到 ${found.length} 处子进程调用，检查器可能失效了`);
  const missing = found.filter((f) => !f.hasHide);
  assert.deepEqual(
    missing.map((f) => `${f.file}: ${f.line}`),
    [],
    "缺 windowsHide: true —— 父进程没有控制台时它会弹出一个可见的控制台窗口"
  );
});

test("内核那三处真的在列表里（不是靠空扫描过关）", () => {
  const found = scan().map((f) => `${f.file}|${f.fn}`);
  assert.ok(found.includes("src/git.js|execFileSync"), "git.js 的 git 子命令要走隐藏窗口的 spawn");
  assert.ok(found.includes("src/exec.js|spawn"), "exec.js 的验收命令要走隐藏窗口的 spawn");
  assert.ok(found.includes("src/console-boot.js|spawn"), "console-boot.js 的 daemon 也要隐藏");
});