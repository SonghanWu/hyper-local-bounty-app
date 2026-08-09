# Project Plan: Hyper-local Bounty App (React Native + Node.js)

## 项目概述
本项目旨在构建一个基于地理位置的众包互助平台。用户可以发布需求并附带赏金（如：在图书馆借充电器），周围用户接单并完成任务后获得赏金。
目标平台：iOS (App Store) & Android。

## 技术栈规范
- **Frontend:** React Native (Expo CLI 推荐, 方便快速调试与部署)
- **Backend:** Node.js (NestJS 或 Express), TypeScript
- **Database:** PostgreSQL (with PostGIS extension)
- **Caching/Geo:** Redis (for real-time geo-spatial queries)
- **Communication:** Socket.io (for real-time updates)
- **Infrastructure:** Docker

---

## 当前状态

本计划的六个阶段全部完成。Phase 6 最终没有按原计划用 Nginx + PM2 自建，而是落在 AWS 托管服务上，
详见该章节的方案调整说明。

| 阶段 | 范围 | 状态 |
|---|---|---|
| 1 | 基础架构与用户认证 | ✅ 已完成 |
| 2 | 实时位置服务（LBS 核心） | ✅ 已完成 |
| 3 | 订单生命周期 | ✅ 已完成 |
| 4 | 虚拟钱包 | ✅ 已完成 |
| 5 | 聊天与通知 | ✅ 已完成 |
| 6 | 部署上线 | ✅ 已完成（AWS ECS / Aurora / ElastiCache + ALB） |

剩余工作都记在 [TODO.md](TODO.md) 里。公开发布前主要缺两块：内容审查和邮箱验证；等真正涉及真钱时，
用 Stripe 替换掉现在的虚拟钱包。

注意：Task 2.3 里把后台位置权限写成了「可选」。目前只实现了前台定位，后台位置更新仍然是待办
（见 TODO.md §2）。

---

## Phase 1: 基础架构与环境搭建 (Infrastructure & Auth)

**目标：** 跑通前后端连接，实现用户注册登录，确保数据库与环境可用。

### Backend Task 1.1: 初始化后端项目
- [x] Initialize a Node.js project (NestJS recommended for structure).
- [x] Set up Docker Compose for PostgreSQL (enable PostGIS) and Redis.
- [x] Configure TypeORM or Prisma to connect to the DB.
- [x] **Verification:** Server starts successfully and connects to the database.

### Backend Task 1.2: 用户认证模块 (Auth)
- [x] Design User Schema (id, phone/email, password_hash, name, avatar, rating).
- [x] Implement JWT Authentication (Login, Register, Refresh Token).
- [x] **Verification:** Can register a user via Postman and receive a JWT token.

### Frontend Task 1.3: 初始化 APP 与 登录页面
- [x] Initialize React Native project using Expo.
- [x] Setup Navigation (React Navigation).
- [x] Create Login/Register screens.
- [x] Integrate API client (Axios) to talk to Backend Auth endpoints.
- [x] **Verification:** User can sign up and log in on the simulator; JWT is stored locally (SecureStore).

---

## Phase 2: 地理位置服务 (LBS Core) - **核心难点**

**目标：** 实现用户位置实时上传，并能查询“附近的人”。

### Backend Task 2.1: 位置存储与更新 API
- [x] Implement WebSocket gateway (Socket.io) for real-time location updates.
- [x] Create an endpoint/socket event to receive `(latitude, longitude)`.
- [x] Logic: Update user position in Redis using `GEOADD`.
- [x] **Verification:** Send coordinates via WebSocket tool; verify data exists in Redis.

### Backend Task 2.2: 附近用户查询 API
- [x] Create API to query nearby users using Redis `GEORADIUS` or `GEOSEARCH`.
- [x] Filter out offline users.
- [x] **Verification:** Mock 5 users with different coordinates; verify API returns only those within 500m.

### Frontend Task 2.3: 地图集成与位置上报
- [x] Integrate Map library (react-native-maps).
- [x] Request Location Permissions (Foreground & Background if needed).
- [x] Implement logic to send current location to Backend every X seconds.
- [x] Display current user's pin on the map.
- [x] **Verification:** Moving the simulator location updates the coordinates sent to the server.

---

## Phase 3: 订单生命周期 (Bounty Workflow)

**目标：** 完成从“发单”到“接单”再到“完结”的闭环。

### Backend Task 3.1: 订单管理 (CRUD)
- [x] Design Order Schema (id, requester_id, helper_id, status, title, description, reward_amount, lat, lng, created_at).
- [x] Status Enum: `PENDING`, `ACCEPTED`, `COMPLETED`, `CANCELLED`.
- [x] Implement "Create Order" API.
- [x] Implement "List Nearby Orders" API (PostGIS query distance < 1km).
- [x] **Verification:** Can create an order and see it in the database.

### Frontend Task 3.2: 发单与首页列表
- [x] Create "Post Request" Modal (Input: Title, Description, Bounty).
- [x] Home Screen: Fetch and display markers/list of nearby orders on the map.
- [x] **Verification:** Create an order on Phone A; Phone B sees the marker appear on the map.

### Backend Task 3.3: 接单逻辑 (Concurrency Handling)
- [x] Implement "Accept Order" API.
- [x] **Critical:** Use Database Transaction to ensure an order is not accepted by two people simultaneously (Optimistic Locking or `SELECT FOR UPDATE`).
- [x] Notify the Requester via Socket.io when order is accepted.
- [x] **Verification:** Simulate concurrent requests; only one succeeds.

### Frontend Task 3.4: 订单状态流转 UI
- [x] Create Order Detail Screen.
- [x] UI for "Accept Order" (for helper).
- [x] UI for "Complete Order" (for requester).
- [x] Real-time status updates (screen refreshes when status changes).

---

## Phase 4: 支付与积分系统 (Mock Payment First)

**目标：** 实现虚拟货币流转，确保交易逻辑正确。暂不接入真实 Stripe/支付宝，避免开发受阻。

### Backend Task 4.1: 钱包系统
- [x] Add `balance` column to User table.
- [x] Implement "Transfer" logic: Deduct from Requester -> Hold -> Add to Helper (minus platform fee).
- [x] Ensure transaction atomicity.
- [x] **Verification:** Check DB balances before and after a completed order.

### Frontend Task 4.2: 钱包 UI
- [x] Create Wallet Screen (Show Balance, Transaction History).
- [x] **Verification:** Completing an order updates the balance on the UI.

---

## Phase 5: 消息与通知 (Communication)

**目标：** 用户之间可以简单沟通。

### Backend Task 5.1: 简易聊天
- [x] Implement 1-on-1 Chat via Socket.io (Room ID = Order ID).
- [x] Persist messages to MongoDB or PostgreSQL (optional for MVP, can be transient).

### Frontend Task 5.2: 聊天界面
- [x] Integrate chat UI (react-native-gifted-chat).
- [x] Enter chat room automatically upon Order Acceptance.

---

## Phase 6: 部署与高可用准备 (Deployment) — ✅ 已完成（方案有调整）

**目标：** 准备上线环境。

**方案调整说明：** 原计划的「Docker + Nginx + PM2 自建」没有采用。既然目标是规模化运行，后端改为
跑在 AWS 托管服务上：ALB 承担反向代理和负载均衡，ECS 承担进程管理和自动重启，所以 Nginx 和 PM2
都不再需要。Docker Compose 保留，但只用于本地开发和 CI。

### DevOps Task 6.1: 容器化与托管运行 ✅
- [x] 为 Node.js 应用编写 `Dockerfile`（构建 `linux/amd64`，匹配 Fargate）。
- [x] ~~用 Nginx 做反向代理~~ → 改用 **AWS ALB**（由 ACM 证书终止 TLS，对外提供 `api.pin-gig.com`）。
- [x] ~~用 PM2 管理进程~~ → 改用 **ECS Fargate**（自愈、滚动部署、健康检查都由 ECS + ALB 负责）。
- [x] 托管数据层：Aurora PostgreSQL Serverless v2（含 PostGIS）+ ElastiCache Serverless Redis（生产启用 TLS）。
- [x] 配置外置：`DB_HOST` / `DB_DATABASE` / `REDIS_HOST` 放 SSM Parameter Store，
      `DB_USERNAME` / `DB_PASSWORD` / `JWT_SECRET` 放 Secrets Manager。

### DevOps Task 6.2: CI/CD 流水线 ✅
- [x] 用 GitHub Actions 跑测试并构建镜像（`.github/workflows/deploy.yml`，push 到 `main` 触发）。
- [x] 流水线顺序：集成测试 → 构建并推送镜像到 ECR → 注册新的 task definition → **在新 revision 上跑迁移** → 更新 ECS 服务。
- [x] 官网与隐私政策（`website/`）部署在 Vercel，域名 `pin-gig.com`。

**已知运维坑（详见 README 的 "Production Operations" 章节）：**
1. PostGIS 扩展必须由迁移来创建 —— CI 用的 `postgis/postgis` 镜像自带这个扩展，但 Aurora 不会自动装。
2. 迁移必须跑在本次构建产出的 task definition 上，否则同一个 commit 里新加的迁移会被静默跳过。
3. RDS 托管密钥每 7 天轮换一次，而 ECS 只在容器启动时注入密钥。运行超过 7 天的任务还拿着旧密码，
   于是所有走数据库的接口都返回 500，而 `/health` 因为不查库依然是绿的。永久修复见 TODO.md §0.1。

---

## 指导语 (Prompting Tips for Claude Code)

- **One Step at a Time:** Don't paste the whole plan at once. Start with "Phase 1, Task 1.1".
- **Code First:** Ask Claude to "Generate the project structure and code for Task 1.1".
- **Test First:** Ask Claude to "Write a test case to verify this feature" before moving to the next task.
