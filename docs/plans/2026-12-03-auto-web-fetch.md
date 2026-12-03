# 公开网页自动读取

ChemClaw 的网页读取继续走 DSH 的 `web_fetch`。公开搜索由现有
`dsh-free-search` 提供。试用后端通过 `ctx.web.registerFetchProvider` 接入，
应用继续使用 `fs-quality-fetch` 作为默认抓取后端。

在测试 profile 的 Cordis patch 中设置以下配置即可试用。已有自定义搜索设置的
profile 保留自己的 `searchProvider` 值。恢复默认抓取时将 `fetchProvider` 改回
`fs-quality-fetch`。

```yaml
- id: web
  config:
    searchProvider: ddg
    fetchProvider: chemclaw-web-fetch
```

后端先进行有时限和正文上限的匿名 HTTP 读取。对于成功返回、正文很短且具有
JavaScript 应用入口的 HTTPS 页面，ChemClaw 桌面版可用临时浏览器读取渲染后的可见文字。
浏览器更忙、读取失败或新内容不足时，保留 HTTP 结果。DSH Web 和浏览器安全模式
使用 HTTP 路径。

隔离窗口只发送只读请求，运行在两席内存分区中。下载、弹窗、登录提示和设备权限
均禁止。窗口销毁后清理缓存、授权和站点存储。HTTPS 接入只连接已经检查的公开地址，
每次跳转和子资源都经过同一边界。公司数据继续走现有连接器。

试用路径需要 DNS 返回真实的公网地址。通过保留地址转接网页的网络环境继续使用
`fs-quality-fetch`。此限制也适用于隔离浏览器。

发布前用同一批中文化工资讯、公告和动态页面对照正文、耗时和模型输入。
在隔离测试 profile 中覆盖普通 HTTP、浏览器渲染、取消、重定向、读取上限和免费搜索。
真实浏览器和真实模型的测量应记录运行平台、页面样本、数据日期和失败原因。

分层处理和临时浏览器方案参考 DS Bot
[`eafb1ca`](https://github.com/Fei-Craft/DS-Bot/commit/eafb1caa20a3861c831c54733ba784d9d2138def)。
