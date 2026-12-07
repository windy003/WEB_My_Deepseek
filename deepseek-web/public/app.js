'use strict';

(() => {
  // ------------------------------------------------------------------
  // 常量 & 状态
  // ------------------------------------------------------------------
  const LS = {
    conversations: 'dsw.conversations.v1',
    active: 'dsw.active.v1',
    model: 'dsw.model.v1',
    sidebar: 'dsw.sidebar.v1',
    webSearch: 'dsw.websearch.v1',
  };
  const MAX_CONTEXT_MESSAGES = 60;

  const $ = (selector, root = document) => root.querySelector(selector);

  const els = {
    sidebar: $('#sidebar'),
    backdrop: $('#backdrop'),
    conversationList: $('#conversationList'),
    newChatBtn: $('#newChatBtn'),
    menuBtn: $('#menuBtn'),
    newChatTopBtn: $('#newChatTopBtn'),
    modelSelect: $('#modelSelect'),
    settingsBtn: $('#settingsBtn'),
    messages: $('#messages'),
    welcome: $('#welcome'),
    input: $('#input'),
    sendBtn: $('#sendBtn'),
    stopBtn: $('#stopBtn'),
    webSearchBtn: $('#webSearchBtn'),
    settingsModal: $('#settingsModal'),
    settingsClose: $('#settingsClose'),
    settingsClear: $('#settingsClear'),
    toast: $('#toast'),
  };

  let conversations = readJSON(LS.conversations, []);
  if (!Array.isArray(conversations)) conversations = [];
  conversations = conversations.filter(
    (c) => c && typeof c.id === 'string' && Array.isArray(c.messages)
  );

  // 每次打开/刷新页面都从空白新对话开始(历史记录仍保留在侧边栏)
  let activeId = null;
  // 联网搜索模式:auto(自动判断) / always(始终联网) / off(不联网)
  let webSearchMode = (() => {
    try {
      const saved = localStorage.getItem(LS.webSearch);
      if (saved === 'auto' || saved === 'always' || saved === 'off') return saved;
      if (saved === '1') return 'auto'; // 旧版本「开启」迁移为自动
      if (saved === '0') return 'off';
    } catch {
      /* 忽略 */
    }
    return 'auto';
  })();
  let streaming = false;
  let controller = null;
  let streamRefs = null;
  let collapsedReasoning = false;
  let renderQueued = false;
  let toastTimer = null;
  // 哪些长提问当前是展开状态(按消息对象记录,重新渲染后仍保持)
  const expandedUserMessages = new WeakSet();

  // ------------------------------------------------------------------
  // 小工具
  // ------------------------------------------------------------------
  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function toast(text) {
    els.toast.textContent = text;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 2400);
  }

  function makeTitle(text) {
    const t = text.replace(/\s+/g, ' ').trim();
    if (!t) return '新对话';
    return t.length > 24 ? t.slice(0, 24) + '…' : t;
  }

  function autoResize() {
    els.input.style.height = 'auto';
    els.input.style.height = Math.min(els.input.scrollHeight, 200) + 'px';
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {
        /* 回退到 execCommand */
      }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      document.execCommand('copy');
    } catch {
      /* 忽略 */
    }
    ta.remove();
  }

  function nearBottom() {
    const el = els.messages;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  }

  // ------------------------------------------------------------------
  // Markdown 渲染(轻量、无依赖、先转义再渲染)
  // ------------------------------------------------------------------
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function inline(raw) {
    let s = escapeHtml(raw);

    // 行内代码先占位,避免被后面的粗体/斜体规则破坏
    const codes = [];
    s = s.replace(/`([^`]+)`/g, (_, code) => {
      codes.push(code);
      return '\u0000' + (codes.length - 1) + '\u0000';
    });

    // 链接(只允许 http/https)
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
      const href = url.replace(/&amp;/g, '&');
      return `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });

    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

    s = s.replace(/\u0000(\d+)\u0000/g, (_, idx) => `<code>${codes[Number(idx)]}</code>`);
    return s;
  }

  function splitTableRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map((cell) => cell.trim());
  }

  function isTableSeparator(line) {
    const cells = splitTableRow(line);
    return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
  }

  function buildTable(headers, rows) {
    const head = headers.map((h) => `<th>${inline(h)}</th>`).join('');
    const body = rows
      .map((row) => {
        const cells = headers
          .map((_, idx) => `<td>${inline(row[idx] || '')}</td>`)
          .join('');
        return `<tr>${cells}</tr>`;
      })
      .join('');
    return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
  }

  function renderTextBlocks(src) {
    const lines = src.replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let listType = null;
    let listItems = [];
    let para = [];

    const flushList = () => {
      if (listType && listItems.length) {
        out.push(
          `<${listType}>${listItems.map((item) => `<li>${item}</li>`).join('')}</${listType}>`
        );
      }
      listType = null;
      listItems = [];
    };
    const flushPara = () => {
      if (para.length) {
        out.push(`<p>${para.join('<br>')}</p>`);
        para = [];
      }
    };
    const flushAll = () => {
      flushPara();
      flushList();
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        flushAll();
        continue;
      }

      // 表格
      if (
        trimmed.includes('|') &&
        i + 1 < lines.length &&
        isTableSeparator(lines[i + 1])
      ) {
        flushAll();
        const headers = splitTableRow(trimmed);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        i--;
        out.push(buildTable(headers, rows));
        continue;
      }

      // 标题
      const heading = trimmed.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        flushAll();
        const level = Math.min(heading[1].length + 1, 6);
        out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
        continue;
      }

      // 分隔线
      if (/^([-*_])(\s*\1){2,}$/.test(trimmed)) {
        flushAll();
        out.push('<hr>');
        continue;
      }

      // 引用
      if (/^>\s?/.test(trimmed)) {
        flushAll();
        const quote = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          quote.push(inline(lines[i].trim().replace(/^>\s?/, '')));
          i++;
        }
        i--;
        out.push(`<blockquote>${quote.join('<br>')}</blockquote>`);
        continue;
      }

      // 列表
      const ul = trimmed.match(/^[-*+]\s+(.*)$/);
      const ol = trimmed.match(/^\d{1,3}[.)]\s+(.*)$/);
      if (ul || ol) {
        flushPara();
        const type = ul ? 'ul' : 'ol';
        if (listType && listType !== type) flushList();
        listType = type;
        listItems.push(inline((ul || ol)[1]));
        continue;
      }

      if (listType) flushList();
      para.push(inline(trimmed));
    }

    flushAll();
    return out.join('');
  }

  function renderMarkdown(text) {
    if (!text) return '';
    const parts = String(text).split(/```/);
    let html = '';
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 1) {
        let code = parts[i];
        let lang = '';
        const nl = code.indexOf('\n');
        if (nl !== -1 && nl < 30) {
          const first = code.slice(0, nl).trim();
          if (first && !/\s/.test(first)) {
            lang = first;
            code = code.slice(nl + 1);
          }
        }
        html +=
          '<div class="code-block"><div class="code-head"><span>' +
          escapeHtml(lang || 'code') +
          '</span><button type="button" class="code-copy">复制</button></div>' +
          '<pre><code>' +
          escapeHtml(code.replace(/\n$/, '')) +
          '</code></pre></div>';
      } else {
        html += renderTextBlocks(parts[i]);
      }
    }
    return html;
  }

  // ------------------------------------------------------------------
  // 对话数据
  // ------------------------------------------------------------------
  function currentConversation() {
    return conversations.find((conv) => conv.id === activeId) || null;
  }

  function ensureConversation() {
    let conv = currentConversation();
    if (!conv) {
      conv = {
        id: uid(),
        title: '新对话',
        messages: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      conversations.unshift(conv);
      activeId = conv.id;
    }
    return conv;
  }

  function persist() {
    try {
      localStorage.setItem(LS.conversations, JSON.stringify(conversations));
      if (activeId) localStorage.setItem(LS.active, activeId);
      else localStorage.removeItem(LS.active);
    } catch {
      toast('保存失败:浏览器存储空间可能已满');
    }
  }

  function renderSidebar() {
    const sorted = conversations.slice().sort((a, b) => b.updatedAt - a.updatedAt);
    els.conversationList.innerHTML = '';

    if (!sorted.length) {
      const empty = document.createElement('div');
      empty.className = 'conv-empty';
      empty.textContent = '暂无对话';
      els.conversationList.appendChild(empty);
      return;
    }

    for (const conv of sorted) {
      const item = document.createElement('div');
      item.className = 'conv-item' + (conv.id === activeId ? ' active' : '');
      item.setAttribute('role', 'button');
      item.tabIndex = 0;

      const title = document.createElement('span');
      title.className = 'conv-title';
      title.textContent = conv.title || '新对话';

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'conv-del';
      del.title = '删除对话';
      del.textContent = '×';

      item.append(title, del);
      item.addEventListener('click', () => selectConversation(conv.id));
      item.addEventListener('keydown', (event) => {
        if (event.target !== item) return; // 焦点在删除按钮等内部元素时不处理
        if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
          event.preventDefault();
          selectConversation(conv.id);
        }
      });
      del.addEventListener('click', (event) => {
        event.stopPropagation();
        deleteConversation(conv.id);
      });
      els.conversationList.appendChild(item);
    }
  }

  function selectConversation(id) {
    if (streaming) {
      toast('正在生成回复,请先停止');
      return;
    }
    activeId = id;
    persist();
    renderSidebar();
    renderMessages();
    closeSidebar();
  }

  function deleteConversation(id) {
    if (streaming) {
      toast('正在生成回复,请先停止');
      return;
    }
    const conv = conversations.find((c) => c.id === id);
    if (!conv) return;
    if (!window.confirm('删除对话“' + (conv.title || '新对话') + '”?')) return;
    conversations = conversations.filter((c) => c.id !== id);
    if (activeId === id) activeId = null;
    persist();
    renderSidebar();
    renderMessages();
  }

  function newConversation() {
    if (streaming) {
      toast('正在生成回复,请先停止');
      return;
    }
    activeId = null;
    persist();
    renderSidebar();
    renderMessages();
    els.input.focus();
    closeSidebar();
  }

  // ------------------------------------------------------------------
  // 消息渲染
  // ------------------------------------------------------------------
  function buildSourcesBlock(sources) {
    const details = document.createElement('details');
    details.className = 'sources';
    details.open = true;

    const summary = document.createElement('summary');
    summary.textContent = '参考来源(' + sources.length + ')';

    const list = document.createElement('ol');
    for (const src of sources) {
      if (!src || !src.url) continue;
      let parsed;
      try {
        parsed = new URL(src.url);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;

      const li = document.createElement('li');
      const link = document.createElement('a');
      link.href = parsed.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = src.title || parsed.hostname;
      li.appendChild(link);

      const site = document.createElement('span');
      site.className = 'src-site';
      site.textContent = parsed.hostname.replace(/^www\./, '');
      li.appendChild(site);

      list.appendChild(li);
    }

    details.append(summary, list);
    return details;
  }

  function renderMessage(msg, idx, conv) {
    const wrap = document.createElement('div');
    wrap.className = 'msg ' + msg.role;
    wrap.dataset.index = String(idx);
    const isLast = conv.messages.length - 1 === idx;
    if (streaming && isLast && msg.role === 'assistant') {
      wrap.classList.add('streaming');
    }

    if (msg.role === 'assistant') {
      const avatar = document.createElement('div');
      avatar.className = 'avatar';
      avatar.textContent = 'D';
      wrap.appendChild(avatar);
    }

    const body = document.createElement('div');
    body.className = 'msg-body';

    if (msg.role === 'assistant') {
      const details = document.createElement('details');
      details.className = 'reasoning';
      details.hidden = !msg.reasoning;
      const summary = document.createElement('summary');
      summary.textContent = '思考过程';
      const reasoningBody = document.createElement('div');
      reasoningBody.className = 'reasoning-body';
      reasoningBody.textContent = msg.reasoning || '';
      details.append(summary, reasoningBody);
      body.appendChild(details);
    }

    const content = document.createElement('div');
    content.className = 'msg-content ' + (msg.role === 'user' ? 'plain' : 'markdown');
    if (msg.role === 'user') {
      content.textContent = msg.content;
    } else {
      content.innerHTML = renderMarkdown(msg.content);
    }
    body.appendChild(content);

    if (msg.role === 'assistant' && Array.isArray(msg.sources) && msg.sources.length) {
      body.appendChild(buildSourcesBlock(msg.sources));
    }

    if (msg.role === 'assistant' && !streaming && msg.content) {
      const actions = document.createElement('div');
      actions.className = 'msg-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'text-btn';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', async () => {
        await copyText(msg.content);
        toast('已复制');
      });
      actions.appendChild(copyBtn);

      if (isLast) {
        const regenBtn = document.createElement('button');
        regenBtn.type = 'button';
        regenBtn.className = 'text-btn';
        regenBtn.textContent = '重新生成';
        regenBtn.addEventListener('click', () => regenerate(conv));
        actions.appendChild(regenBtn);
      }
      body.appendChild(actions);
    }

    if (msg.role === 'user') {
      // 长按提问气泡后显示「复制 / 编辑」
      const actions = document.createElement('div');
      actions.className = 'msg-actions user-actions';
      actions.hidden = true;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'text-btn';
      copyBtn.textContent = '复制';
      copyBtn.title = '复制这条提问';
      copyBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        await copyText(msg.content);
        toast('已复制');
      });
      actions.appendChild(copyBtn);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'text-btn';
      editBtn.textContent = '编辑';
      editBtn.title = '重新编辑这条提问';
      editBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        startEditingUserMessage(conv, idx);
      });
      actions.appendChild(editBtn);
      body.appendChild(actions);

      const showActions = () => {
        els.messages.querySelectorAll('.user-actions').forEach((el) => {
          if (el !== actions) el.hidden = true;
        });
        actions.hidden = false;
      };

      // 长按提问气泡(触屏按住或鼠标按住)显示「复制 / 编辑」
      let pressTimer = null;
      let pressStartX = 0;
      let pressStartY = 0;
      let longPressed = false;

      const cancelPress = () => {
        if (pressTimer !== null) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
      };

      wrap.addEventListener('pointerdown', (event) => {
        if (streaming) return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        if (
          event.target.closest('.msg-editor') ||
          event.target.closest('.text-btn') ||
          wrap.querySelector('.msg-editor')
        ) {
          return;
        }
        longPressed = false;
        pressStartX = event.clientX;
        pressStartY = event.clientY;
        cancelPress();
        pressTimer = setTimeout(() => {
          pressTimer = null;
          longPressed = true;
          if (navigator.vibrate) {
            try {
              navigator.vibrate(12);
            } catch {
              /* 忽略 */
            }
          }
          showActions();
        }, 480);
      });

      wrap.addEventListener('pointermove', (event) => {
        if (pressTimer === null) return;
        if (
          Math.abs(event.clientX - pressStartX) > 10 ||
          Math.abs(event.clientY - pressStartY) > 10
        ) {
          cancelPress();
        }
      });
      wrap.addEventListener('pointerup', cancelPress);
      wrap.addEventListener('pointercancel', cancelPress);
      wrap.addEventListener('pointerleave', cancelPress);
      // 触屏设备:阻止系统长按菜单,统一由上面的长按逻辑处理;
      // 带鼠标的设备保留原生右键菜单(可右键复制)
      if (window.matchMedia('(hover: none)').matches) {
        wrap.addEventListener('contextmenu', (event) => event.preventDefault());
      }

      // 单击长提问:展开 / 折叠;短提问单击不做事
      wrap.addEventListener('click', (event) => {
        if (
          streaming ||
          event.target.closest('.msg-editor') ||
          event.target.closest('.text-btn') ||
          wrap.querySelector('.msg-editor')
        ) {
          return;
        }
        if (longPressed) {
          longPressed = false;
          return;
        }
        actions.hidden = true;
        const contentEl = wrap.querySelector('.msg-content');
        if (!contentEl || !contentEl.classList.contains('clampable')) return;
        const collapsed = contentEl.classList.contains('clamp');
        contentEl.classList.toggle('clamp', !collapsed);
        contentEl.setAttribute('aria-expanded', collapsed ? 'true' : 'false');
        contentEl.title = collapsed ? '点击折叠' : '点击展开';
        if (collapsed) expandedUserMessages.add(msg);
        else expandedUserMessages.delete(msg);
      });
    }

    wrap.appendChild(body);
    return wrap;
  }

  // 把一条历史提问切换为内联编辑状态
  function startEditingUserMessage(conv, idx) {
    if (streaming) {
      toast('正在生成回复,请先停止');
      return;
    }
    const pick = () => els.messages.querySelector('.msg.user[data-index="' + idx + '"]');
    let wrap = pick();
    if (!wrap) return;

    const existing = wrap.querySelector('.msg-editor');
    if (existing) {
      existing.querySelector('textarea').focus();
      return;
    }
    // 其它消息若正在编辑,先恢复原状
    if (els.messages.querySelector('.msg-editor')) {
      renderMessages();
      wrap = pick();
      if (!wrap) return;
    }

    const msg = conv.messages[idx];
    const body = wrap.querySelector('.msg-body');
    const content = body && body.querySelector('.msg-content');
    if (!msg || msg.role !== 'user' || !body || !content) return;

    els.messages.querySelectorAll('.user-actions').forEach((el) => {
      el.hidden = true;
    });
    // 先量一下原气泡内容宽度,让编辑框宽度与之接近
    const contentWidth = content.offsetWidth;
    content.hidden = true;

    const editor = document.createElement('div');
    editor.className = 'msg-editor';

    const ta = document.createElement('textarea');
    ta.className = 'msg-editor-input';
    ta.rows = 1;
    ta.spellcheck = false;
    ta.value = msg.content;
    ta.style.width = Math.max(contentWidth, 220) + 'px';

    const row = document.createElement('div');
    row.className = 'msg-editor-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'text-btn';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      closeEditor();
    });

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'text-btn editor-save';
    saveBtn.textContent = '保存并重新生成';
    saveBtn.title = 'Ctrl+Enter 保存';
    saveBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      saveEdit();
    });

    row.append(cancelBtn, saveBtn);
    editor.append(ta, row);
    body.appendChild(editor);

    const resize = () => {
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight, 320) + 'px';
    };
    ta.addEventListener('input', resize);
    ta.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeEditor();
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key === 'Enter' &&
        !event.isComposing &&
        event.keyCode !== 229
      ) {
        event.preventDefault();
        event.stopPropagation();
        saveEdit();
      }
    });

    // 取消编辑:仅还原这一条,保持当前滚动位置
    function closeEditor() {
      editor.remove();
      content.hidden = false;
      els.messages.querySelectorAll('.user-actions').forEach((el) => {
        el.hidden = true;
      });
    }

    function saveEdit() {
      if (streaming) {
        toast('正在生成回复,请稍候');
        return;
      }
      const text = ta.value.trim();
      if (!text) {
        toast('提问内容不能为空');
        ta.focus();
        return;
      }
      const target = conv.messages[idx];
      if (!target) {
        renderMessages();
        return;
      }
      target.content = text;
      if (idx === 0) conv.title = makeTitle(text);
      // 后续回复基于旧问题,丢弃并重新生成
      conv.messages = conv.messages.slice(0, idx + 1);
      conv.updatedAt = Date.now();
      persist();
      renderSidebar();
      renderMessages();
      generate(conv);
    }

    resize();
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  function renderMessages() {
    const conv = currentConversation();
    const hasMessages = !!(conv && conv.messages.length);
    els.messages.innerHTML = '';
    els.welcome.hidden = hasMessages;
    streamRefs = null;

    if (!hasMessages) return;

    // 按「一轮问答」分组:每条提问开启一个新 turn,
    // 这样提问只会在自己这轮回复的范围内吸顶
    let turn = null;
    conv.messages.forEach((msg, idx) => {
      if (!turn || msg.role === 'user') {
        turn = document.createElement('div');
        turn.className = 'turn';
        els.messages.appendChild(turn);
      }
      turn.appendChild(renderMessage(msg, idx, conv));
    });

    // 长提问:超过一行时默认折叠为一行,点击可展开 / 折叠
    els.messages.querySelectorAll('.msg.user .msg-content').forEach((content) => {
      const wrap = content.closest('.msg');
      const msg = wrap && conv.messages[Number(wrap.dataset.index)];
      if (!msg) return;

      const styles = getComputedStyle(content);
      let lineHeight = parseFloat(styles.lineHeight);
      if (!lineHeight || Number.isNaN(lineHeight)) {
        lineHeight = (parseFloat(styles.fontSize) || 16) * 1.7;
      }
      const isLong = content.scrollHeight > lineHeight + 2;
      if (!isLong) {
        content.classList.remove('clampable', 'clamp');
        content.removeAttribute('aria-expanded');
        content.removeAttribute('title');
        return;
      }

      content.classList.add('clampable');
      const expanded = expandedUserMessages.has(msg);
      content.classList.toggle('clamp', !expanded);
      content.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      content.title = expanded ? '点击折叠' : '点击展开';
    });

    if (streaming) {
      const last = conv.messages[conv.messages.length - 1];
      if (last && last.role === 'assistant') {
        const el = els.messages.querySelector(
          '.msg[data-index="' + (conv.messages.length - 1) + '"]'
        );
        if (el) {
          streamRefs = {
            el,
            content: el.querySelector('.msg-content'),
            reasoning: el.querySelector('.reasoning'),
            reasoningBody: el.querySelector('.reasoning-body'),
          };
          if (!last.content && !last.reasoning) {
            streamRefs.content.innerHTML =
              '<span class="typing"><i></i><i></i><i></i></span>';
          }
        }
      }
    }

    els.messages.scrollTop = els.messages.scrollHeight;
  }

  // ------------------------------------------------------------------
  // 发送 & 流式生成
  // ------------------------------------------------------------------
  function buildApiMessages(conv) {
    let msgs = conv.messages
      .filter(
        (m) =>
          (m.role === 'user' || m.role === 'assistant') &&
          typeof m.content === 'string' &&
          m.content.trim()
      )
      .map((m) => ({ role: m.role, content: m.content }));

    if (msgs.length > MAX_CONTEXT_MESSAGES) {
      msgs = msgs.slice(-MAX_CONTEXT_MESSAGES);
    }
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    while (msgs.length && msgs[msgs.length - 1].role !== 'user') msgs.pop();

    return msgs;
  }

  async function send() {
    if (streaming) {
      toast('正在生成回复,请稍候');
      return;
    }
    const text = els.input.value.trim();
    if (!text) return;

    const conv = ensureConversation();
    const isFirst = conv.messages.length === 0;
    conv.messages.push({ role: 'user', content: text, ts: Date.now() });
    if (isFirst) conv.title = makeTitle(text);
    conv.updatedAt = Date.now();

    els.input.value = '';
    autoResize();
    persist();
    renderSidebar();
    renderMessages();

    await generate(conv);
  }

  function scheduleStreamRender(assistant) {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      if (!streamRefs || !streaming) return;
      const stick = nearBottom();

      if (assistant.reasoning && streamRefs.reasoning) {
        streamRefs.reasoning.hidden = false;
        if (streamRefs.reasoningBody) {
          streamRefs.reasoningBody.textContent = assistant.reasoning;
        }
        if (assistant.content) {
          if (!collapsedReasoning) {
            collapsedReasoning = true;
            streamRefs.reasoning.open = false;
          }
        } else {
          streamRefs.reasoning.open = true;
        }
      }

      if (assistant.content) {
        streamRefs.content.innerHTML = renderMarkdown(assistant.content);
      } else if (!assistant.reasoning) {
        streamRefs.content.innerHTML =
          '<span class="typing"><i></i><i></i><i></i></span>';
      }

      if (stick) els.messages.scrollTop = els.messages.scrollHeight;
    });
  }

  async function generate(conv) {
    if (streaming) return;

    const assistant = {
      role: 'assistant',
      content: '',
      reasoning: '',
      ts: Date.now(),
    };
    const apiMessages = buildApiMessages(conv);
    if (!apiMessages.length) return;

    const model = els.modelSelect.value || 'deepseek-chat';

    streaming = true;
    collapsedReasoning = false;
    setStreamingUI(true);
    conv.messages.push(assistant);
    renderMessages();

    let failed = false;

    try {
      controller = new AbortController();
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: apiMessages,
          web_search: webSearchMode !== 'off',
          search_auto: webSearchMode === 'auto',
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        let message = '请求失败(HTTP ' + res.status + ')';
        try {
          const data = await res.json();
          if (data && data.error && data.error.message) message = data.error.message;
        } catch {
          /* 忽略 */
        }
        throw new Error(message);
      }

      if (!res.body) throw new Error('当前浏览器不支持流式读取');

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let nl;
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const rawLine = buffer.slice(0, nl).replace(/\r$/, '');
          buffer = buffer.slice(nl + 1);
          const line = rawLine.trim();
          if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;

          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          let json;
          try {
            json = JSON.parse(payload);
          } catch {
            continue;
          }
          if (json.dsw_search) {
            const meta = json.dsw_search;
            if (Array.isArray(meta.sources) && meta.sources.length) {
              assistant.sources = meta.sources;
            }
            if (meta.error) toast(meta.error);
            // 来源一到就显示出来
            if (assistant.sources) renderMessages();
            continue;
          }

          if (json.error) {
            throw new Error(json.error.message || 'API 返回错误');
          }

          const choice = json.choices && json.choices[0];
          const delta = choice && choice.delta;
          if (!delta) continue;

          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            assistant.reasoning += delta.reasoning_content;
          }
          if (typeof delta.content === 'string' && delta.content) {
            assistant.content += delta.content;
          }
          scheduleStreamRender(assistant);
        }
      }

      if (!assistant.content && !assistant.reasoning) {
        assistant.content = '(模型没有返回内容,请重试)';
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (!assistant.content && !assistant.reasoning) {
          assistant.content = '(已停止生成)';
        }
      } else {
        failed = true;
        const message = err && err.message ? err.message : String(err);
        if (assistant.content) {
          assistant.content += '\n\n> ⚠️ ' + message;
        } else {
          assistant.content = '⚠️ ' + message;
        }
      }
    } finally {
      controller = null;
      streaming = false;
      streamRefs = null;
      conv.updatedAt = Date.now();
      persist();
      setStreamingUI(false);
      renderMessages();
      renderSidebar();
      if (failed) toast('请求失败');
    }
  }

  function regenerate(conv) {
    if (streaming) return;
    let lastUser = -1;
    for (let i = conv.messages.length - 1; i >= 0; i--) {
      if (conv.messages[i].role === 'user') {
        lastUser = i;
        break;
      }
    }
    if (lastUser === -1) return;
    conv.messages = conv.messages.slice(0, lastUser + 1);
    persist();
    renderMessages();
    generate(conv);
  }

  function setStreamingUI(on) {
    els.sendBtn.hidden = on;
    els.stopBtn.hidden = !on;
    els.input.placeholder = on
      ? '正在生成回复…'
      : '给 DeepSeek 发消息…(Enter 换行,Ctrl+Enter 发送)';
  }

  // ------------------------------------------------------------------
  // 设置 / 菜单 / 输入
  // ------------------------------------------------------------------
  els.settingsBtn.addEventListener('click', () => {
    els.settingsModal.hidden = false;
  });

  els.settingsClose.addEventListener('click', () => {
    els.settingsModal.hidden = true;
  });

  els.settingsModal.addEventListener('click', (event) => {
    if (event.target === els.settingsModal) els.settingsModal.hidden = true;
  });

  els.settingsClear.addEventListener('click', () => {
    if (!window.confirm('确定清空全部对话记录吗?此操作不可恢复。')) return;
    if (controller) controller.abort();
    conversations = [];
    activeId = null;
    persist();
    renderSidebar();
    renderMessages();
    els.settingsModal.hidden = true;
    toast('已清空全部对话');
  });

  const desktopQuery = window.matchMedia('(min-width: 861px)');

  function openSidebar() {
    document.body.classList.add('sidebar-open');
    els.backdrop.hidden = false;
  }

  function closeSidebar() {
    document.body.classList.remove('sidebar-open');
    els.backdrop.hidden = true;
  }

  function isSidebarVisible() {
    return desktopQuery.matches
      ? !document.body.classList.contains('sidebar-collapsed')
      : document.body.classList.contains('sidebar-open');
  }

  function conversationItems() {
    return Array.from(els.conversationList.querySelectorAll('.conv-item'));
  }

  // 把键盘高亮移到某个对话条目,并确保它出现在列表可视范围内
  function focusConversationItem(item) {
    if (!item) return;
    els.conversationList.querySelectorAll('.conv-item.kbd-focus').forEach((el) => {
      el.classList.remove('kbd-focus');
    });
    item.classList.add('kbd-focus');
    item.focus({ preventScroll: true });
    item.scrollIntoView({ block: 'nearest' });
  }

  function toggleSidebar() {
    if (desktopQuery.matches) {
      document.body.classList.toggle('sidebar-collapsed');
      try {
        localStorage.setItem(
          LS.sidebar,
          document.body.classList.contains('sidebar-collapsed') ? 'collapsed' : 'expanded'
        );
      } catch {
        /* 忽略 */
      }
      return;
    }
    if (document.body.classList.contains('sidebar-open')) closeSidebar();
    else openSidebar();
  }

  els.menuBtn.addEventListener('click', toggleSidebar);
  els.backdrop.addEventListener('click', closeSidebar);
  els.newChatBtn.addEventListener('click', newConversation);
  els.newChatTopBtn.addEventListener('click', newConversation);

  els.modelSelect.addEventListener('change', () => {
    try {
      localStorage.setItem(LS.model, els.modelSelect.value);
    } catch {
      /* 忽略 */
    }
  });

  const SEARCH_MODE_ORDER = ['auto', 'always', 'off'];
  const SEARCH_MODE_META = {
    auto: {
      icon: '🧠',
      label: '自动联网',
      hint: '自动判断当前问题是否需要联网搜索,点击切换为「始终联网」',
      toast: '联网搜索:自动判断',
    },
    always: {
      icon: '🌐',
      label: '始终联网',
      hint: '每条消息都会先联网搜索,点击切换为「不联网」',
      toast: '联网搜索:始终开启',
    },
    off: {
      icon: '🚫',
      label: '不联网',
      hint: '不进行联网搜索,点击切换为「自动联网」',
      toast: '联网搜索:已关闭',
    },
  };

  function syncWebSearchUI() {
    const meta = SEARCH_MODE_META[webSearchMode];
    const icon = els.webSearchBtn.querySelector('.chip-icon');
    const label = els.webSearchBtn.querySelector('.chip-label');
    if (icon) icon.textContent = meta.icon;
    if (label) label.textContent = meta.label;
    els.webSearchBtn.classList.toggle('on', webSearchMode !== 'off');
    els.webSearchBtn.setAttribute('aria-pressed', webSearchMode !== 'off' ? 'true' : 'false');
    els.webSearchBtn.title = meta.hint;
  }

  els.webSearchBtn.addEventListener('click', () => {
    const next = (SEARCH_MODE_ORDER.indexOf(webSearchMode) + 1) % SEARCH_MODE_ORDER.length;
    webSearchMode = SEARCH_MODE_ORDER[next];
    try {
      localStorage.setItem(LS.webSearch, webSearchMode);
    } catch {
      /* 忽略 */
    }
    syncWebSearchUI();
    toast(SEARCH_MODE_META[webSearchMode].toast);
  });

  els.input.addEventListener('input', autoResize);
  els.input.addEventListener('keydown', (event) => {
    // Enter 默认换行;Ctrl+Enter(或 macOS 的 Cmd+Enter)发送
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      send();
    }
  });
  els.sendBtn.addEventListener('click', send);
  els.stopBtn.addEventListener('click', () => {
    if (controller) controller.abort();
  });

  // 代码块复制(事件委托,流式更新后依然有效)
  els.messages.addEventListener('click', async (event) => {
    const btn = event.target.closest('.code-copy');
    if (!btn) return;
    const block = btn.closest('.code-block');
    const code = block && block.querySelector('code');
    if (!code) return;
    await copyText(code.innerText);
    const old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => {
      btn.textContent = old;
    }, 1200);
  });

  // 点击消息以外的区域时,收起「编辑」入口
  document.addEventListener('click', (event) => {
    if (event.target.closest('.msg.user')) return;
    els.messages.querySelectorAll('.user-actions').forEach((el) => {
      el.hidden = true;
    });
  });

  // Ctrl+B(或 macOS 的 Cmd+B)展开 / 折叠左侧面板;
  // 展开后把焦点放到当前对话,方便直接用 ↑/↓ 选择历史记录
  document.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (event.key !== 'b' && event.key !== 'B') return;
    if (!els.settingsModal.hidden) return;
    event.preventDefault();

    const wasVisible = isSidebarVisible();
    toggleSidebar();
    if (wasVisible) {
      els.input.focus();
      return;
    }
    const target =
      els.conversationList.querySelector('.conv-item.active') || conversationItems()[0];
    if (target) focusConversationItem(target);
    else els.newChatBtn.focus();
  });

  // 侧边栏展开时:↑ / ↓ 在历史对话条目间移动,Enter 打开
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (!isSidebarVisible() || !els.settingsModal.hidden) return;

    // 在输入框里时,方向键仍然用于移动光标
    const target = event.target;
    if (
      target &&
      target.closest &&
      target.closest('input, textarea, select, [contenteditable]')
    ) {
      return;
    }

    const items = conversationItems();
    if (!items.length) return;

    let current = target && target.closest ? target.closest('.conv-item') : null;
    if (!current) current = els.conversationList.querySelector('.conv-item.kbd-focus');
    let idx = current ? items.indexOf(current) : -1;
    if (idx === -1) {
      const activeItem = els.conversationList.querySelector('.conv-item.active');
      if (activeItem) idx = items.indexOf(activeItem);
    }

    const down = event.key === 'ArrowDown';
    let next;
    if (idx === -1) next = down ? 0 : items.length - 1;
    else next = down ? Math.min(idx + 1, items.length - 1) : Math.max(idx - 1, 0);

    event.preventDefault();
    focusConversationItem(items[next]);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!els.settingsModal.hidden) els.settingsModal.hidden = true;
    if (document.body.classList.contains('sidebar-open')) closeSidebar();
  });

  // ------------------------------------------------------------------
  // 初始化
  // ------------------------------------------------------------------
  function init() {
    els.modelSelect.value = localStorage.getItem(LS.model) || 'deepseek-chat';
    syncWebSearchUI();

    if (localStorage.getItem(LS.sidebar) === 'collapsed') {
      document.body.classList.add('sidebar-collapsed');
    }

    renderSidebar();
    renderMessages();
    els.input.focus();
  }

  init();
})();
