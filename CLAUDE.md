<!-- mcp-probe:harness begin — auto-generated; do not edit -->
## MCP (mcp-probe-kit)

> mcp-probe-kit-harness-adapter-version: 4.1.1

- If the user says only “continue”, “start”, or “keep going”, call `resume_plan` first. Pass `plan_id` when known; otherwise pass only `project_root` to recover the latest active/blocked Plan.
- Before confirming there is no resumable Plan, do not inspect the workspace with Bash, call `workflow`, or restart with `start_*`.
- When `resume_plan` returns `mustContinue=true`, do not stop after reporting recovery. Execute `nextStep/nextTool` immediately, call `plan_heartbeat` after each step, and continue until blocked, cancelled, or converged.
- For all other work, read the `mcp-probe:context` block in `AGENTS.md` or Skill `.agents/skills/mcp-probe-kit/SKILL.md` before coding.
<!-- mcp-probe:harness end -->

<!-- devcontrol:begin — 自动生成，勿手改；版本 6.0.0-alpha.7 -->
本项目用 devcontrol 管研发纪律，完整规矩见 `.agents/skills/devcontrol/SKILL.md`。
开工 `devcontrol status`（MCP 里是 `bootstrap`）；改代码前 `task.claim`（**返回值里带着项目上下文，先看它**），只改 scope 内文件；改完**先** `run` 留证据 → delivery=code 才 **commit**（verify 不提交）→ **close**。
<!-- devcontrol:end -->
