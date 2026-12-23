/* 站长后台：把文章交给本站的 /api/post，由服务器写进仓库的 inbox/。 */
(function () {
  var KEY = "tr_admin_pw";
  var $ = function (id) { return document.getElementById(id); };
  var pwForm = $("token-form"), postForm = $("post-form");

  function getPw() { try { return localStorage.getItem(KEY) || ""; } catch (e) { return ""; } }
  function setPw(v) { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY); } catch (e) {} }
  function show() {
    var has = !!getPw();
    pwForm.hidden = has;
    postForm.hidden = !has;
    if (has && editor) grow();
  }

  function send(doc, pw) {
    return fetch("/api/post", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Password": encodeURIComponent(pw) },
      body: JSON.stringify(doc)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (r.status === 404 || r.status === 405) throw new Error("发布接口还没部署上（" + r.status + "），请稍后再试");
        if (!r.ok) throw new Error(d.error || ("服务器返回 " + r.status));
        return d;
      });
    });
  }

  pwForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var pw = pwForm.token.value.trim(), msg = $("token-msg");
    msg.textContent = "验证中…";
    send({ check: true, title: "x", body: ["x"] }, pw).then(function () {
      setPw(pw);
      pwForm.token.value = "";
      msg.textContent = "";
      show();
    }).catch(function (err) { msg.textContent = "失败：" + err.message; });
  });
  $("token-reset").addEventListener("click", function (e) { e.preventDefault(); setPw(""); show(); });

  /* ---------- 编辑器（所见即所得，源码在 tools/editor/） ---------- */
  var DRAFT = "tr_admin_draft", FIELDS = ["board", "title", "summary", "source_name", "source_url", "tags"];
  var fileIn = $("img-file"), saveTimer, sending = false;

  function notify(text, bad) { var m = $("post-msg"); m.textContent = text; m.className = "form-msg" + (bad ? " err" : ""); }

  function upload(data) {
    return fetch("/api/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Password": encodeURIComponent(getPw()) },
      body: JSON.stringify({ data: data })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) throw new Error(d.error || ("服务器返回 " + r.status));
        return d.url;
      });
    });
  }

  function readDraft() { try { return JSON.parse(localStorage.getItem(DRAFT)) || {}; } catch (e) { return {}; } }
  function saveDraft() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      var d = { doc: editor.json() };
      FIELDS.forEach(function (k) { d[k] = postForm.elements[k].value; });
      try { localStorage.setItem(DRAFT, JSON.stringify(d)); } catch (e) { /* 图片还没传完时可能超出浏览器限额，传完会再存 */ }
    }, 600);
  }
  function grow() { // 标题和导语随内容长高
    [postForm.elements.title, postForm.elements.summary].forEach(function (t) { t.style.height = "auto"; t.style.height = t.scrollHeight + "px"; });
  }
  function clearAll() {
    postForm.reset(); editor.clear(); clearTimeout(saveTimer);
    try { localStorage.removeItem(DRAFT); } catch (e) {}
    grow();
  }

  var draft = readDraft();
  FIELDS.forEach(function (k) { if (draft[k]) postForm.elements[k].value = draft[k]; });
  var editor = TREditor.create({ element: $("editor"), toolbar: $("tools"), upload: upload, notify: notify, onChange: saveDraft, content: draft.doc || "" });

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
      return send({
        title: line(f.title), summary: summary, body: body,
        source_name: source || "站长", source_url: f.source_url.value.trim(), board: f.board.value,
        tags: f.tags.value.split(/[,，]/).map(function (t) { return t.trim(); }).filter(Boolean).slice(0, 4),
        author: source ? "" : "站长"
      }, getPw());
    }).then(function () {
      clearAll();
      notify("已提交！几分钟后自动发布。");
    }).catch(function (err) {
      if (/密码/.test(err.message)) { setPw(""); show(); }
      notify("失败：" + err.message, true);
    }).then(function () { sending = btn.disabled = false; });
  });

  show();
  grow();
})();
