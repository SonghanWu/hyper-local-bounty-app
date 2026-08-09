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

## Status

All six phases in this plan are complete. Phase 6 was delivered on managed AWS services rather than
the originally planned Nginx + PM2 setup — see the revision note in that section.

| Phase | Scope | Status |
|---|---|---|
| 1 | Infrastructure & authentication | ✅ Complete |
| 2 | Real-time location (LBS core) | ✅ Complete |
| 3 | Order lifecycle | ✅ Complete |
| 4 | Virtual wallet | ✅ Complete |
| 5 | Chat & notifications | ✅ Complete |
| 6 | Deployment | ✅ Complete (AWS ECS/Aurora/ElastiCache + ALB) |

Remaining work is tracked in [TODO.md](TODO.md) — content moderation and email verification are the
main gaps before a public launch, and Stripe replaces the mock wallet when real money is involved.

Note: Task 2.3 lists background location permission as optional. Only foreground location is
implemented; background location updates remain a TODO (see TODO.md §2).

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

## Phase 6: 部署与高可用准备 (Deployment) — ✅ Complete (plan revised)

**目标：** 准备上线环境。

**Revision note:** the original "Docker + Nginx + PM2" plan was not used. Since the goal is to run at
scale, the backend runs on managed AWS services instead: the ALB takes over the reverse-proxy and
load-balancing role, and ECS takes over process management and restarts, so neither Nginx nor PM2 is
needed. Docker Compose is still used, but only for local development and CI.

### DevOps Task 6.1: Containerization & managed runtime ✅
- [x] Write `Dockerfile` for Node.js app (built for `linux/amd64` to match Fargate).
- [x] ~~Configure Nginx as Reverse Proxy~~ → replaced by an **AWS ALB** (TLS terminated by an ACM certificate, serving `api.pin-gig.com`).
- [x] ~~Set up PM2~~ → replaced by **ECS Fargate** (self-healing, rolling deploys, health checks handled by ECS + ALB).
- [x] Managed data layer: Aurora PostgreSQL Serverless v2 (with PostGIS) + ElastiCache Serverless Redis (TLS in production).
- [x] Externalized configuration: `DB_HOST` / `DB_DATABASE` / `REDIS_HOST` from SSM Parameter Store;
      `DB_USERNAME` / `DB_PASSWORD` / `JWT_SECRET` from Secrets Manager.

### DevOps Task 6.2: CI/CD Pipeline ✅
- [x] Set up GitHub Actions to run tests and build Docker images (`.github/workflows/deploy.yml`, triggered on push to `main`).
- [x] Pipeline order: integration tests → build & push image to ECR → register new task definition → **run migrations on the new revision** → update the ECS service.
- [x] Marketing site and privacy policy (`website/`) deployed on Vercel at `pin-gig.com`.

**Known operational gotchas (see "Production Operations" in README.md):**
1. The PostGIS extension must be created by a migration — the `postgis/postgis` image used in CI
   ships it preinstalled, but Aurora does not install it automatically.
2. Migrations must run on the task definition produced by the current build, otherwise a migration
   added in the same commit is silently skipped.
3. The RDS managed secret rotates every 7 days, and ECS only injects secrets at container start.
   A task running longer than that keeps the old password, so every database-backed endpoint returns
   500 while `/health` — which does not touch the database — stays green. Permanent fix: TODO.md §0.1.

---

## 指导语 (Prompting Tips for Claude Code)

- **One Step at a Time:** Don't paste the whole plan at once. Start with "Phase 1, Task 1.1".
- **Code First:** Ask Claude to "Generate the project structure and code for Task 1.1".
- **Test First:** Ask Claude to "Write a test case to verify this feature" before moving to the next task.
