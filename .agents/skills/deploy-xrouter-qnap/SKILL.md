---
name: deploy-xrouter-qnap
description: 仅用于本 x-llm-router 项目的 QNAP 部署、更新、回滚与运行版本检查，复用仓库 SSH 部署脚本。
---

# xRouter QNAP 部署

- 从仓库根运行 `./.myself/deploy-qnap.sh`；脚本是部署机制唯一来源，不手工重演、不用浏览器。缺失或不可执行时报告问题；仅在用户要求修改或输出明确指出缺陷时修脚本。
- 询问原理只解释；仅查版本则只读 `/readyz` 与容器状态。明确请求部署时说明应用短暂中断后执行，不重复确认；修改部署逻辑不自动部署，也不自动提交或 push。
- 就绪入口沿用本机部署脚本的 `READY_URL`。默认入口不可达时，可用 `XROUTER_READY_URL` 指定已核对为同一应用的 `/readyz` 入口。应用容器为 `xrouter-app-1`，数据库容器为 `xrouter-db-1`。例行更新仅改应用镜像并 `up --no-deps`，保留数据库、挂载、环境、网络、端口和反代。Compose 密钥保持私有。
- 保留脚本合同：锁定 `origin/main` 完整提交，等待该提交在 main/push 下最新 `docker-images.yml` 成功；拉取 `mayflowerx/x-llm-router:latest`，要求 OCI revision 完全匹配后才改 Compose；记录旧镜像与 buildSha；最终 `/readyz.buildSha` 必须匹配，应用和数据库运行、数据库保持 `postgres:17-alpine`。
- 失败自动恢复此前不可变 `sha-<7位提交>` 镜像；回滚失败停止生产修改。成功后只清理无引用的本项目 `sha-*` 标签及由旧 image ID/OCI source 确认的悬空镜像；不全局 prune、不强删引用中镜像。
- 脚本成功退出且上述验证通过才算完成；报告目标提交与 Actions 链接、旧/新镜像和 buildSha、是否重建、最终健康、镜像清理及失败时回滚结果。
