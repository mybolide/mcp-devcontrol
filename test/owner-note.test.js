// devcontrol — Owner 的备注：只进事件流，不改事实
//
// 为什么值得一条测试：备注很容易被写成「第二套口径」——一旦塞进 status/detail 列，
// 机器就会把它当事实读（T-118 的教训）。所以这里钉三件事：
//   ① 备注只落进不可变的 events（action=note），actor/channel 都是 owner；
//   ② 按事项取得到、取不串；
//   ③ 写完备注，需求/任务的任何字段都不许动。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { openDb } from "../src/db.js";
import { ownerNote, listNotes } from "../src/store.js";
import { makeRepo, initFlow, BIN } from "./helpers.js";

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

function request(port, path, { method = "GET", body = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host: `127.0.0.1:${port}` };
    if (body) headers["content-type"] = "application/json";
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (raw += c));
      res.on("end", () => resolve({ status: res.statusCode, json: () => JSON.parse(raw || "{}") }));
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

test("备注落在事件流里：读得回来、按事项分开、不碰任何状态字段", () => {
  const root = makeRepo();
  const { db, reqId } = initFlow(root);
  const before = db.prepare("SELECT status, title FROM requirements WHERE id=?").get(reqId);

  ownerNote(db, { target: reqId, text: "客户确认过这个范围，别再扩了" });
  ownerNote(db, { target: "P-001", text: "这条 Path 只许动 src" });

  // 事件流里有原文，actor/channel 都是 owner：事后查得到是谁说的
  const events = db.prepare("SELECT actor, channel, action, task_id, detail FROM events WHERE action='note' ORDER BY id").all();
  assert.equal(events.length, 2);
  assert.equal(events[0].actor, "owner");
  assert.equal(events[0].channel, "owner");
  assert.equal(events[0].task_id, reqId);
  assert.equal(events[0].detail, "客户确认过这个范围，别再扩了");

  // 按事项取：不串味
  const mine = listNotes(db, { target: reqId });
  assert.equal(mine.length, 1);
  assert.equal(mine[0].text, "客户确认过这个范围，别再扩了");
  assert.equal(mine[0].target, reqId);
  // 不传 target 就全给：控制台一次取回，页面按 target 挑（省一轮请求）
  assert.equal(listNotes(db).length, 2);

  // 第二套口径的防线：写完备注，事实字段一个都不许变
  const after = db.prepare("SELECT status, title FROM requirements WHERE id=?").get(reqId);
  assert.deepEqual(after, before, "备注不能改任何状态字段");
});

test("备注要有目标、有内容：空的当场报错，不留一条查不到来源的事件", () => {
  const root = makeRepo();
  const { db } = initFlow(root);
  assert.throws(() => ownerNote(db, { text: "没写给谁" }), /事项/);
  assert.throws(() => ownerNote(db, { target: "FR-001", text: "   " }), /不能为空/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE action='note'").get().n, 0);
});

test("/api/state 把备注交给控制台，/api/owner 能写一条新的", async () => {
  const root = makeRepo();
  const { db, reqId } = initFlow(root);
  ownerNote(db, { target: reqId, text: "先写一条，看页面读不读得到" });

  const srv = await startConsole(root);
  try {
    const first = await request(srv.port, "/api/state");
    assert.equal(first.status, 200);
    const notes = first.json().notes;
    assert.ok(Array.isArray(notes), "/api/state 必须带 notes：页面靠它把备注贴回事项下面");
    assert.equal(notes[0].target, reqId);
    assert.equal(notes[0].text, "先写一条，看页面读不读得到");

    const posted = await request(srv.port, "/api/owner", {
      method: "POST",
      body: { action: "note", payload: { target: reqId, text: "在页面上补的一条备注" } },
    });
    assert.equal(posted.status, 200);
    assert.equal(posted.json().ok, true, `写备注失败：${JSON.stringify(posted.json())}`);
    assert.equal(posted.json().result.text, "在页面上补的一条备注");

    const second = await request(srv.port, "/api/state");
    const after = second.json().notes;
    assert.equal(after.length, 2, "新备注要立刻出现在 /api/state 里");
    assert.equal(after[0].text, "在页面上补的一条备注", "最新一条排在最前（列表里只露最近一条）");
    // 需求还是原来的样子：备注不改状态机
    assert.equal(second.json().requirements[0].status, "approved");
  } finally {
    srv.stop();
  }
});
