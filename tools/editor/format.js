// Editor document (ProseMirror JSON) <-> the body blocks stored in the article JSON.
// The other half is rich_text() in pipeline/timelyreach/build.py: whatever is written here must render
// there to the same thing the editor shows.
const ZW = "\u200b"; // keeps neighbouring ** and * markers apart

const escText = (t) => t.replace(/\u200b/g, "").replace(/[\\*[\]|]/g, "\\$&");
const escUrl = (u) => u.replace(/[()*\s\\|]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
const has = (n, m) => (n.marks || []).find((x) => x.type === m);

function styled(nodes, plain) {
  const runs = [];
  for (const n of nodes) {
    const text = n.type === "hardBreak" ? "\n" : n.text || "";
    const b = !plain && !!has(n, "bold"), i = !!has(n, "italic");
    const last = runs[runs.length - 1];
    if (last && ((last.b === b && last.i === i) || !text.trim())) last.text += text;
    else runs.push({ text, b, i });
  }
  let out = "";
  for (const r of runs) {
    // markers cannot span lines and must hug the text
    out += r.text.split("\n").map((line) => {
      const [, pre, mid, post] = /^(\s*)([\s\S]*?)(\s*)$/.exec(line);
      if (!mid) return line;
      let t = escText(mid);
      if (r.i) t = `${ZW}*${t}*${ZW}`;
      if (r.b) t = `${ZW}**${t}**${ZW}`;
      return pre + t + post;
    }).join("\n");
  }
  return out;
}

function inline(nodes, plain) {
  const groups = [];
  for (const n of nodes || []) {
    const l = has(n, "link"), href = l ? l.attrs.href : "";
    const last = groups[groups.length - 1];
    if (last && last.href === href) last.nodes.push(n);
    else groups.push({ href, nodes: [n] });
  }
  return groups.map((g) => {
    const t = styled(g.nodes, plain);
    return g.href && t.trim() && /^(https?:\/\/|\/)/.test(g.href) ? `[${t.replace(/\n/g, " ")}](${escUrl(g.href)})` : t;
  }).join("");
}

const oneLine = (s) => s.replace(/\s*\n\s*/g, " ").trim();
const lines = (s) => s.split("\n").map((l) => l.trim()).filter(Boolean);
const childText = (n, plain) => (n.content || []).map((c) => inline(c.content, plain)).join("\n");

function table(node) {
  const grid = [];
  (node.content || []).forEach((row, r) => {
    grid[r] = grid[r] || [];
    let c = 0;
    for (const cell of row.content || []) {
      while (grid[r][c] !== undefined) c++;
      const { colspan = 1, rowspan = 1 } = cell.attrs || {};
      for (let y = 0; y < rowspan; y++) for (let x = 0; x < colspan; x++) {
        grid[r + y] = grid[r + y] || [];
        grid[r + y][c + x] = y || x ? "" : oneLine(childText(cell, cell.type === "tableHeader"));
      }
      c += colspan;
    }
  });
  const width = Math.max(0, ...grid.map((r) => r.length));
  const row = (cells) => "| " + Array.from({ length: width }, (_, i) => cells[i] || "").join(" | ") + " |";
  if (!grid.some((r) => r.some(Boolean))) return "";
  return [row(grid[0]), "|" + " --- |".repeat(width), ...grid.slice(1).map(row)].join("\n");
}

function block(n) {
  switch (n.type) {
    case "heading": {
      const t = oneLine(inline(n.content, true));
      return t && (n.attrs.level === 2 ? "## " : "### ") + t;
    }
    case "blockquote": return lines(childText(n)).map((l) => "> " + l).join("\n");
    case "bulletList": return n.content.map((li) => oneLine(childText(li))).filter(Boolean).map((t) => "- " + t).join("\n");
    case "orderedList": return n.content.map((li) => oneLine(childText(li))).filter(Boolean).map((t, i) => `${(n.attrs.start || 1) + i}. ${t}`).join("\n");
    case "table": return table(n);
    case "figure": return `![${oneLine((n.content || []).map((c) => c.text || " ").join("")).replace(/[[\]]/g, "")}](${escUrl(n.attrs.src)})`;
    default: {
      const t = lines(inline(n.content)).join("\n");
      if (/^\d+\. .*(\n\d+\. .*)+$/.test(t)) return t.replace(/^(\d+)\./, "$1\\.");
      return /^(#{2,3} |> |[-•] )/.test(t) ? "\\" + t : t; // typed literally, not meant as formatting
    }
  }
}

export const toBlocks = (doc) => (doc.content || []).map(block).filter(Boolean);

// ---- plain-text paste: tab-separated cells (Excel) and Markdown (AI assistants) -> HTML ----
const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const mdInline = (t) => esc(t)
  .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
  .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
  .replace(/(^|[^*])\*([^*\s][^*\n]*?)\*(?!\*)/g, "$1<em>$2</em>");
const htmlTable = (rows) => "<table>" + rows.map((r, i) => "<tr>" + r.map((c) => (i ? `<td>${mdInline(c.trim())}</td>` : `<th>${mdInline(c.trim())}</th>`)).join("") + "</tr>").join("") + "</table>";

export function plainToHtml(text) {
  const out = [];
  for (const chunk of text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/)) {
    let ls = chunk.split("\n").filter((l) => l.trim());
    // a heading is often followed directly by its text
    while (ls.length && /^#{1,6} /.test(ls[0])) {
      const m = /^(#+) (.*)$/.exec(ls.shift().trim()), h = m[1].length < 3 ? "h2" : "h3";
      out.push(`<${h}>${mdInline(m[2])}</${h}>`);
    }
    if (!ls.length || (ls.length === 1 && /^\s*([-*_])\1{2,}\s*$/.test(ls[0]))) continue;
    const every = (rx) => ls.every((l) => rx.test(l));
    const items = (rx) => ls.map((l) => `<li>${mdInline(l.replace(rx, ""))}</li>`).join("");
    if (ls.length > 1 && every(/\t/)) out.push(htmlTable(ls.map((l) => l.split("\t"))));
    else if (ls.length > 1 && every(/^\s*\|.*\|\s*$/)) out.push(htmlTable(ls.filter((l) => !/^[\s|:-]+$/.test(l)).map((l) => l.trim().slice(1, -1).split("|"))));
    else if (every(/^\s*[-•*] /)) out.push(`<ul>${items(/^\s*[-•*] /)}</ul>`);
    else if (ls.length > 1 && every(/^\s*\d+[.)] /)) out.push(`<ol>${items(/^\s*\d+[.)] /)}</ol>`);
    else if (every(/^> ?/)) out.push(`<blockquote>${ls.map((l) => `<p>${mdInline(l.replace(/^> ?/, ""))}</p>`).join("")}</blockquote>`);
    else out.push(`<p>${ls.map(mdInline).join("<br>")}</p>`);
  }
  return out.join("");
}
