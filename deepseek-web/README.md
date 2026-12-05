# DeepSeek Web(自建轻量聊天网页)

因为 DeepSeek 官方网页版有对话限额,这个项目用 **DeepSeek 官方 API** 搭一个属于自己的聊天网页:

- Flask 后端转发请求,**API Key 只保存在服务器**,手机/平板等浏览器接触不到
- 流式输出(逐字显示)、DeepSeek Chat / Reasoner 双模型
- Reasoner 的思考过程(reasoning_content)折叠展示
- 多轮对话、对话列表、本地历史
- 联网搜索三档模式(自动判断 / 始终联网 / 不联网),搜索结果带参考来源
- 点击历史提问可重新编辑并重新生成回答
- Markdown 渲染、表格、代码块一键复制
- 界面跟随系统深色 / 浅色模式,移动端适配
- 局域网多设备访问(手机 / 平板连接同一个 Wi-Fi 即可)

> 说明:这是通过官方 API 的正规用法,按 token 计费,没有网页版的对话次数限制;它不能、也不会去破解网页版接口。

## 目录结构

```
deepseek-web/
├─ server.py          # Flask 后端:静态页面 + 流式转发
├─ public/
│  ├─ index.html
│  ├─ style.css
│  └─ app.js          # 前端逻辑(无任何 CDN 依赖)
├─ requirements.txt
├─ .env.example       # 复制为 .env 后填写
├─ start.bat          # Windows 双击启动(自动建虚拟环境)
└─ README.md
```

## 快速开始(Windows)

### 1. 配置

把 `.env.example` 复制一份并改名为 `.env`:

```ini
DEEPSEEK_API_KEY=sk-你的密钥
PORT=3000
```

- API Key 在 <https://platform.deepseek.com/api_keys> 创建

### 2. 启动

**方式 A(最省事)**:双击 `start.bat`。首次会自动创建 `.venv` 虚拟环境并安装 Flask、requests。

**方式 B(命令行)**:

```powershell
pip install -r requirements.txt
python server.py
```

启动后终端会打印:

```
本机访问:    http://localhost:3000
局域网访问:  http://192.168.x.x:3000
```

### 3. 在手机上使用

1. 手机连接 **同一个 Wi-Fi**
2. 浏览器打开终端里打印的「局域网访问」地址,即可直接使用

## Windows 防火墙

首次启动时可能弹出防火墙提示,请勾选 **专用网络** 并允许。若手机连不上:

- 确认手机和电脑在同一 Wi-Fi
- 检查路由器是否开启了「AP 隔离 / 访客网络隔离」
- 手动放行端口(管理员 PowerShell):

```powershell
netsh advfirewall firewall add rule name="DeepSeek Web 3000" dir=in action=allow protocol=TCP localport=3000 profile=private
```

> 部分路由器会隔离无线设备,如果实在连不上,可临时用手机热点让电脑和手机处于同一网络。

## 常用配置

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | DeepSeek API 密钥(必填) | 无 |
| `PORT` | 监听端口 | `3000` |
| `DEEPSEEK_API_URL` | 上游地址,一般不用改 | `https://api.deepseek.com/chat/completions` |
| `SEARCH_PROVIDER` | 联网搜索服务:`auto` / `bocha` / `tavily` / `ddg` | `auto` |
| `BOCHA_API_KEY` | 博查 Web Search 密钥(可选) | 无 |
| `TAVILY_API_KEY` | Tavily 搜索密钥(可选) | 无 |
| `SEARCH_RESULTS` | 每次搜索取回的结果条数(1–10) | `5` |

联网搜索说明:

- 输入框上方的小胶囊点击可在三档之间切换,状态记在浏览器里:
  - **🧠 自动联网**(默认):模型先判断这条提问是否需要实时信息;需要才搜索,不需要直接回答
  - **🌐 始终联网**:每条消息都先搜索再回答
  - **🚫 不联网**:完全不搜索
- 自动判断会额外调用一次轻量的 `deepseek-chat`(只用少量 token)来决策并改写搜索词;调用失败时回退到关键词规则
- 需要搜索时,服务端先用最后一条提问(或改写后的搜索词)搜索,把结果注入上下文再让模型回答,回答下方会列出参考来源
- `SEARCH_PROVIDER=auto` 时:填了 `BOCHA_API_KEY` 用博查,填了 `TAVILY_API_KEY` 用 Tavily,都没填则用免密钥的 DuckDuckGo
- 搜索 Key 只放在 `.env` 中,浏览器接触不到
- DuckDuckGo 免密钥方案偶尔会被限流,失败时会自动降级为直接回答(会提示)

模型在网页右上角切换:`deepseek-chat`(快)、`deepseek-reasoner`(深度思考,会先输出思考过程)。

## 安全建议

- 网页没有登录验证,同一局域网内打开地址的人都能使用你的 API 额度,请只在可信网络使用
- 不要把端口直接映射到公网
- 若确实需要公网访问,请在前面加 HTTPS 反向代理(Caddy / Nginx)并叠加登录认证
- `.env` 已在 `.gitignore` 中,不要提交或发到群里

## 常见问题

**API 报 401 / Authentication Fails**
- `DEEPSEEK_API_KEY` 错误或已失效,去平台重新创建;注意 `sk-` 前缀和首尾空格

**回答到一半停了 / 很慢**
- 检查 DeepSeek 账户余额;Reasoner 模型思考时间较长属正常
- 长对话会自动只带最近 60 条消息作为上下文

**端口被占用**
- 修改 `.env` 里的 `PORT`,比如 `3001`,然后重启

**手机上复制按钮没反应**
- 局域网 HTTP 不是安全上下文,浏览器不提供 Clipboard API,代码里已回退到 `execCommand`,主流浏览器可用

**数据存在哪**
- 对话记录存在浏览器 localStorage,服务端不落盘;换设备/清浏览器数据不会同步

## 实现简述

```
浏览器 ──POST /api/chat──▶ Flask ──HTTPS 流式──▶ api.deepseek.com
   ◀──SSE 逐字显示──────────┘
```

Flask 使用 `requests` 以 `stream=True` 接收上游 SSE,再用生成器把原始数据块直接 `yield` 给浏览器,因此:

- API Key 不出服务器
- 思考过程和正文都能实时显示
- 断开/点「停止」时,后端生成器被关闭,上游连接随之释放

Flask 自带的开发服务器足够个人/家庭使用;如果多人长期共用,可换用 waitress / gunicorn 等 WSGI 服务器部署。
