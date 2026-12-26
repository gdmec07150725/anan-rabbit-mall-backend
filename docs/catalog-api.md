# 商品接口
GET /api/products 对顾客公开，只返回上架商品。响应为数组，每项含 id、name、frozen 和 skus，每个规格含 id、name、priceCents。冻结后商品仍可见。当前按商品 ID 稳定排序。
PATCH /api/admin/products/{id}/availability 接收 JSON {"frozen":true} 或 {"frozen":false}。通过商家登录接口获取会话 Cookie。成功返回 200 及 {id, frozen}。会话失效返回 401，格式错误返回 400，商品不存在返回 404。重复设置同一状态具有相同效果。
库存默认无限，当前以商品冻结状态控制整件商品的可售性。金额以整数分表示。下单开发时须在写入订单的事务内重新读取并锁定商品状态。

## 小程序首页

- `GET /api/home-content` 公开返回 `promotion`、`banners`、`shippingFeeCents`、`freeShippingThresholdCents`。轮播按配置顺序返回，隐藏已停用和目标商品已下架的图片。无已启用图片时小程序使用默认首页图。若宣传栏按钮的目标商品已下架，按钮跳到商品分类页。
- `GET /api/admin/home-content` 需要管理员会话，返回完整配置、`revision` 与当前运费规则。
- `PUT /api/admin/home-content` 需要管理员会话。提交读取到的 `revision`、`promotion`、`banners`。保存后返回完整管理配置。配置已被其他管理员更新时返回 409，格式错误或引用不存在的商品时返回 400。

```json
{
  "revision": 1,
  "promotion": {
    "enabled": true,
    "title": "兔兔的\n日常好物",
    "subtitleMode": "shipping",
    "subtitle": "",
    "buttonLabel": "逛逛店铺",
    "productId": null
  },
  "banners": [
    {"imageUrl": "/uploads/demo-hay.jpg", "alt": "提摩西草饼", "productId": 1, "enabled": true}
  ]
}
```

一组最多保存 8 张图片，图片通过 `POST /api/admin/images` 上传。轮播的 `productId` 可为 null，表示仅展示。宣传栏的 `subtitleMode` 支持 `shipping`（按运费规则显示）、`custom`（使用 `subtitle`）、`hidden`（隐藏说明）。标题可输入两行，按钮文字留空可隐藏按钮。公开轮播只包含 `imageUrl`、`alt`、`productId`，由小程序生成商品详情路径。
