from timelyreach.build import rich_text


def test_plain_paragraph_unchanged():
    assert str(rich_text("普通一段")) == "<p>普通一段</p>"


def test_markup_blocks():
    assert str(rich_text("## 标题")) == "<h2>标题</h2>"
    assert "<blockquote>" in str(rich_text("> 引用"))
    assert str(rich_text("- a\n- b")).count("<li>") == 2
    assert '<img src="/static/uploads/x.jpg"' in str(rich_text("![说明](/static/uploads/x.jpg)"))
    assert "<strong>粗</strong>" in str(rich_text("a **粗** b"))


def test_html_is_escaped_and_bad_links_ignored():
    out = str(rich_text("<script>alert(1)</script> [x](javascript:alert(1))"))
    assert "<script>" not in out and "<a " not in out


def test_tidy_blocks_normalises_model_output():
    from timelyreach.rewrite import tidy_blocks

    out = tidy_blocks(["导语", "# 大标题\n正文接在下面", "* 甲\n* 乙", "---", "## 孤零零的标题"])
    assert out == ["导语", "## 大标题", "正文接在下面", "- 甲\n- 乙"]


def test_seo_friendly_article_path_keeps_thread_key():
    from timelyreach.models import Article

    a = Article(key="abc123", board="finance", source_id="x", source_name="x", source_url="", title="美联储降息", summary="",
                body=[], original_title="Fed's Powell Signals Rate Cut", created="2026-11-09T02:50:00+00:00")
    assert a.path == "2026/11/09/feds-powell-signals-rate-cut-abc123"
    assert a.slug == "2026/11/09/abc123" and a.thread_key == "t:2026/11/09/abc123"
    b = Article(key="k1", board="finance", source_id="x", source_name="x", source_url="", title="做空机构Culper：英伟达", summary="",
                body=[], created="2026-11-09T02:50:00+00:00")
    assert b.path == "2026/11/09/zuo-kong-ji-gou-culper-ying-wei-da-k1"


def test_articles_older_than_page_days_are_not_built(tmp_path):
    from datetime import datetime, timedelta, timezone

    from timelyreach import build
    from timelyreach.models import Article
    from timelyreach.store import Store

    store = Store(tmp_path / "data")
    old = (datetime.now(timezone.utc) - timedelta(days=build.PAGE_DAYS + 5)).isoformat(timespec="seconds")
    new = datetime.now(timezone.utc).isoformat(timespec="seconds")
    for key, created in (("oldone", old), ("newone", new)):
        store.save_article(Article(key=key, board="finance", source_id="s", source_name="S", source_url="https://x/" + key,
                                   title="t " + key, summary="s", body=["b"], original_title="title " + key, created=created))
    out = build.build_site(tmp_path / "site", store=store, user_threads=[], stats={})
    pages = [p.name for p in (out / "t").rglob("*.html")]
    assert any("newone" in n for n in pages) and not any("oldone" in n for n in pages)


def test_tags_related_and_thin_pages(tmp_path):
    from datetime import datetime, timezone

    from timelyreach import build
    from timelyreach.models import Article
    from timelyreach.store import Store

    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    store = Store(tmp_path / "data")
    for i in range(5):
        store.save_article(Article(key=f"k{i}", board="finance", source_id="s", source_name="S", source_url=f"https://x/{i}",
                                   title=f"title {i}", summary="s", body=["正文" * 120], original_title=f"Nvidia story {i}",
                                   tags=["Nvidia"], created=now, rewriter="llm"))
    store.save_article(Article(key="thin", board="finance", source_id="s", source_name="S", source_url="https://x/t", title="t",
                               summary="s", body=["short"], original_title="Thin one", tags=["Nvidia"], created=now, rewriter="free-translate"))
    out = build.build_site(tmp_path / "site", store=store, user_threads=[], stats={})
    assert (out / "tag/nvidia.html").exists()
    sitemap = (out / "sitemap.xml").read_text(encoding="utf-8")
    assert "/tag/nvidia" in sitemap and "thin-one" not in sitemap and "nvidia-story-1" in sitemap
    thin = next(p for p in (out / "t").rglob("thin-one-*.html")).read_text(encoding="utf-8")
    assert 'content="noindex,follow"' in thin
    full = next(p for p in (out / "t").rglob("nvidia-story-1-*.html")).read_text(encoding="utf-8")
    assert 'href="/tag/nvidia"' in full and "more-reading" in full


def test_robots_blocks_scrapers_but_not_search_engines(tmp_path):
    from timelyreach import build
    from timelyreach.store import Store

    out = build.build_site(tmp_path / "site", store=Store(tmp_path / "data"), user_threads=[], stats={})
    robots = (out / "robots.txt").read_text(encoding="utf-8")
    assert "Disallow: /search" in robots and "Disallow: /login" in robots
    assert "User-agent: AhrefsBot" in robots and "User-agent: Bytespider" in robots
    for good in ("Googlebot", "Bingbot", "OAI-SearchBot", "Claude-SearchBot", "PerplexityBot"):
        assert f"User-agent: {good}" not in robots


def test_admin_editor_tables_lists_and_escapes():
    table = str(rich_text("| 期限 | IV |\n| --- | --- |\n| 0DTE \\| x | **14%** |"))
    assert "<th>期限</th>" in table and "<td>0DTE | x</td>" in table and "<td><strong>14%</strong></td>" in table
    assert "<script>" not in str(rich_text("| <script> |\n| --- |\n| b |"))
    assert str(rich_text("1. 甲\n2. 乙")) == "<ol><li>甲</li><li>乙</li></ol>"
    assert str(rich_text("1. 单独一行")) == "<p>1. 单独一行</p>"
    assert str(rich_text("5\\*3\\*2 \\[注\\] \\<b>")) == "<p>5*3*2 [注] \\&lt;b&gt;</p>"
    assert str(rich_text("\\## 原样")) == "<p>## 原样</p>"
    assert str(rich_text("\u200b**粗**\u200b\u200b*斜*\u200b")) == "<p><strong>粗</strong><em>斜</em></p>"


def test_only_api_uses_pages_functions(tmp_path):
    import json
    from pathlib import Path

    from timelyreach import build
    from timelyreach.store import Store

    out = build.build_site(tmp_path / "site", store=Store(tmp_path / "data"), user_threads=[], stats={})
    assert json.loads((out / "_routes.json").read_text())["include"] == ["/api/*"]
    functions = Path(build.__file__).resolve().parents[2] / "functions"
    assert functions.is_dir() and not list(functions.rglob("_middleware.js"))
