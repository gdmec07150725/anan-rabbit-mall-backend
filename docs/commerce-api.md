# 首期商城 HTTP 接口
基址 /api。请求和响应 JSON（上传/下载除外）。金额均为整数分。管理接口使用登录会话 Cookie。顾客登录后的接口使用 Authorization: Bearer token。错误用 Nest HTTP status/JSON message。域名和账号配置在交付验收后填写。
## 商家登录

- `POST /admin/auth/login` 接收 `{username,password}`，成功返回 200 和 `{username}`，同时设置 HttpOnly 会话 Cookie。账号或密码错误返回 401，短时间尝试过多返回 429。
- `GET /admin/auth/session` 检查当前登录状态，有效时返回 200 和 `{username}`。
- `POST /admin/auth/logout` 注销会话并返回 204。管理接口在会话不存在、已过期或已注销时返回 401。

## 商品与经营设置
GET /products?categoryId=...&view=home|category&includeAll=1（includeAll 仅携有效的管理员会话）
GET /admin/products（含未上架）
GET /products/:id 返回单个已上架商品和 `descriptionNodes`，该字段可直接映射到微信 `rich-text` 的节点数组。图片仍带相对路径，由小程序补全接口域名。未上架或不存在返回 404。顾客商品列表只返回文本摘要。
后台商品管理列表返回 `descriptionHtml`，用于富文本编辑。新增和编辑商品可传 `descriptionHtml`，服务端保留段落、小标题、加粗、斜体、下划线、删除线、引用、列表和本项目上传的图片，删除无关标签和属性。最多 30 张图片、10000 字正文。上传继续使用 `POST /admin/images`。传空 HTML 可清空详情。
已有的纯文字和 `descriptionBlocks` 在读取时按原顺序转成 HTML。旧客户端可继续读写旧字段。新编辑器提交 HTML 后，旧列表通过 `description` 读取重新生成的纯文字摘要。
上述商品列表返回 [{id,name,description,imageUrl,categoryId,published,frozen,homeOrder,categoryOrder,recommended,skus:[{id,name,priceCents}]}]。首页优先 recommended，再 homeOrder，分类按 categoryOrder。
GET /categories -> [{id,name,sortOrder}]
GET /settings -> {shippingFeeCents,freeShippingThresholdCents}
PUT /admin/settings 同响应字段作为请求。默认 ¥8、满 ¥99，商品优惠前金额判定。
POST /admin/categories {name,sortOrder} 更新 PUT /admin/categories/:id，均返回分类，DELETE /admin/categories/:id（存在商品则 409）。
POST /admin/products 或 PUT /admin/products/:id {name,description,imageUrl,categoryId,published,homeOrder,categoryOrder,recommended,skus:[{id?,name,priceCents}]}，返回商品或 {id}。冻结单独 PATCH /admin/products/:id/availability {frozen:boolean} -> {id,frozen}。
POST /admin/images multipart image -> {url}，返回相对 /uploads/… 或绝对 URL，顾客使用 API 根域拼接。
## 客户、地址、券
POST /auth/wechat {code} -> {token,user:{id,name,phone}}。本地显式演示 POST /auth/demo {name?} 同响应，仅 demo 环境，重复 name 用同一用户。POST /me/phone {code} -> {id,name,phone}。GET /me -> {id,name,phone}。顾客端绝不返回 groupId/groupName。
GET /addresses -> [{id,name,phone,province,city,district,detail,isDefault}]，POST /addresses，PUT /addresses/:id 同字段（不含 id），DELETE /addresses/:id。皆需要顾客身份。
GET /coupons -> {available:[{id,name,valueCents,minSpendCents,startsAt,endsAt}],claimed:[{id,name,valueCents,minSpendCents,startsAt,endsAt,status}]}。claimed 中的 id 是已领券 ID。POST /coupons/:id/claim -> {id} 已领券 ID。
GET /admin/groups -> [{id,name}]。POST /admin/groups {name}，PUT /admin/groups/:id {name}。
GET /admin/customers?phone=&groupId=&q= -> [{id,name,phone,groupId,groupName,createdAt}]，q 对应收货人姓名、商品名、快递单号；GET /admin/customers/:id -> {id,name,phone,groupId,groupName,createdAt,orders:[]}；PUT /admin/customers/:id/group {groupId:null|number}。
GET /admin/coupons -> [{id,groupId,name,valueCents,minSpendCents,startsAt,endsAt,quantity,active,claimedCount}]，POST /admin/coupons，PUT /admin/coupons/:id 同写入字段（不含 id，claimedCount）；券活动库存为全组可领张数，各人每活动一张。
## 订单和发货
请求行 `items: [{skuId,quantity}]`。结算需要已绑定手机号的顾客和归属于该顾客的收货地址。

- `POST /orders/quote` 接收 `{items,addressId,couponId?}`，返回商品明细及金额。
- `POST /checkout/payments` 接收上述字段及 `requestId`、`expectedTotalCents`。返回 `{number,parameters}` 用于调起微信收银台，已确认的结算返回 `{order}`。零金额结算确认后可直接返回订单。
- `GET /checkout/payments/:number` 供顾客查询当前支付状态，返回 `{status:'pending'|'closed'}` 或 `{status:'paid',order}`。
- `POST /checkout/payments/wechat-notify` 接收微信支付通知。后端确认到账后按已保存的结算明细生成订单。支付单本身不进入订单列表。
- `GET /orders` 返回顾客订单，`GET /orders/:id` 返回本人的订单详情。旧 `POST /orders` 仅供本地演示账号。
- `GET /admin/orders` 支持 `status,orderNumber,phone,from,to,customerId`，日期含当天。用 `GET /admin/orders/:id` 读取订单详情。
- `PATCH /admin/orders/:id/status` 支持 `confirmed,shipped,cancelled`。新付款订单直接进入 `confirmed` 待发货，历史订单按原流程处理。微信支付订单通过该接口取消时返回 409。
- `POST /admin/orders/:id/refund` 申请全额原路退款，适用于未登记包裹的微信支付订单。重试使用同一个退款单号。
- `GET /admin/orders/:id/refund` 从微信查询并更新退款状态。微信通知发往 `POST /checkout/payments/wechat-notify/refund`。
- `POST /admin/orders/:id/wechat-shipping` 将已发货的微信支付订单同步到微信物流。同步成功后返回 `wechatShippingSyncedAt`。

订单包含 `paidAt`，历史订单该值为 null。订单保存商品、配送地址、金额及包裹快照。后台详情包含下单账号和操作记录。

后台订单的 audit 条目包含 id、actorAccount 和修改前后快照。新条目的 actorAccount 来自已验证的管理员会话，历史条目未记录具体账号时为 null。
POST /admin/orders/:id/packages {carrier,trackingNumber,shippedAt}，PUT /admin/orders/:id/packages/:packageId 同请求，DELETE /admin/orders/:id/packages/:packageId 均返回订单。
GET /admin/reports?from=&to= -> {summary:{orderCount,totalCents},days:[{date,orderCount,totalCents}]}
GET /admin/reports.xlsx?from=&to= -> xlsx（汇总、明细，订单数和订单金额，取消单单独保留状态且不计统计金额）。
