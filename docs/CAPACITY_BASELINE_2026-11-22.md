# OpenLabStock 容量基线

## 本次结果

本机使用现有 SQLite 单实例兼容运行时，生成 50,000 条历史交易后进行两次采样。测试使用 Node.js 24.19.0、Windows x64，应用版本 `2026.11.22-r1`。

| 操作 | p50 | p95 |
| --- | ---: | ---: |
| 登录 | 61.6 ms | 67.7 ms |
| 首屏库存分页 | 9.3 ms | 14.7 ms |
| 完整交易读取 | 1,119.5 ms | 1,241.2 ms |
| 审计 XLSX 导出 | 3,267.8 ms | 3,528.7 ms |
| 普通写入 | 14.4 ms | 39.1 ms |
| 更正 | 37.2 ms | 41.0 ms |
| 500 行数量导入 | 34.7 ms | 92.0 ms |
| 追踪库存变更 | 29.2 ms | 36.6 ms |
| 备份 | 613.3 ms | 658.2 ms |

数据库文件及 WAL、SHM 合计约 34.56 MiB。该结果说明当前 SQLite 运行时可以作为试点或专属部署的轻量基线。

## 结论边界

这不是 50 个共享团队同时访问的生产压测。它只验证了一个实例在 50,000 条交易历史下的单实例行为。正式 SaaS 要让超过 50 个团队共用一套服务，仍需完成 PostgreSQL 共享适配器、业务表的 `team_id` 和 RLS、并发读写压测、租户导出恢复和跨租户探针。

首日部署不为每个客户创建容器或虚拟机。控制面为每个团队创建一条 `team_id`、成员关系和权益记录，业务运行时共用。需要更强隔离的客户才使用专属 SQLite 实例。

## 复测

```powershell
$env:BENCHMARK_SCALES='50000'
$env:BENCHMARK_WARMUPS='0'
$env:BENCHMARK_SAMPLES='5'
pnpm run benchmark:capacity
```

共享 PostgreSQL 压测必须另建测试环境，不能把 service role key 放进浏览器、worker 或命令历史。

### 单独复测仓库登记

```powershell
$env:BENCHMARK_SCALES='1000,50000'
$env:BENCHMARK_MEASUREMENTS='warehouseLookup,warehouseWithdrawal'
$env:BENCHMARK_SAMPLES='20'
$env:BENCHMARK_WARMUPS='1'
corepack pnpm run benchmark:capacity
```

在临时 SQLite 实例上分别测量旧标签定位和单行批次出库的本机 HTTP 往返时间（含 JSON 解析）。建批次、身份识别和最后的余额复查不计时。每次出库都使用新单号，包含预热在内每次扣减一件。历史流水条数不等于库存单元数量；结果不代表扫码硬件、浏览器渲染、网络补传或多机并发。
