"""Render the static site into _site/ (deployed to GitHub Pages)."""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path
from xml.sax.saxutils import escape as xml_escape

from jinja2 import Environment, FileSystemLoader, select_autoescape
from markupsafe import Markup, escape

from .config import OUTPUT_DIR, SITE_SRC_DIR, SiteConfig, load_site
from .models import Article
from .store import Store
from .supabase_read import load_user_threads, load_view_stats, supabase_settings

log = logging.getLogger(__name__)


_INLINE = [
    (re.compile(r"\*\*(.+?)\*\*"), r"<strong>\1</strong>"),
    (re.compile(r"(?<!\*)\*([^*\n]+?)\*(?!\*)"), r"<em>\1</em>"),
]
_LINK = re.compile(r"\[([^\]]+)\]\(((?:https?://|/)[^)\s]+)\)")
_IMG = re.compile(r"^!\[([^\]]*)\]\(((?:https?://|/)[^)\s]+)\)$")
_ESCAPED = re.compile(r"\\([\\*\[\]|#>•.-])")  # the admin editor writes \* for a literal *
_HIDDEN = re.compile("[\ue000-\ue07f\ue0ff]")


def _hide(text: str) -> str:
    """Escaped characters -> private-use stand-ins, so the markup patterns below cannot see them."""
    return _ESCAPED.sub(lambda m: "\ue0ff" if m.group(1) == "•" else chr(0xE000 + ord(m.group(1))), text)


def _unhide(html: str) -> str:
    return _HIDDEN.sub(lambda m: "•" if m.group(0) == "\ue0ff" else str(escape(chr(ord(m.group(0)) - 0xE000))), html)


def _inline(text: str) -> str:
    out = str(escape(_hide(text)))
    out = _LINK.sub(lambda m: f'<a href="{m.group(2)}" rel="noopener" target="_blank">{m.group(1)}</a>', out)
    for rx, rep in _INLINE:
        out = rx.sub(rep, out)
    return _unhide(out).replace("\u200b", "")


def _table(lines: list[str]) -> str:
    """| a | b | rows with a | --- | line second; the first row is the header."""
    rows = [[c.strip() for c in _hide(ln.strip())[1:-1].split("|")] for ln in lines]
    head = "".join(f"<th>{_inline(c)}</th>" for c in rows[0])
    body = "".join("<tr>" + "".join(f"<td>{_inline(c)}</td>" for c in r) + "</tr>" for r in rows[2:])
    return f'<div class="table-wrap"><table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div>'


def rich_text(block: str) -> Markup:
    """One body block -> HTML. Plain paragraphs stay plain; the owner can add ## headings, > quotes, - and 1. lists,
    | tables |, ![caption](url) images, **bold**, *italic* and [text](url) links. Everything is escaped first.
    The admin editor (tools/editor/format.js) writes these blocks; keep the two in step."""
    b = (block or "").strip()
    lines = b.split("\n")
    if b.startswith("### "):
        return Markup(f"<h3>{_inline(b[4:])}</h3>")
    if b.startswith("## "):
        return Markup(f"<h2>{_inline(b[3:])}</h2>")
    m = _IMG.match(b)
    if m:
        cap = f"<figcaption>{escape(m.group(1))}</figcaption>" if m.group(1) else ""
        return Markup(f'<figure><img src="{escape(m.group(2))}" alt="{escape(m.group(1))}" loading="lazy">{cap}</figure>')
    if len(lines) > 1 and re.fullmatch(r"\|(\s*:?-{3,}:?\s*\|)+", lines[1].strip()) and all(
            re.fullmatch(r"\s*\|.*\|\s*", ln) for ln in lines):
        return Markup(_table(lines))
    if all(ln.startswith("> ") for ln in lines):
        return Markup("<blockquote>" + "<br>".join(_inline(ln[2:]) for ln in lines) + "</blockquote>")
    if all(re.match(r"[-•] ", ln) for ln in lines):
        return Markup("<ul>" + "".join(f"<li>{_inline(ln[2:])}</li>" for ln in lines) + "</ul>")
    if len(lines) > 1 and all(re.match(r"\d+\. ", ln) for ln in lines):
        first = int(lines[0].split(".")[0])
        start = f' start="{first}"' if first != 1 else ""
        return Markup(f"<ol{start}>" + "".join(f"<li>{_inline(ln.split('. ', 1)[1])}</li>" for ln in lines) + "</ol>")
    return Markup("<p>" + "<br>".join(_inline(ln) for ln in lines) + "</p>")


# Crawlers that only cost bandwidth and send no readers (SEO-tool and bulk-scraper bots). Search engines,
# AI search bots (OAI-SearchBot, Claude-SearchBot, PerplexityBot) and link-preview bots stay allowed.
# robots.txt only stops polite bots; the rest needs Cloudflare rules.
BLOCKED_BOTS = ("AhrefsBot", "SemrushBot", "MJ12bot", "DotBot", "Bytespider", "CCBot", "BLEXBot", "DataForSeoBot", "serpstatbot", "ZoominfoBot")
TAG_MIN_ARTICLES = 4   # a tag gets its own hub page once this many articles carry it
TAG_MAX_PAGES = 120    # ...and only the most used ones (Cloudflare Pages file limit)
TAG_PAGE_ITEMS = 60


def is_thin(a: Article) -> bool:
    """Machine-translated snippets and stubs: kept for readers, kept out of the search index and sitemap."""
    return a.rewriter == "free-translate" or sum(len(p) for p in a.body) < 200


def tag_slug(tag: str) -> str:
    from .models import url_words

    return url_words(tag)


def pick_tag_hubs(articles: list[Article]) -> dict[str, tuple[str, list[Article]]]:
    """tag -> (slug, articles newest first) for the most used tags; indexable articles only."""
    by_tag: dict[str, list[Article]] = {}
    for a in articles:
        if is_thin(a):
            continue
        for t in a.tags:
            by_tag.setdefault(t, []).append(a)
    ranked = sorted(by_tag.items(), key=lambda kv: -len(kv[1]))
    hubs: dict[str, tuple[str, list[Article]]] = {}
    used: set[str] = set()
    for tag, items in ranked:
        slug = tag_slug(tag)
        if len(items) < TAG_MIN_ARTICLES or not slug or slug in used or len(hubs) >= TAG_MAX_PAGES:
            continue
        used.add(slug)
        hubs[tag] = (slug, items)
    return hubs


def related_for(a: Article, by_tag: dict[str, list[Article]], by_board: list[Article], n: int = 6) -> list[Article]:
    """Same-topic reading first (shared tags, across boards), then the rest of the board."""
    score: dict[str, int] = {}
    pool: dict[str, Article] = {}
    for t in a.tags:
        for r in by_tag.get(t, []):
            if r.key != a.key:
                score[r.key] = score.get(r.key, 0) + 1
                pool[r.key] = r
    ranked = sorted(pool.values(), key=lambda r: (score[r.key], r.created), reverse=True)[:n]
    seen = {r.key for r in ranked} | {a.key}
    for r in by_board:
        if len(ranked) >= n:
            break
        if r.key not in seen:
            ranked.append(r)
            seen.add(r.key)
    return ranked


def _env() -> Environment:
    env = Environment(
        loader=FileSystemLoader(SITE_SRC_DIR / "templates"),
        autoescape=select_autoescape(["html", "xml"]),
        trim_blocks=True,
        lstrip_blocks=True,
    )
    env.filters["date_cn"] = lambda iso: iso[:10] if iso else ""
    # RSS summaries (tweets especially) carry bare t.co links that read as noise in a dek
    env.filters["nourl"] = lambda text: re.sub(r"\s*https?://\S+", "", text or "").strip(" —-")
    env.filters["rich"] = rich_text
    env.filters["datetime_cn"] = lambda iso: iso[:16].replace("T", " ") if iso else ""
    # JSON-LD inside <script>: must not be HTML-escaped, but must not be able to close the tag
    env.filters["tojson_safe"] = lambda obj: Markup(
        json.dumps(obj, ensure_ascii=False).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
    )
    return env


def _write(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def _paginate(items: list, per_page: int) -> list[list]:
    pages = [items[i : i + per_page] for i in range(0, len(items), per_page)]
    return pages or [[]]



def _ga_id(site) -> str:
    """GA4 measurement id for the templates; anything that is not G-XXXXXXXX is ignored."""
    gid = (os.environ.get("GA_MEASUREMENT_ID") or site.ga_measurement_id or "").strip()
    return gid if re.fullmatch(r"G-[A-Z0-9]{6,12}", gid) else ""


def _gtm_id(site) -> str:
    gid = (os.environ.get("GTM_ID") or site.gtm_id or "").strip()
    return gid if re.fullmatch(r"GTM-[A-Z0-9]{4,10}", gid) else ""


def _ads(site) -> dict:
    """Ad settings for the templates. Only a well-formed publisher id turns ads on, and only
    all-digit slot ids are used, so a typo can never inject markup."""
    client = (os.environ.get("ADSENSE_CLIENT") or site.adsense_client or "").strip()
    if not re.fullmatch(r"ca-pub-\d{10,20}", client):
        return {"client": "", "slots": {}}
    slots = {k: str(v) for k, v in (site.ad_slots or {}).items() if re.fullmatch(r"\d{6,20}", str(v or ""))}
    return {"client": client, "slots": slots}


def _latest(articles: list[Article], skip: set[str], n: int = 6) -> list[Article]:
    """Newest posts not already on the front page; fills the left column next to the tall right rail."""
    fresh = [a for a in articles if a.key not in skip and a.board not in ("brief", "picks")]
    return sorted(fresh, key=lambda a: a.created, reverse=True)[:n]


HOT_DAYS = 4
HOT_COUNT = 5
REPLY_WEIGHT = 5  # a comment says more than a view
HOT_MIN_SCORE = 30  # a handful of views (mostly the owner's own) is not "hot"; below this the list is plain newest-first


def order_for_board(items: list[Article], stats: dict[str, tuple[int, int]]) -> list[Article]:
    """The most-read pieces of the last four days first (top five), then everything else newest first."""
    since = _days_ago(HOT_DAYS)

    def score(a: Article) -> int:
        views, replies = stats.get(a.thread_key, (0, 0))
        return views + REPLY_WEIGHT * replies

    hot = sorted((a for a in items if a.created >= since and score(a) >= HOT_MIN_SCORE), key=lambda a: (score(a), a.created), reverse=True)[:HOT_COUNT]
    hot_keys = {a.key for a in hot}
    return hot + sorted((a for a in items if a.key not in hot_keys), key=lambda a: a.created, reverse=True)


PAGE_DAYS = 180  # article pages older than this are not built: Cloudflare Pages allows 20,000 files per deploy
PICK_HOURS = 12  # an owner's pick leads the front page only while it is fresh


def _front_page(articles: list[Article], n: int = 7) -> list[Article]:
    """Today's news first: the owner's picks only while fresh (at most two), then finance and US news
    alternating, newest first. Older picks keep their own box in the right rail."""
    picks = [a for a in articles if a.source_id == "editor" and a.created >= _hours_ago(PICK_HOURS)][:2]
    taken = {a.key for a in picks}  # a pick must not come round again in the alternating lists
    finance = [a for a in articles if a.board == "finance" and a.key not in taken]
    news = [a for a in articles if a.board == "news" and a.key not in taken]
    mixed = [a for pair in zip(finance, news) for a in pair]
    mixed += finance[len(news):] + news[len(finance):]
    return (picks + mixed)[:n]


def _hours_ago(hours: int) -> str:
    from datetime import timedelta

    return (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat(timespec="seconds")


def _days_ago(days: int) -> str:
    from datetime import timedelta

    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="seconds")


def board_page_url(board_id: str, page: int) -> str:
    return f"/f/{board_id}/" if page == 1 else f"/f/{board_id}/{page}"  # public URL; the file on disk is {page}.html


def build_site(out: Path = OUTPUT_DIR, store: Store | None = None, user_threads: list[dict] | None = None,
               stats: dict[str, tuple[int, int]] | None = None) -> Path:
    site = load_site()
    store = store or Store()
    articles = store.load_articles()
    cutoff = _days_ago(PAGE_DAYS)
    articles = [a for a in articles if a.created >= cutoff]  # the data/ archive keeps everything; only the site is trimmed
    if user_threads is None:
        user_threads = load_user_threads()
    if stats is None:
        stats = load_view_stats()
    sb_url, sb_key = supabase_settings()
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")

    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    shutil.copytree(SITE_SRC_DIR / "static", out / "static")

    env = _env()
    common = {
        "site": site,
        "boards": site.boards,
        "board_map": site.board_map,
        "now": now,
        "year": now[:4],
        "supabase_on": bool(sb_url and sb_key),
        # Cloudflare Web Analytics site token (public by design); no token, no beacon
        "ads": _ads(site),
        "ga_id": _ga_id(site),
        "gtm_id": _gtm_id(site),
        "analytics_token": re.sub(r"[^0-9a-zA-Z]", "", os.environ.get("CF_ANALYTICS_TOKEN") or site.analytics_token),
    }

    def render(template: str, dest: str, **ctx) -> None:
        _write(out / dest, env.get_template(template).render(**common, **ctx))

    by_board: dict[str, list[Article]] = {b.id: [] for b in site.boards}
    for a in articles:
        by_board.setdefault(a.board, []).append(a)
    # the daily brief and 大佬观点 are dated feeds: always strictly newest first
    by_board = {b: (items if b in ("brief", "picks") else order_for_board(items, stats)) for b, items in by_board.items()}

    # Home page
    headlines = _front_page(articles)
    render(
        "index.html",
        "index.html",
        canonical=site.base_url + "/",
        headlines=headlines,
        latest=_latest(articles, {a.key for a in headlines}),
        by_board={k: v[:12] for k, v in by_board.items()},
        latest_users=user_threads[:60],
    )

    # Board list pages
    for board in site.boards:
        items = by_board.get(board.id, [])
        pages = _paginate(items, site.per_page)
        for n, chunk in enumerate(pages, start=1):
            url = board_page_url(board.id, n)
            render(
                "board.html",
                url.lstrip("/") + ("index.html" if url.endswith("/") else ".html"),
                canonical=site.base_url + url,
                board=board,
                items=chunk,
                page=n,
                pages=len(pages),
                prev_url=board_page_url(board.id, n - 1) if n > 1 else None,
                next_url=board_page_url(board.id, n + 1) if n < len(pages) else None,
                user_threads=[t for t in user_threads if t.get("board") == board.id][:50] if n == 1 else [],
            )

    hubs = pick_tag_hubs(articles)
    tag_index: dict[str, list[Article]] = {}
    for a in articles:
        for t in a.tags:
            tag_index.setdefault(t, []).append(a)

    # Tag hub pages: a crawlable topic index that also keeps readers moving between articles
    for tag, (slug, items) in hubs.items():
        render("tag.html", f"tag/{slug}.html", canonical=f"{site.base_url}/tag/{slug}", tag=tag, items=items[:TAG_PAGE_ITEMS],
               total=len(items))

    # Article pages
    for i, a in enumerate(articles):
        related = related_for(a, tag_index, by_board.get(a.board, []))
        render(
            "article.html",
            f"t/{a.path}.html",
            canonical=f"{site.base_url}/t/{a.path}",
            a=a,
            board=site.board_map.get(a.board),
            related=related,
            noindex=is_thin(a),
            tag_slugs={t: v[0] for t, v in hubs.items()},
        )

    # Old hash-only URLs (/t/2026/11/09/36a249c778) already in Google's index and in shared links.
    # Cloudflare Pages allows only 20,000 files per deployment, so no per-article stub pages: the newest
    # get a real 301 in _redirects (2000 static rules max); older ones are looked up by 404.html in a small
    # per-day map (t-map/YYYY-MM-DD.json) and redirected in the browser.
    moved = [a for a in articles if a.path != a.slug]
    rules = [f"/t/{a.slug} /t/{a.path} 301" for a in moved[:1900]]
    if rules:
        _write(out / "_redirects", "\n".join(rules) + "\n")
    by_day: dict[str, dict[str, str]] = {}
    for a in moved[1900:]:
        by_day.setdefault(a.created[:10], {})[a.key] = a.path
    for day, mapping in by_day.items():
        _write(out / f"t-map/{day}.json", json.dumps(mapping, separators=(",", ":")))

    # Reader threads (static copies for search engines; comments load live)
    for t in user_threads:
        render(
            "user_thread.html",
            f"p/{t['id']}.html",
            canonical=f"{site.base_url}/p/{t['id']}",
            t=t,
            board=site.board_map.get(t.get("board")),
        )

    # App pages (dynamic, rendered in the browser)
    for name in ("thread", "login", "new", "user", "search", "about", "privacy", "404", "admin", "analytics"):
        render(f"{name}.html", f"{name}.html", canonical=f"{site.base_url}/{name}", noindex=name not in ("about", "privacy"))

    _write(
        out / "static/js/config.js",
        "window.TR_CONFIG = "
        + json.dumps(
            {
                "supabaseUrl": sb_url,
                "supabaseAnonKey": sb_key,
                "adminGithub": site.admin_github,
                "repo": "ivywa12345/timelyreach.com",
                "boards": [b.__dict__ for b in site.boards],
            },
            ensure_ascii=False,
        )
        + ";\n",
    )
    _write(out / "search.json", json.dumps(
        [{"t": a.title, "s": a.summary[:80], "u": f"/t/{a.path}", "k": a.slug, "b": a.board, "d": a.created[:10]} for a in articles[:3000]],
        ensure_ascii=False, separators=(",", ":"),
    ))
    _write_seo_files(out, site, articles, user_threads, now, hubs)
    _write(out / "CNAME", site.base_url.split("//", 1)[-1] + "\n")
    _write(out / ".nojekyll", "")
    log.info("built %d articles, %d reader threads into %s", len(articles), len(user_threads), out)
    return out


def _write_seo_files(out: Path, site: SiteConfig, articles: list[Article], user_threads: list[dict], now: str,
                     hubs: dict | None = None) -> None:
    base = site.base_url
    urls: list[tuple[str, str, str]] = [(base + "/", now, "hourly")]
    for b in site.boards:
        urls.append((f"{base}/f/{b.id}/", now, "hourly"))
    for tag, (slug, items) in (hubs or {}).items():
        urls.append((f"{base}/tag/{slug}", items[0].created, "daily"))
    for a in articles:
        if not is_thin(a):
            urls.append((f"{base}/t/{a.path}", a.created, "weekly"))
    for t in user_threads:
        urls.append((f"{base}/p/{t['id']}", t.get("updated_at") or t.get("created_at") or now, "daily"))
    urls.append((f"{base}/about", now, "monthly"))

    lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    for loc, lastmod, freq in urls[:50000]:
        lines.append(f"<url><loc>{xml_escape(loc)}</loc><lastmod>{lastmod[:10]}</lastmod><changefreq>{freq}</changefreq></url>")
    lines.append("</urlset>")
    # Only /api/* may run Pages Functions: everything else is served as free static files. Without this, a
    # root middleware (or a new function) makes every page, image and script count towards 100k requests/day.
    _write(out / "_routes.json", json.dumps({"version": 1, "include": ["/api/*"], "exclude": []}))
    _write(out / "sitemap.xml", "\n".join(lines))

    # Google News sitemap: only articles from the last 2 days
    cutoff = datetime.now(timezone.utc).timestamp() - 2 * 86400
    news = [a for a in articles if not is_thin(a) and datetime.fromisoformat(a.created).timestamp() >= cutoff][:1000]
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">',
    ]
    for a in news:
        lines.append(
            f"<url><loc>{xml_escape(f'{base}/t/{a.path}')}</loc><news:news><news:publication>"
            f"<news:name>{xml_escape(site.short_name)}</news:name><news:language>zh-cn</news:language>"
            f"</news:publication><news:publication_date>{a.created}</news:publication_date>"
            f"<news:title>{xml_escape(a.title)}</news:title></news:news></url>"
        )
    lines.append("</urlset>")
    _write(out / "sitemap-news.xml", "\n".join(lines))

    ads = _ads(site)
    if ads["client"]:  # AdSense requires this file at the site root
        _write(out / "ads.txt", f"google.com, {ads['client'].replace('ca-', '')}, DIRECT, f08c47fec0942fa0\n")
    _write(
        out / "robots.txt",
        "User-agent: *\nAllow: /\nDisallow: /login\nDisallow: /search\nDisallow: /new\nDisallow: /admin\nDisallow: /analytics\nDisallow: /api/\n\n"
        + "".join(f"User-agent: {bot}\n" for bot in BLOCKED_BOTS) + "Disallow: /\n\n"
        f"Sitemap: {base}/sitemap.xml\nSitemap: {base}/sitemap-news.xml\n",
    )

    items = []
    for a in articles[:50]:
        link = f"{base}/t/{a.path}"
        pub = datetime.fromisoformat(a.created).strftime("%a, %d %b %Y %H:%M:%S +0000")
        items.append(
            f"<item><title>{xml_escape(a.title)}</title><link>{link}</link><guid>{link}</guid>"
            f"<pubDate>{pub}</pubDate><description>{xml_escape(a.summary)}</description></item>"
        )
    _write(
        out / "feed.xml",
        '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel>'
        f"<title>{xml_escape(site.name)}</title><link>{base}/</link>"
        f"<description>{xml_escape(site.description)}</description><language>zh-cn</language>"
        + "".join(items)
        + "</channel></rss>",
    )
