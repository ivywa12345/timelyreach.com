// WYSIWYG body editor for /admin. Built into site/static/js/editor.bundle.js with `npm run build`.
import { Editor, Node, mergeAttributes } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState } from "@tiptap/pm/state";
import { TableKit } from "@tiptap/extension-table";
import { Placeholder } from "@tiptap/extensions";
import { toBlocks, plainToHtml } from "./format.js";

const HOSTED = /^\/static\/uploads\//;
const previews = new Map(); // hosted url -> local data, because a new upload takes a minute or two to go live
const uploaded = new Map(); // pasted src -> hosted url

const Figure = Node.create({
  name: "figure", group: "block", content: "text*", marks: "", draggable: true, isolating: true,
  addAttributes() { return { src: { default: "" } }; },
  parseHTML() {
    const src = (el) => ({ src: el.getAttribute("src") || "" });
    return [
      { tag: "figure", getAttrs: (el) => (el.querySelector("img") ? src(el.querySelector("img")) : false), contentElement: (el) => el.querySelector("figcaption") || document.createElement("p") },
      { tag: "img[src]", getAttrs: src },
    ];
  },
  renderHTML({ HTMLAttributes }) { return ["figure", ["img", mergeAttributes(HTMLAttributes)], ["figcaption", 0]]; },
  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement("figure"), img = document.createElement("img"), cap = document.createElement("figcaption"), del = document.createElement("button");
      del.type = "button"; del.className = "fig-del"; del.textContent = "删除图片"; del.contentEditable = "false";
      del.onclick = () => { const p = getPos(); editor.chain().focus().deleteRange({ from: p, to: p + editor.state.doc.nodeAt(p).nodeSize }).run(); };
      img.contentEditable = "false";
      dom.append(img, del, cap);
      const paint = (n) => {
        const want = previews.get(n.attrs.src) || n.attrs.src;
        if (img.getAttribute("src") !== want) img.src = want;
        dom.classList.toggle("uploading", !HOSTED.test(n.attrs.src));
        cap.classList.toggle("empty", !n.content.size);
      };
      paint(node);
      return {
        dom, contentDOM: cap,
        update(n) { if (n.type.name !== "figure") return false; paint(n); return true; },
        ignoreMutation: (m) => !cap.contains(m.target),
      };
    };
  },
});

function load(src) {
  return new Promise((ok, no) => {
    const img = new Image();
    if (/^https?:/.test(src)) img.crossOrigin = "anonymous";
    img.onload = () => ok(img);
    img.onerror = () => no(new Error("unreadable"));
    img.src = src;
  });
}

// Longest side 2000px. Charts and screenshots stay PNG so that small text remains sharp; photos become JPEG.
async function shrink(src) {
  const img = await load(src);
  const w = img.naturalWidth || 1200, h = img.naturalHeight || 800, k = Math.min(1, 2000 / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
  if (!/^data:image\/(jpeg|webp)/.test(src)) {
    const png = c.toDataURL("image/png");
    if (png.length < 1.5e6) return png;
  }
  return c.toDataURL("image/jpeg", 0.88);
}

const readFile = (f) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(f); });

window.TREditor = {
  create({ element, toolbar, upload, notify, onChange, content }) {
    const failed = new Set();
    let running = null;

    const figures = () => {
      const out = [];
      editor.state.doc.descendants((n, pos) => { if (n.type.name === "figure") out.push({ src: n.attrs.src, pos, size: n.nodeSize }); });
      return out;
    };
    const change = (src, fn) => {
      const tr = editor.state.tr.setMeta("addToHistory", false);
      figures().filter((f) => f.src === src).reverse().forEach((f) => fn(tr, f));
      if (tr.docChanged) editor.view.dispatch(tr);
    };

    // One image at a time: each upload is a commit, and parallel commits to one branch conflict.
    async function uploadAll() {
      for (;;) {
        const next = figures().find((f) => !HOSTED.test(f.src) && !failed.has(f.src));
        if (!next) return;
        const src = next.src;
        if (!uploaded.has(src)) {
          let data;
          try { data = await shrink(src); } catch (e) {
            change(src, (tr, f) => tr.delete(f.pos, f.pos + f.size));
            // still there (e.g. it was the only node)? never loop on it
            failed.add(src);
            notify("有图片带不过来（对方网站或 Word 不允许）。请单独右键“复制图片”再粘贴，或截图粘贴。", true);
            continue;
          }
          notify("图片上传中…");
          try {
            const url = await upload(data);
            previews.set(url, data); uploaded.set(src, url);
            notify("图片已上传。");
          } catch (e) { failed.add(src); notify("图片上传失败：" + e.message + "（点“发布”会重试）", true); continue; }
        }
        change(src, (tr, f) => tr.setNodeAttribute(f.pos, "src", uploaded.get(src)));
      }
    }
    const sync = () => (running = running || uploadAll().finally(() => { running = null; }));

    async function addFiles(files, pos) {
      for (const f of files) {
        const node = { type: "figure", attrs: { src: await readFile(f) } };
        if (pos == null) editor.chain().focus().insertContent([node, { type: "paragraph" }]).run();
        else editor.chain().focus().insertContentAt(pos, node).run();
      }
    }
    const imagesIn = (dt) => Array.from((dt && dt.files) || []).filter((f) => /^image\//.test(f.type));

    const editor = new Editor({
      element, content,
      extensions: [
        StarterKit.configure({
          heading: { levels: [2, 3] }, code: false, codeBlock: false, horizontalRule: false, strike: false, underline: false,
          link: { openOnClick: false, autolink: false, linkOnPaste: true, protocols: ["http", "https"], isAllowedUri: (u) => /^(https?:\/\/|\/)/.test(u || "") },
        }).extend({
          addExtensions() {
            const flat = { blockquote: "paragraph+", listItem: "paragraph+" };
            return this.parent().map((x) => (flat[x.name] ? x.extend({ content: flat[x.name] }) : x));
          },
        }),
        TableKit.configure({ table: { resizable: false } }).extend({
          addExtensions() {
            return this.parent().map((x) => (/^table(Cell|Header)$/.test(x.name) ? x.extend({ content: "paragraph+" }) : x));
          },
        }),
        Figure,
        Placeholder.configure({ placeholder: "从这里开始写。可以直接粘贴文字、表格、图表截图……" }),
      ],
      editorProps: {
        attributes: { class: "post-body", "aria-label": "正文" },
        // The published table always has a header row, so show one here too.
        transformPastedHTML(html) {
          const d = new DOMParser().parseFromString(html, "text/html");
          d.querySelectorAll("h1").forEach((h) => { const n = d.createElement("h2"); n.append(...h.childNodes); h.replaceWith(n); });
          d.querySelectorAll("h4,h5,h6").forEach((h) => { const n = d.createElement("h3"); n.append(...h.childNodes); h.replaceWith(n); });
          // The site has no nested lists: put sub-items right after their parent item.
          for (let l; (l = d.querySelector("li ul, li ol"));) { l.closest("li").after(...l.children); l.remove(); }
          d.querySelectorAll("table").forEach((t) => {
            if (!t.querySelector("th") && t.rows.length) Array.from(t.rows[0].cells).forEach((td) => {
              const th = d.createElement("th");
              for (const a of ["colspan", "rowspan"]) if (td.hasAttribute(a)) th.setAttribute(a, td.getAttribute(a));
              th.append(...td.childNodes); td.replaceWith(th);
            });
          });
          d.querySelectorAll("img").forEach((i) => { if (i.getAttribute("width") === "1" || i.getAttribute("height") === "1") i.remove(); }); // tracking pixels
          return d.body.innerHTML;
        },
        handlePaste(view, e) {
          const dt = e.clipboardData; if (!dt) return false;
          const html = dt.getData("text/html"), text = dt.getData("text/plain"), imgs = imagesIn(dt);
          if (imgs.length) {
            // Excel and Word put a picture of the selection next to the real content: prefer the real content.
            const d = new DOMParser().parseFromString(html, "text/html");
            if (!d.querySelector("table") && !d.body.textContent.trim()) { addFiles(imgs); return true; }
            return false;
          }
          if (!html && text && /\n|\t|^#{1,6} |\*\*/.test(text)) { editor.chain().focus().insertContent(plainToHtml(text)).run(); return true; }
          return false;
        },
        handleDrop(view, e, slice, moved) {
          const imgs = moved ? [] : imagesIn(e.dataTransfer);
          if (!imgs.length) return false;
          const at = view.posAtCoords({ left: e.clientX, top: e.clientY });
          e.preventDefault(); addFiles(imgs, at ? at.pos : null); return true;
        },
      },
      onTransaction: () => setTimeout(paintTools, 0),
      onUpdate: () => { sync(); onChange(); },
    });

    const run = () => editor.chain().focus();
    const acts = {
      p: () => run().clearNodes().run(),
      h2: () => run().toggleHeading({ level: 2 }).run(),
      h3: () => run().toggleHeading({ level: 3 }).run(),
      bold: () => run().toggleBold().run(),
      italic: () => run().toggleItalic().run(),
      quote: () => run().toggleBlockquote().run(),
      list: () => run().toggleBulletList().run(),
      olist: () => run().toggleOrderedList().run(),
      link: () => {
        const u = prompt("链接地址（https://…），留空就是去掉链接", editor.getAttributes("link").href || "");
        if (u === null) return;
        const href = u.trim();
        if (!href) run().extendMarkRange("link").unsetLink().run();
        else if (!/^https?:\/\//.test(href)) notify("链接要以 https:// 开头", true);
        else if (editor.state.selection.empty && !editor.isActive("link")) run().insertContent({ type: "text", text: href, marks: [{ type: "link", attrs: { href } }] }).run();
        else run().extendMarkRange("link").setLink({ href }).run();
      },
      table: () => run().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
      rowadd: () => run().addRowAfter().run(), coladd: () => run().addColumnAfter().run(),
      rowdel: () => run().deleteRow().run(), coldel: () => run().deleteColumn().run(), tabledel: () => run().deleteTable().run(),
      undo: () => run().undo().run(), redo: () => run().redo().run(),
    };
    const on = { h2: ["heading", { level: 2 }], h3: ["heading", { level: 3 }], bold: ["bold"], italic: ["italic"], quote: ["blockquote"], list: ["bulletList"], olist: ["orderedList"], link: ["link"] };
    function paintTools() {
      toolbar.querySelectorAll("[data-act]").forEach((b) => { const k = on[b.dataset.act]; if (k) b.setAttribute("aria-pressed", String(editor.isActive(...k))); });
      toolbar.querySelector("[data-table-tools]").hidden = !editor.isActive("table");
    }
    toolbar.addEventListener("mousedown", (e) => { if (e.target.closest("button")) e.preventDefault(); }); // keep the selection
    toolbar.addEventListener("click", (e) => { const b = e.target.closest("[data-act]"); if (b && acts[b.dataset.act]) acts[b.dataset.act](); });
    paintTools();
    sync();

    return {
      addFiles,
      clear() { // fresh state, so that undo cannot bring back an article that is already published
        editor.view.updateState(EditorState.create({ schema: editor.schema, plugins: editor.state.plugins }));
        paintTools();
      },
      json: () => editor.getJSON(),
      // Waits for uploads; throws when an image could not be stored, so nothing is published half-done.
      async blocks() {
        failed.clear();
        await sync();
        if (figures().some((f) => !HOSTED.test(f.src))) throw new Error("还有图片没上传成功，请重试或删掉那张图");
        return toBlocks(editor.getJSON());
      },
    };
  },
};
