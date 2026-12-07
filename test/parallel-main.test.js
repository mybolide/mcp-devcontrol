import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { taskClaim } from "../src/gates.js";
import { getTask } from "../src/store.js";
import { makeRepo, initFlow, newTask, closeProven, sh, BIN } from "./helpers.js";

const write = (root, file, value) => {
  const dest = path.join(root, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, value);
};
const cli = (root, actor, ...args) => spawnSync(process.execPath, [BIN, ...args], {
  windowsHide: true,
  cwd: root, encoding: "utf8",
  env: { ...process.env, DEVCONTROL_ROOT: root, DEVCONTROL_ACTOR: actor },
});
const commit = (root, actor) => cli(root, actor, "commit", "-m", "feat: isolated plugin");
const failure = (result, code) => {
  assert.notEqual(result.status, 0, result.stdout);
  assert.equal(JSON.parse(result.stdout).code, code, result.stderr);
};

function pair(root, extra = {}) {
  sh(root, "git", "branch", "-M", "main");
  write(root, "src/a/old.js", "old A\n");
  write(root, "src/b/old.js", "old B\n");
  sh(root, "git", "add", "src");
  sh(root, "git", "commit", "-qm", "seed plugins");
  const { db, reqId } = initFlow(root);
  const a = newTask(db, root, reqId, { scope: ["src/a"], title: "plugin A" });
  const b = newTask(db, root, reqId, { scope: ["src/b"], title: "plugin B", ...extra });
  taskClaim(db, root, { id: a.id }, "agent-a");
  taskClaim(db, root, { id: b.id }, "agent-b");
  return { db, a, b };
}

test("two disjoint code tasks commit and close independently on main", async () => {
  const root = makeRepo();
  const { db, a, b } = pair(root);
  write(root, "src/a/old.js", "changed A\n");
  write(root, "src/a/new file.js", "new A\n");
  write(root, "src/b/old.js", "changed B\n");
  write(root, "src/b/new.js", "new B\n");
  // A must not consume B's staged changes or its untracked file.
  sh(root, "git", "add", "src/b/old.js");
  const resultA = commit(root, "agent-a");
  assert.equal(resultA.status, 0, resultA.stderr + resultA.stdout);
  assert.deepEqual(sh(root, "git", "show", "--format=", "--name-only", "HEAD").trim().split(/\r?\n/), ["src/a/new file.js", "src/a/old.js"]);
  assert.match(sh(root, "git", "log", "-1", "--format=%B"), new RegExp("Task-Id: " + a.id));
  assert.equal(sh(root, "git", "diff", "--cached", "--name-only").trim(), "src/b/old.js");
  assert.equal(fs.readFileSync(path.join(root, "src/b/new.js"), "utf8"), "new B\n");
  await closeProven(db, root, { id: a.id });
  assert.equal(getTask(db, a.id).status, "done");
  assert.equal(getTask(db, b.id).status, "doing");
  const resultB = commit(root, "agent-b");
  assert.equal(resultB.status, 0, resultB.stderr + resultB.stdout);
  assert.deepEqual(sh(root, "git", "show", "--format=", "--name-only", "HEAD").trim().split(/\r?\n/), ["src/b/new.js", "src/b/old.js"]);
  assert.match(sh(root, "git", "log", "-1", "--format=%B"), new RegExp("Task-Id: " + b.id));
  await closeProven(db, root, { id: b.id });
  assert.equal(getTask(db, b.id).status, "done");
  assert.equal(sh(root, "git", "status", "--porcelain", "--", "src").trim(), "");
  assert.equal(sh(root, "git", "branch", "--show-current").trim(), "main");
});

test("foreign reservation does not excuse unowned or expired changes", () => {
  const root = makeRepo();
  const { db, b } = pair(root);
  write(root, "src/a/new.js", "A\n");
  write(root, "src/b/new.js", "B\n");
  write(root, "src/outside.js", "unowned\n");
  const unowned = commit(root, "agent-a");
  failure(unowned, "E_SCOPE_VIOLATION");
  assert.deepEqual(JSON.parse(unowned.stdout).data.files, ["src/outside.js"]);
  fs.unlinkSync(path.join(root, "src/outside.js"));
  db.prepare("UPDATE tasks SET claim_expires_at=? WHERE id=?").run("2000-01-01T00:00:00.000Z", b.id);
  const expired = commit(root, "agent-a");
  failure(expired, "E_SCOPE_VIOLATION");
  assert.deepEqual(JSON.parse(expired.stdout).data.files, ["src/b/new.js"]);
});

test("verify-only task is not a dirty-file reservation", () => {
  const root = makeRepo();
  pair(root, { delivery: "verify" });
  write(root, "src/a/new.js", "A\n");
  write(root, "src/b/new.js", "not permitted\n");
  failure(commit(root, "agent-a"), "E_SCOPE_VIOLATION");
});

test("closing a code task still rejects its own or unowned dirty files", async () => {
  const root = makeRepo();
  const { db, a } = pair(root);
  write(root, "src/a/new.js", "A\n");
  const result = commit(root, "agent-a");
  assert.equal(result.status, 0, result.stderr);
  write(root, "src/b/old.js", "live B\n");
  write(root, "src/a/new.js", "uncommitted A\n");
  await assert.rejects(() => closeProven(db, root, { id: a.id }), (e) => e.code === "E_DIRTY_SCOPE");
  sh(root, "git", "restore", "src/a/new.js");
  write(root, "src/outside.js", "unowned\n");
  await assert.rejects(() => closeProven(db, root, { id: a.id }), (e) => e.code === "E_DIRTY_SCOPE");
});

test("a staged rename cannot hide an unowned deleted source", () => {
  const root = makeRepo();
  pair(root);
  sh(root, "git", "mv", "src/a.js", "src/a/moved.js");
  const result = commit(root, "agent-a");
  failure(result, "E_SCOPE_VIOLATION");
  assert.deepEqual(JSON.parse(result.stdout).data.files, ["src/a.js"]);
});
