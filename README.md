# 安安家的兔毛 · 后端
NestJS + TypeScript + PostgreSQL 17。管理员管理商品、客户、优惠券、订单、包裹和统计，顾客在微信小程序完成付款后，商城生成待发货订单。

## 本地启动
在此目录使用 Node.js 24 执行 `npm ci`、`npm run dev`。脚本在本机生成凭据、迁移本地 PostgreSQL，再启动 http://127.0.0.1:3100。管理后台本地默认账号为 `admin`，密码为 `123456`。可通过 `ADMIN_USERNAME` 和 `ADMIN_PASSWORD` 覆盖。`.data` 包含本机数据库、凭据和上传文件。两个工程通过 HTTP 接口连接。

微信开发者工具使用真实 AppID 本机联调时，填写后端根目录的 `.env.wechat.local` 中的 `WECHAT_APP_ID` 和 `WECHAT_APP_SECRET`，然后重新运行 `npm run dev`。此文件已被 Git 忽略，AppSecret 只用于后端。

## 部署
1. 使用独立 PostgreSQL，设置 `DATABASE_URL`、`ADMIN_USERNAME`（默认 `admin`）、独立的 `ADMIN_PASSWORD`、微信 `WECHAT_APP_ID` / `WECHAT_APP_SECRET`。环境文件与持久化上传目录设为受限权限。管理会话在后端重启后需要重新登录。
2. 设定绝对 `UPLOAD_DIR`，对数据库和图片目录配置备份。运行 `npm ci`、`npm run migrate`、`npm run build`、`npm start`。
3. ES2022 Node 进程默认监听 127.0.0.1:3100。使用 HTTPS 反代转发前端同源的 `/api` 和 `/uploads`。小程序使用已配置的 HTTPS API 域名。生产环境使用实际微信账号并验收登录、授权手机号和下单流程。
4. 开发用 `DEMO_MODE` 只在本地启动脚本开启。演示商品和本地身份只用于联调。

## 暂停接单

生产环境设置 `NODE_ENV=production`，默认暂停接单。使用 `ORDER_INTAKE_ENABLED=0` 显式暂停，完成支付配置并准备验收后才设置为 `1` 并重启 API。暂停期间可浏览商品和查询订单，结算试算及新订单提交返回 409，包括零元订单。已有支付的查单、回调和退款不受此开关影响。

## 微信支付

开通 JSAPI 小程序支付并绑定小程序 AppID 后，在后端配置以下环境变量。默认的微信支付验签方式使用微信支付公钥。

| 变量 | 值 |
| --- | --- |
| `WECHAT_PAY_MCH_ID` | 微信支付商户号 |
| `WECHAT_PAY_SERIAL` | 商户 API 证书序列号 |
| `WECHAT_PAY_PRIVATE_KEY_FILE` | 商户 API 私钥 PEM 文件的绝对路径 |
| `WECHAT_PAY_PUBLIC_KEY_ID` | 微信支付公钥 ID |
| `WECHAT_PAY_PUBLIC_KEY_FILE` | 微信支付公钥 PEM 文件的绝对路径 |
| `WECHAT_PAY_API_V3_KEY` | 商户平台配置的 32 字节 API v3 密钥 |
| `WECHAT_PAY_NOTIFY_URL` | 公网 HTTPS 通知地址，路径为 `/api/checkout/payments/wechat-notify` |

小程序使用现有的微信登录 AppID。先运行数据库迁移，再部署后端、小程序和管理后台。使用体验版测试小额付款、取消支付、重复查询和通知，核对已付款订单只生成一次。微信退款通知地址由支付通知地址附加 `/refund`，两个路径都需转发到后端。后台可对未登记包裹的已付订单申请全额原路退款。整单发货后同步微信物流，失败时可在订单详情重试。本地集成测试使用模拟微信响应。

`npm test` 使用独立临时数据库执行真实 HTTP 集成测试。接口见 [commerce-api.md](docs/commerce-api.md)。
