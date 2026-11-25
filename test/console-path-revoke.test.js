// devcontrol — 收件箱里「驳回」一条草稿 Path（Owner 动作 path.revoke）
//
// 为什么值得一条测试：收件箱每行都要能「同意 / 驳回」，但 Path 行的驳回**不是**作废需求
// （Abandon 会把需求归档、连带放弃任务）。两件事混用一次，人点「驳回 Path」就会把整条需求废掉。
// 这里钉四件事：
//   ① 废除的是这条 Path 自己，需求的状态一个字段都不许动；
//   ② 理由至少 12 字——界面上不放宽内核的门；
//   ③ 有任务还挂在上面时不许驳回（E_PATH_IN_USE），否则任务会失去契约；
//   ④ 行内确实有「驳回」按钮，且走的是 path.revoke 这条 Owner 通道。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import http from "node:http";
import { pathIntake } from "../src/store.js";
import { makeRepo, initFlow, newTask, BIN } from "./helpers.js";

const PORT = 44000 + Math.floor(Math.random() * 6000);

function startConsole(root, port = PORT) {
  const child = spawn(process.execPath, [BIN, "serve", "--port", String(port), "--host", "127.0.0.1"], {
    windowsHide: true,
    cwd: root,
    env: { ...process.env, DEVCONTROL_ROOT: root, DEVCONTROL_OWNER_TOKEN: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`serve 未就绪：${out}`)), 15000);
    const onData = (d) => {
      out += d.toString();
      if (out.includes("项目：")) {
        clearTimeout(timer);
        resolve({ port, stop: () => child.kill() });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`serve 退出 ${code}：${out}`));
    });
  });
}

function request(port, pathname, { method = "GET", body = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host: `127.0.0.1:${port}` };
    if (body) headers["content-type"] = "application/json";
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (raw += c));
      res.on("end", () => resolve({ status: res.statusCode, json: () => JSON.parse(raw || "{}") }));
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

/** 建一条草稿 Path（范围故意写歪，就是给人驳回用的那种） */
function draftPath(db, root, reqId, allowed = ["docs"]) {
  return pathIntake(db, root, {
    requirementId: reqId,
    allowedPaths: allowed,
    allowNewFiles: true,
    budgetLines: 200,
    testCmds: ["npm test :: exit==0"],
  });
}

test("驳回一条 Path：废弃它自己，需求的字段一个都不动", async () => {
  const root = makeRepo();
  const { db, reqId } = initFlow(root);
  const p = draftPath(db, root, reqId);
  const reqBefore = db.prepare("SELECT status, title, acceptance_json FROM requirements WHERE id=?").get(reqId);

  const srv = await startConsole(root);
  try {
    const posted = await request(srv.port, "/api/owner", {
      method: "POST",
      body: {
        action: "path.revoke",
        payload: { pathId: p.id, reason: "范围写到别的模块了，重建一条只碰 src 的" },
      },
    });
    assert.equal(posted.status, 200);
    assert.equal(posted.json().ok, true, `驳回失败：${JSON.stringify(posted.json())}`);

    const state = (await request(srv.port, "/api/state")).json();
    const after = state.paths.find((x) => x.id === p.id);
    assert.equal(after.status, "revoked", "Path 要被废弃归档");
    // 需求是另一件事：驳回 Path 不许顺手把需求也废了
    const reqAfter = state.requirements.find((x) => x.id === reqId);
    assert.equal(reqAfter.status, "approved", "驳回 Path 不能改需求状态");
    assert.deepEqual(
      db.prepare("SELECT status, title, acceptance_json FROM requirements WHERE id=?").get(reqId),
      reqBefore,
    );
  } finally {
    srv.stop();
  }
});

test("理由太短当场拒绝：界面上不放宽内核的 12 字门", async () => {
  const root = makeRepo();
  const { db, reqId } = initFlow(root);
  const p = draftPath(db, root, reqId);

  const srv = await startConsole(root);
  try {
    const posted = await request(srv.port, "/api/owner", {
      method: "POST",
      body: { action: "path.revoke", payload: { pathId: p.id, reason: "写歪了" } },
    });
    assert.equal(posted.json().ok, false);
    assert.equal(posted.json().code, "E_CONTRACT");
    assert.match(posted.json().message, /至少 12 字/);
    assert.equal(db.prepare("SELECT status FROM paths WHERE id=?").get(p.id).status, "draft", "拒绝就不能有副作用");
  } finally {
    srv.stop();
  }
});

test("还有任务挂在这条 Path 上：驳回被拒（E_PATH_IN_USE），任务不会失去契约", async () => {
  const root = makeRepo();
  const { db, reqId } = initFlow(root);
  const task = newTask(db, root, reqId); // 挂在 P-001 上

  const srv = await startConsole(root);
  try {
    const posted = await request(srv.port, "/api/owner", {
      method: "POST",
      body: { action: "path.revoke", payload: { pathId: "P-001", reason: "想换一条更窄的范围重新开始" } },
    });
    assert.equal(posted.json().ok, false);
    assert.equal(posted.json().code, "E_PATH_IN_USE");
    assert.equal(db.prepare("SELECT status FROM paths WHERE id='P-001'").get().status, "approved");
    assert.equal(db.prepare("SELECT path_id FROM tasks WHERE id=?").get(task.id).path_id, "P-001");
  } finally {
    srv.stop();
  }
});

test("收件箱的 Path 行有「驳回」，走 path.revoke 而不是作废需求", () => {
  const file = path.join(import.meta.dirname, "..", "public", "index.html");
  const src = fs.readFileSync(file, "utf8");
  const script = src.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "";
  const inbox = script.slice(script.indexOf("function renderInbox("), script.indexOf("function completionBlocks("));
  const handler = script.slice(script.indexOf('document.addEventListener("click"'));
  const pathDetail = script.slice(script.indexOf("function pathDetail("), script.indexOf("function questionDetail("));

  assert.ok(inbox.includes('data-path-revoke="'), "Path 行要有驳回按钮");
  assert.ok(pathDetail.includes('data-path-revoke="'), "详情弹窗里同样要能驳回");
  assert.match(handler, /if \(b\.dataset\.pathRevoke\)/, "驳回按钮要有 handler");
  assert.match(handler, /owner\("path\.revoke", \{ pathId, reason: r\.values\.reason \}\)/);
  // 别串到 Abandon：驳回 Path 带着要求 12 字的表单，作废需求才叫 abandon
  assert.match(handler, /b\.dataset\.pathRevoke[\s\S]{0,600}minLength: 12/, "理由至少 12 字，和内核同一道门");
});