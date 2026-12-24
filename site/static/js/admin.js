/* 站长后台：把文章交给本站的 /api/post，由服务器写进仓库的 inbox/。 */
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var postForm = $("post-form"), sb = window.TR_SB, editor;
  try { localStorage.removeItem("tr_admin_pw"); } catch (e) {} // 旧的后台密码不再使用

  // 带上当前登录身份请求本站接口；是不是站长由服务器判断。
  function api(path, body) {
    return sb.auth.getSession().then(function (r) {
      var s = r.data.session;
      return fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + (s ? s.access_token : "") },
        body: JSON.stringify(body)
      });
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (r.ok) return d;
        var err = new Error(r.status === 404 || r.status === 405 ? "接口还没部署上（" + r.status + "），请稍后再试" : d.error || ("服务器返回 " + r.status));
        err.status = r.status;
        if (r.status === 401 || r.status === 403) gate(err.message + "（草稿还在）");
        throw err;
      });
    });
  }

  function gate(text, noLogin) { // 显示登录提示，藏起编辑器
    if (saveTimer) writeDraft();
    $("gate").hidden = false; postForm.hidden = true;
    $("gate-msg").textContent = text;
    $("gate-google").hidden = $("gate-other").hidden = !!noLogin;
  }
  function open() { $("gate").hidden = true; postForm.hidden = false; grow(); }

  function enter() {
    if (!sb) { gate("登录功能没有加载出来，请刷新页面。", true); return; }
    sb.auth.getSession().then(function (r) {
      var s = r.data.session;
      if (!s) { gate("请先登录站长账号。"); return; }
      return api("/api/post", { check: true, title: "x", body: ["x"] }).then(open, function (err) {
        if (err.status === 403) gate("现在登录的是 " + (s.user.email || "另一个账号") + "，不是站长账号，请换站长账号登录。");
        else if (err.status === 401) gate("登录已过期，请重新登录。");
        else gate(err.message + "。请稍后刷新页面再试。", true);
      });
    }).catch(function () { gate("检查登录状态失败，请刷新页面。", true); });
  }
  $("gate-google").addEventListener("click", function () {
    sb.auth.signInWithOAuth({ provider: "google", options: { redirectTo: location.origin + "/admin", queryParams: { prompt: "select_account" } } });
  });
  // 用别的账号登录着时，/login 会直接跳回来，所以先退出
  $("gate-other").addEventListener("click", function (e) {
    e.preventDefault();
    sb.auth.signOut({ scope: "local" }).then(function () { location.href = "/login?next=/admin"; });
  });
  $("sign-out").addEventListener("click", function (e) {
    e.preventDefault();
    sb.auth.signOut({ scope: "local" }).then(function () { location.reload(); });
  });

  /* ---------- 编辑器（所见即所得，源码在 tools/editor/） ---------- */
  var DRAFT = "tr_admin_draft", FIELDS = ["board", "title", "summary", "source_name", "source_url", "tags"];
  var fileIn = $("img-file"), saveTimer, sending = false;

  function notify(text, bad) { var m = $("post-msg"); m.textContent = text; m.className = "form-msg" + (bad ? " err" : ""); }

  function upload(data) { return api("/api/upload", { data: data }).then(function (d) { return d.url; }); }

  function readDraft() { try { return JSON.parse(localStorage.getItem(DRAFT)) || {}; } catch (e) { return {}; } }
  function saveDraft() { clearTimeout(saveTimer); saveTimer = setTimeout(writeDraft, 600); }
  function writeDraft() {
    clearTimeout(saveTimer); saveTimer = 0;
    var d = { doc: editor.json() };
    FIELDS.forEach(function (k) { d[k] = postForm.elements[k].value; });
    try { localStorage.setItem(DRAFT, JSON.stringify(d)); } catch (e) { /* 图片还没传完时可能超出浏览器限额，传完会再存 */ }
  }
  window.addEventListener("pagehide", function () { if (saveTimer) writeDraft(); });
  function grow() { // 标题和导语随内容长高
    [postForm.elements.title, postForm.elements.summary].forEach(function (t) { t.style.height = "auto"; t.style.height = t.scrollHeight + "px"; });
  }
  function clearAll() {
    postForm.reset(); editor.clear(); clearTimeout(saveTimer); saveTimer = 0;
    try { localStorage.removeItem(DRAFT); } catch (e) {}
    grow();
  }

  var draft = readDraft();
  FIELDS.forEach(function (k) { if (draft[k]) postForm.elements[k].value = draft[k]; });
  editor = TREditor.create({ element: $("editor"), toolbar: $("tools"), upload: upload, notify: notify, onChange: saveDraft, content: draft.doc || "" });

  postForm.addEventListener("input", function () { grow(); saveDraft(); });
  window.addEventListener("resize", grow);
  [postForm.elements.title, postForm.elements.summary].forEach(function (t) {
    t.addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.isComposing) e.preventDefault(); });
  });
  $("img-btn").addEventListener("click", function () { fileIn.click(); });
  fileIn.addEventListener("change", function () { editor.addFiles(Array.from(fileIn.files)); fileIn.value = ""; });
  $("draft-clear").addEventListener("click", function (e) { e.preventDefault(); if (confirm("清空标题和正文？")) { clearAll(); notify(""); } });

  postForm.addEventListener("submit", function (e) {
    e.preventDefault();
    if (sending) return;
    var f = postForm.elements, btn = $("post-submit"), line = function (el) { return el.value.replace(/\s+/g, " ").trim(); };
    var source = line(f.source_name);
    sending = btn.disabled = true;
    notify("提交中…");
    editor.blocks().then(function (body) {
      var summary = line(f.summary);
      if (!body.length) throw new Error("正文还是空的");
      // 文章页会省略和导语开头相同的段落，避免悄悄丢掉一段
      if (body.some(function (p) { return p.indexOf(summary.slice(0, 40)) === 0; })) throw new Error("导语和正文某一段的开头一样，发布后那段会被省略，请改一下导语");
      return api("/api/post", {
        title: line(f.title), summary: summary, body: body,
        source_name: source || "站长", source_url: f.source_url.value.trim(), board: f.board.value,
        tags: f.tags.value.split(/[,，]/).map(function (t) { return t.trim(); }).filter(Boolean).slice(0, 4),
        author: source ? "" : "站长"
      });
    }).then(function () {
      clearAll();
      notify("已提交！几分钟后自动发布。");
    }).catch(function (err) {
      notify("失败：" + err.message, true);
    }).then(function () { sending = btn.disabled = false; });
  });

  enter();
})();
