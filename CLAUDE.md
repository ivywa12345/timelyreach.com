# TimelyReach 华人时讯 — 项目笔记（新会话先读这里）

## 是什么
面向海外华人的中文财经/新闻站 + 论坛。流水线抓取来源 → 改写成自然中文（Gemini 免费额度）→ 生成帖子和评论 → 静态站，自动部署到 Cloudflare Pages。账号/帖子/评论/浏览数在 Supabase。

## 长期要求（不要违背）
- 署名真实来源媒体，绝不写“文学城”。
- 不使用论坛类来源（一亩三分地、新未名空间、华人网已移除；页面文案也不再提）。
- 浏览数用眼睛图标。品牌 TimelyReach，域名 `www.timelyreach.com`。
- 不造假用户/假互动；不为过 AdSense 审核隐藏来源；不绕过网站的 403 封锁。

## 关键配置
- `pipeline/config/site.yaml`：name、base_url、admin_github=ivywa12345、per_page=40、`ga_measurement_id: G-KTLDSECHMJ`、`gtm_id: GTM-K256QZK2`（GTM 内不要再加同一 G- 的 GA4 配置标签）、`analytics_token` 留空（Pages 自带 Cloudflare 信标，手动加会重复计数）、`adsense_client` 已填（2026-12-28，等 AdSense 审核），`ad_slots` 为空（通过后可用自动广告，或填广告位 ID）。
- 版块：自动 picks/brief/finance/news/china/hot；用户 invest/money/house/career/chat。
- `pipeline/config/sources.yaml`：WSJ 系列、Economist、Bloomberg、ZeroHedge、NYPost、CNBC、MarketWatch、Fed、USCIS、Zaobao(china 版块, RSSHub)；twitter 与 xiaohongshu 停用；wenxuecity-finance 目前被 403。
- Supabase 项目 `oltegpsgghnbyezypmns`，publishable key 公开可见；GitHub Environment 名为 `SUPABASE_URL`。
- Cloudflare：Pages + `functions/api/post.js`（后台发文）、`cf-stats.js`（需 `CF_STATS_TOKEN`，未设）。**不要加 `functions/_middleware.js`**：它会让每个页面/图片请求都计入 Functions 每天 10 万次的免费额度（2026-12-23 用到 75%）。`_routes.json` 限定只有 `/api/*` 走 Functions；裸域名→www 靠 Cloudflare Redirect Rule，`base.html` 里有脚本兜底。

## 排序/首页规则
- 版块：近 4 天最热前 5（HOT_MIN_SCORE=30，简报版块除外），其余按时间倒序。
- 首页：“大佬观点”（board id 仍是 picks，网址 /f/picks/ 不变；内容为对冲基金/名人观点，由其他机器人推 inbox，board 填 picks）里的站长文章只在 12 小时内置顶（最多 2），其后财经/美国新闻交替按最新；下方“最新发布”。
- 周末（周六/日 ≥9:00 ET）自动生成本周回顾，每 ISO 周一篇。

## URL 规则
- 文章公开地址 `/t/YYYY/MM/DD/<英文标题词或拼音>-<key>`（`Article.path`）；`Article.slug`（`日期/key`）只用作存储路径和评论/浏览数的 thread_key，不能改。
- 旧的 `/t/日期/key` 地址：最新 1900 条在 `_redirects` 里 301（Pages 上限 2000 条），更早的由 404.html 查 `t-map/日期.json` 在浏览器里跳转。不要再给每篇旧文章生成跳转小页面——Cloudflare Pages 每次部署最多 20000 个文件，曾因此部署全部失败。文章页只建最近 60 天（`PAGE_DAYS`，站长 2026-12-26 决定；日均超过约 300 篇时仍会逼近上限），更早的存档仍在 data/ 里但不生成页面（旧网址会 404）。

## 管线要点
- `update.py`：inbox → picks → 各来源计划 → 轮询分配 max_new → 简报 → 周报。
- Gemini：lite 优先，brief/weekly/editor 用 flash；失败模型“休息”而非整轮放弃；失败退回免费翻译。
- `inbox/`：JSON 变文章，处理后移至 `inbox/done/`，坏文件到 `inbox/rejected/`。
- 部署前必须测试通过（44 个 pytest）。

## 待办
- Wenxuecity：等用户决定是否改用原始媒体的公开 feed（华尔街见闻、财联社、第一财经等）。
- Search Console 覆盖率报告（noindex / 规范网址问题）待用户提供。
- 设置 `CF_STATS_TOKEN`；AdSense 审核结果与广告位；确认 apex→www 跳转；确认登录页不再跳动。

## inbox 机器人注意
- 文章 key = 原文链接的哈希：同一个链接再推一次会被当作重复直接跳过（并移到 done/）。滚动更新的页面（如 Apollo Daily Spark）每天链接不变，要在 JSON 里加 `"uid": "2026-11-18"` 之类的唯一值才会作为新文章发布。
- “大佬观点”版块严格按发布时间倒序，不做热度置顶。

## 引流与 SEO（2026-12）
- 登录页主入口是“邮箱发登录链接”（无需密码，没账号自动注册）；密码登录折叠在下面。Google 登录已在 `site.yaml` 打开（`google_login: true`），前提是 Supabase 里已启用 Google provider。Supabase 自带邮件限额很低（免费版每小时几封），读者变多后要在 Supabase → Auth → SMTP 配自己的发信服务（如 Resend）。
- 文章页：同标签相关文章（跨版块）、第 3 段后“延伸阅读”、文末“接着看”。标签链接到 `/tag/<拼音或英文>` 主题页（≥4 篇、最多 120 个，每页 60 篇）。
- “薄内容”（`is_thin`：free-translate 机翻摘要，或正文不足 200 字）：页面保留但 noindex,follow，不进 sitemap，不放广告。

## 爬虫与流量质量
- robots.txt：`/login /search /new /admin /analytics /api/` 禁止抓取；`BLOCKED_BOTS`（Ahrefs、Semrush、MJ12、Bytespider、CCBot 等）整站禁止。搜索引擎和 AI 搜索爬虫（Googlebot、Bingbot、OAI-SearchBot、Claude-SearchBot、PerplexityBot）保留。robots.txt 只约束守规矩的爬虫，恶意流量要靠 Cloudflare 规则。
- GA4：`navigator.webdriver` 为真（自动化浏览器）不发 GA/GTM。GA4 里“活跃用户 > 浏览量”多半是绕过本站脚本直接向 Google 发的垃圾事件（测量 ID 公开在页面里），在报告里按“主机名 = www.timelyreach.com”过滤。
- 登录链接不再嵌套 `/login?next=/login?next=…`（`app.js` 的 `loginUrl()`）。

## 后台编辑器（/admin，所见即所得）
- 源码 `tools/editor/`（TipTap），改完要 `cd tools/editor && npm install && npm run build`，并提交生成的 `site/static/js/editor.bundle.js`（CI 不会编译它）。表单、草稿、发布逻辑在 `site/static/js/admin.js`。
- 编辑器把内容存成正文段落标记（`format.js`），网站由 `build.py` 的 `rich_text()` 渲染，两边要一起改。支持：大/小标题、粗斜体、链接、引用、列表、编号、表格（第一行是表头）、图片+说明；`\*` 之类的反斜杠表示原样字符。
- 粘贴的图片自动上传到 `site/static/uploads/`，一次一张（并行提交会冲突）；图没传完或失败时不允许发布。
- 没有后台密码：用站长邮箱账号登录网站（Google 或邮箱链接）后打开 /admin 即可。服务器（`functions/_admin.js`）拿登录 token 向 Supabase 核对，仓库公开，所以只存站长邮箱的 SHA-256；换站长账号就换这个哈希。/analytics 的 Cloudflare 流量也用同一检查。
