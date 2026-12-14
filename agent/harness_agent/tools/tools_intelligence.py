"""代码智能工具：提供 LSP 语言服务查询和 MCP 工具搜索能力。

``tool_search`` 的打分方案参考 Qwen Code ``tool-search.ts``（scoreTool）与
Claude Code ``ToolSearchTool.ts``（searchToolsWithKeywords）：双查询模式
（select: 精确选择 / 关键词打分）、``+word`` 必选词预筛、名称部件拆分
（MCP 名 ``server__tool`` 与 CamelCase/下划线）、MCP 工具加权。
"""

from __future__ import annotations

import json
import math
import os
import re
from collections import Counter
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any

from harness_agent.threads.prompting import estimate_tokens_cjk

if TYPE_CHECKING:
    from harness_agent.plugins.runtime import PluginLspManager

_VALID_LSP_ACTIONS = ("definition", "references", "diagnostics", "hover")
_MAX_SEARCH_RESULTS = 20
_MAX_SCHEMA_RESULTS = 5
"""关键词搜索中只有头部强匹配携带完整 input_schema；其余只给名字+描述，
模型需要参数时用 select:<name> 精确查询取回（避免一次搜索烧掉 6k-16k token）。"""

# 停用词：参考 Qwen Code TOOL_SEARCH_STOP_WORDS，过滤噪声词避免淹没打分。
_TOOL_SEARCH_STOP_WORDS = frozenset({
    "a", "an", "the", "of", "for", "to", "on", "in", "with", "and", "or",
    "is", "are", "do", "does", "how", "what", "why", "use", "using",
    "search", "find", "tool",
})

# 打分权重（参考 Qwen scoreTool / Claude searchToolsWithKeywords，权重同源）。
# MCP 工具权重更高：MCP 工具始终是外部注入的候选，发现是模型到达它们的
# 主要途径，值得在排序中上浮。
_SCORE_NAME_EXACT_MCP = 12
_SCORE_NAME_EXACT_BUILTIN = 10
_SCORE_NAME_SUBSTR_MCP = 6
_SCORE_NAME_SUBSTR_BUILTIN = 5
_SCORE_NAME_FULL_FALLBACK = 3
_SCORE_SEARCH_HINT = 4
_SCORE_DESCRIPTION = 2
_CAMEL_SPLIT_RE = re.compile(r"([a-z0-9])([A-Z])")
_ACRONYM_SPLIT_RE = re.compile(r"([A-Z]+)([A-Z][a-z])")
_TOKEN_RUN_RE = re.compile(r"[A-Za-z0-9]+|[\u4e00-\u9fff]+")
_HAS_HAN_RE = re.compile(r"[\u4e00-\u9fff]")

_BM25_K1 = 1.5
_BM25_B = 0.75
_NAME_TOKEN_BOOST = 4.0
DEFAULT_CATALOG_BUDGET_TOKENS = 2_000

# 仅在查询侧做确定性中英关键领域词桥接，让纯中文搜索可命中英文 MCP Schema；
# 仅包含具体领域词，不包含通用停用词，避免跨领域误匹配。
_ZH_QUERY_EXPANSIONS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("数据库", ("sql", "database", "postgres", "mysql", "db")),
    ("表结构", ("schema", "table", "describe", "columns")),
    ("表", ("table", "schema")),
    ("查询", ("query", "select", "search", "list")),
    ("执行", ("execute", "run", "query")),
    ("邮件", ("email", "gmail", "mail", "message")),
    ("收件箱", ("inbox", "email", "gmail", "messages")),
    ("发送", ("send", "post", "create")),
    ("日程", ("calendar", "event", "schedule")),
    ("会议", ("meeting", "event", "calendar")),
    ("空闲", ("free", "slots", "availability")),
    ("时间段", ("slots", "time", "calendar")),
    ("崩溃", ("crash", "error", "sentry", "stacktrace")),
    ("堆栈", ("stacktrace", "trace", "error")),
    ("日志", ("logs", "log", "events", "error")),
    ("文档", ("doc", "document", "page", "notion", "wiki")),
    ("页面", ("page", "pages", "notion")),
    ("条目", ("item", "record", "database")),
    ("容器", ("container", "containers", "docker")),
    ("镜像", ("image", "images", "docker")),
    ("工单", ("ticket", "issue", "jira")),
    ("缺陷", ("bug", "ticket", "issue", "jira")),
    ("评论", ("comment", "reply")),
    ("消息", ("message", "messages", "slack", "chat")),
    ("表情", ("reaction", "emoji")),
    ("代码", ("code", "repo", "repository", "github", "lsp")),
    ("仓库", ("repo", "repository", "github")),
    ("分支", ("branch", "pr", "pull", "request")),
    ("合并", ("merge", "pull", "pr")),
    ("创建", ("create", "new", "add")),
    ("新建", ("create", "new", "add")),
    ("列出", ("list", "get", "show")),
    ("查看", ("get", "list", "inspect", "view", "show")),
    ("网络", ("web", "internet", "online", "url")),
    ("网页", ("web", "fetch", "url", "html")),
    ("智能", ("lsp", "definition", "references", "diagnostics")),
    ("记忆", ("memory", "recall")),
)


def _split_ascii_identifier(run: str) -> list[str]:
    step1 = _CAMEL_SPLIT_RE.sub(r"\1 \2", run)
    step2 = _ACRONYM_SPLIT_RE.sub(r"\1 \2", step1)
    if any("A" <= ch <= "Z" for ch in run):
        step2 = re.sub(r"([A-Za-z])([0-9])", r"\1 \2", step2)
        step2 = re.sub(r"([0-9])([A-Za-z])", r"\1 \2", step2)
    return [part.lower() for part in step2.split() if part]


def tokenize_bilingual(text: str, *, expand_zh_query: bool = False) -> list[str]:
    """中英双语分词：ASCII 拆驼峰与数字边界，汉字产出 unigram + bigram。

    当 ``expand_zh_query=True`` 时，补充确定性中文→英文领域词映射，解决
    纯中文/无空格中英混排搜英文 MCP 工具名和描述时召回率为零的问题。
    """
    tokens: list[str] = []
    han_runs: list[str] = []
    for run in _TOKEN_RUN_RE.findall(text or ""):
        if _HAS_HAN_RE.search(run):
            han_runs.append(run)
            chars = list(run)
            if len(chars) == 1:
                tokens.append(chars[0])
            else:
                for i in range(len(chars) - 1):
                    tokens.append(chars[i] + chars[i + 1])
                if len(chars) <= 6:
                    tokens.append(run)
        else:
            for sub in _split_ascii_identifier(run):
                if sub not in _TOOL_SEARCH_STOP_WORDS:
                    tokens.append(sub)
    if expand_zh_query and han_runs:
        joined_han = " ".join(han_runs)
        seen_exp: set[str] = set()
        for zh_phrase, en_terms in _ZH_QUERY_EXPANSIONS:
            if zh_phrase in joined_han:
                for en in en_terms:
                    if en not in seen_exp:
                        seen_exp.add(en)
                        tokens.append(en)
    return tokens


def _flatten_schema_text(schema: Any, max_chars: int = 1_024) -> str:
    """提取 JSON Schema 的字段名、描述和枚举文本参与工具检索。"""
    if not isinstance(schema, Mapping):
        return ""
    parts: list[str] = []

    def _walk(node: Any, depth: int = 0) -> None:
        if depth > 6 or not isinstance(node, Mapping):
            return
        desc = node.get("description")
        if isinstance(desc, str) and desc:
            parts.append(desc)
        enum = node.get("enum")
        if isinstance(enum, list):
            parts.extend(str(item) for item in enum[:12])
        props = node.get("properties")
        if isinstance(props, Mapping):
            for key, sub in props.items():
                parts.append(str(key))
                _walk(sub, depth + 1)
        items = node.get("items")
        if isinstance(items, Mapping):
            _walk(items, depth + 1)

    _walk(schema)
    return " ".join(parts)[:max_chars]


async def lsp(
    action: str,
    file_path: str,
    line: int | None = None,
    column: int | None = None,
    workspace_root: str = "",
    manager: PluginLspManager | None = None,
) -> dict[str, Any]:
    """通过语言服务协议获取代码智能信息。

    Args:
        action: 操作类型（definition/references/diagnostics/hover）。
        file_path: 目标文件路径（相对于工作区）。
        line: 行号（从 1 开始）。
        column: 列号（从 1 开始）。
        workspace_root: 工作区根目录。

    Returns:
        操作结果字典。
    """
    try:
        # 验证 action 合法性
        if action not in _VALID_LSP_ACTIONS:
            return {"error": f"无效的操作类型: {action}，支持: {', '.join(_VALID_LSP_ACTIONS)}"}

        # 验证目标文件存在
        resolved = Path(workspace_root) / file_path if workspace_root else Path(file_path)
        if not resolved.is_file():
            return {"error": f"文件不存在: {file_path}"}

        if manager is not None:
            return await manager.query(
                action,
                file_path,
                line,
                column,
                workspace_root,
            )

        # 没有 Plugin runtime 时保留旧的显式环境提示。
        lsp_command = os.environ.get("HARNESS_LSP_COMMAND", "")
        if not lsp_command:
            return {
                "action": action,
                "file_path": file_path,
                "results": [],
                "note": "LSP 服务未连接，请配置语言服务器",
            }

        # TODO: 实际 LSP 客户端通信（启动子进程、发送 JSON-RPC 请求）
        return {
            "action": action,
            "file_path": file_path,
            "results": [],
            "note": "LSP 服务未连接，请配置语言服务器",
        }
    except Exception as exc:
        return {"error": str(exc)}


def tool_search(
    query: str,
    available_tools: list[dict[str, Any]] | None = None,
    *,
    limit: int = _MAX_SEARCH_RESULTS,
    offset: int = 0,
    unavailable_servers: Mapping[str, str] | None = None,
    server: str | None = None,
) -> dict[str, Any]:
    """搜索可用的 MCP 外部工具。

    支持三种查询方式（参考 Qwen Code ToolSearch 双模式 + Claude 裸名快路径）：

    - ``select:name1,name2``：按工具名精确选择（逗号分隔，大小写不敏感），不走打分。
    - 裸工具名：与某个工具名完全一致时直接返回（子代理/压缩后模型常直接输名字）。
    - 自由关键词：对名称部件/描述/search_hint 打分排序；``+word`` 前缀标记必选词，
      必选词未全部命中（名称部件/描述/search_hint）的工具被排除。

    Args:
        query: 搜索关键词。
        available_tools: 已注册工具列表，每项含 name、description，可选
            search_hint（提升匹配的策展词，如服务器名）、is_mcp（MCP 工具加权）
            与 input_schema（工具参数 JSON Schema）。
        limit: 关键词搜索单页返回上限（默认 20）。
        offset: 关键词搜索翻页偏移。
        unavailable_servers: 当前不可用的 MCP 服务器，``{服务器名: 状态}``，状态为
            ``failed``（连接失败）或 ``skipped``（缺环境变量被跳过）。这些服务器
            的工具根本不在候选里；搜不到结果时用它提示模型"可能是服务器没连上"，
            而不是让模型误以为世上没有这个工具，并区分两种状态各自的处理办法。
        server: 只在该 MCP 服务器的工具里搜索（不区分大小写，按工具上的真实归属
            匹配，不按名字前缀猜）。没有归属的工具（内置延迟工具）不会匹配。

    Returns:
        搜索成功时返回 ``{"results", "mode", "reveal", ...}``：

        - ``mode``：``"keyword"``（关键词打分）或 ``"select"``（点名取用）。
        - ``reveal``：本次应让模型下一轮可见的工具名。这是搜索模块与
          ``DeferredToolMiddleware`` 之间唯一的约定，"哪些算头部强匹配"的规则
          只在这里决定，中间件只照单执行，不再从 total / input_schema 反推。
        - 关键词模式另带 ``total / hasMore / nextOffset``，且仅排名前
          ``_MAX_SCHEMA_RESULTS`` 的结果携带 input_schema 并进入 ``reveal``。
        - select:/裸名模式的结果全部携带 input_schema 并进入 ``reveal``。

        没有可展示的结果时只返回 ``{"results": [], "note": ...}``。
    """
    unavailable = unavailable_servers or {}
    if not available_tools:
        return {
            "results": [],
            "note": _with_unavailable_servers("无已注册的 MCP 工具", unavailable),
        }

    query = (query or "").strip()
    if not query:
        return {"results": [], "note": "查询不能为空，可尝试工具名或关键词"}

    server = (server or "").strip() or None
    all_tools = available_tools
    if server is not None:
        wanted = server.casefold()
        available_tools = [
            t for t in available_tools if str(t.get("server", "")).casefold() == wanted
        ]
        if not available_tools:
            return {"results": [], "note": _unknown_server_note(server, all_tools, unavailable)}

    # 模式一：select: 精确选择（逗号分隔，大小写不敏感，去重）。
    select_match = re.match(r"^select:(.+)$", query, re.IGNORECASE)
    if select_match:
        by_lower = {str(t.get("name", "")).lower(): t for t in available_tools}
        found: list[dict[str, Any]] = []
        seen: set[str] = set()
        missing: list[str] = []
        for raw in select_match.group(1).split(","):
            name = raw.strip()
            if not name:
                continue
            entry = by_lower.get(name.lower())
            if entry is not None and name.lower() not in seen:
                found.append(entry)
                seen.add(name.lower())
            elif entry is None:
                missing.append(name)
        results = [_result_entry(entry) for entry in found]
        response: dict[str, Any] = {
            "results": results,
            "mode": "select",
            "reveal": [item["name"] for item in results],
        }
        if missing:
            scope = f"（已限定服务器 {server}）" if server else ""
            response["note"] = _with_unavailable_servers(
                f"未找到工具: {', '.join(missing)}{scope}", unavailable
            )
        return response

    # 模式二：裸工具名精确匹配快路径（Claude :194-205）。
    by_lower = {str(t.get("name", "")).lower(): t for t in available_tools}
    exact = by_lower.get(query.lower())
    if exact is not None:
        item = _result_entry(exact)
        return {"results": [item], "mode": "select", "reveal": [item["name"]]}

    # 模式三：双语分词 + BM25 词法检索（含 +word 必选预筛与名称/MCP 加权）。
    raw_terms = _tokenize(query)
    if not raw_terms:
        return {"results": [], "note": _no_match_note(unavailable)}
    required = [t[1:] for t in raw_terms if t.startswith("+") and len(t) > 1]
    optional_raw = " ".join(t for t in raw_terms if not t.startswith("+"))
    query_tokens = tokenize_bilingual(
        " ".join(required) + (" " + optional_raw if optional_raw else ""),
        expand_zh_query=True,
    )
    if not query_tokens:
        query_tokens = [*required, *(t for t in raw_terms if not t.startswith("+"))]
    patterns = _compile_term_patterns(required) if required else {}

    # 为当前候选集构建 BM25 语料统计
    docs: list[dict[str, Any]] = []
    df: Counter[str] = Counter()
    for entry in available_tools:
        name = str(entry.get("name", ""))
        parts = _split_name_parts(name)
        description = str(entry.get("description", ""))
        hint = str(entry.get("search_hint", ""))
        if required and not _matches_required_prepared(
            parts, description.lower(), hint.lower(), required, patterns
        ):
            continue
        server_name = str(entry.get("server", "") or "")
        schema_text = _flatten_schema_text(entry.get("input_schema"))
        doc_tokens = tokenize_bilingual(f"{name} {server_name} {hint} {description} {schema_text}")
        name_tokens = set(tokenize_bilingual(f"{name} {server_name}"))
        tf = Counter(doc_tokens)
        for tok in tf:
            df[tok] += 1
        docs.append({
            "entry": entry,
            "name": name,
            "name_lower": name.lower(),
            "parts": parts,
            "tf": tf,
            "len": len(doc_tokens),
            "name_tokens": name_tokens,
            "is_mcp": bool(entry.get("is_mcp", False)),
        })

    n_docs = len(docs)
    avgdl = (sum(d["len"] for d in docs) / n_docs) if n_docs > 0 else 1.0
    max_idf = math.log(1.0 + (n_docs + 0.5) / 0.5) if n_docs > 0 else 1.0

    def _idf(tok: str) -> float:
        n_hit = df.get(tok, 0)
        return math.log(1.0 + (n_docs - n_hit + 0.5) / (n_hit + 0.5))

    unique_q = list(dict.fromkeys(query_tokens))
    # 若查询本身有纯英文子串但尚未命中完整 token，保留原始小写词作子串兜底
    ascii_raw = [t.lstrip("+") for t in raw_terms if t.lstrip("+").isascii() and len(t.lstrip("+")) >= 2]

    scored: list[tuple[float, dict[str, Any]]] = []
    for doc in docs:
        bm25_score = 0.0
        tf = doc["tf"]
        doc_len = doc["len"] or 1
        for qt in unique_q:
            freq = tf.get(qt, 0)
            if freq == 0:
                continue
            denom = freq + _BM25_K1 * (1.0 - _BM25_B + _BM25_B * doc_len / (avgdl or 1.0))
            bm25_score += _idf(qt) * ((freq * (_BM25_K1 + 1.0)) / denom)

        score = bm25_score
        if bm25_score > 0:
            for qt in unique_q:
                if qt in doc["name_tokens"]:
                    score += _NAME_TOKEN_BOOST * (_idf(qt) / (max_idf or 1.0))

        # 名称前缀/子串兜底（如 "git" 命中 "github_search"，"repo" 命中 "github_list_repos"）
        for raw_t in ascii_raw:
            parts = doc["parts"]
            if any(p == raw_t for p in parts):
                score += 2.0
            elif any(p.startswith(raw_t) for p in parts):
                score += 1.2
            elif any(raw_t in p for p in parts):
                score += 0.6

        if score > 0:
            if doc["is_mcp"]:
                score *= 1.08
            scored.append((score, doc["entry"]))

    scored.sort(key=lambda item: (-item[0], str(item[1].get("name", ""))))
    total = len(scored)
    safe_offset = max(0, offset)
    safe_limit = max(1, min(limit, _MAX_SEARCH_RESULTS))
    page = scored[safe_offset:safe_offset + safe_limit]
    # 是否算"头部强匹配"只看全局排名，这是 schema 展示与 reveal 共用的唯一规则。
    is_top = [(safe_offset + rank) < _MAX_SCHEMA_RESULTS for rank in range(len(page))]
    results = [
        _result_entry(entry, include_schema=top)
        for (_, entry), top in zip(page, is_top, strict=True)
    ]
    reveal = [item["name"] for item, top in zip(results, is_top, strict=True) if top]
    if not results:
        # offset 越界（total > 0 但本页为空）与“关键词真的没命中”是两种语义：
        # 前者照常带 total/hasMore，后者才提示换关键词，避免模型误判为查询词不对。
        if total > 0:
            return {
                "results": [],
                "mode": "keyword",
                "reveal": [],
                "total": total,
                "hasMore": False,
                "nextOffset": None,
            }
        return {"results": [], "note": _no_match_note(unavailable)}
    next_offset = safe_offset + len(results)
    response = {
        "results": results,
        "mode": "keyword",
        "reveal": reveal,
        "total": total,
        "hasMore": next_offset < total,
        "nextOffset": next_offset if next_offset < total else None,
    }
    # 只有"因排名靠后而被省略 schema"才提示 select:；头部命中自身取不到
    # schema 的情况，select: 也取不回来，提示反而误导。
    if not all(is_top):
        response["schema_hint"] = (
            "仅头部强匹配携带参数 schema；其余工具参数可用 select:<name> 精确查询获取"
        )
    return response


def _no_match_note(unavailable_servers: Mapping[str, str]) -> str:
    """关键词没有命中时的提示；有不可用服务器时一并点明。"""
    return _with_unavailable_servers("未找到匹配工具，可尝试更宽泛的关键词", unavailable_servers)


def _with_unavailable_servers(note: str, unavailable_servers: Mapping[str, str]) -> str:
    """在提示后追加"这些服务器当前不可用"，让模型区分"没有"与"暂时用不了"。

    连接失败与缺环境变量被跳过的处理办法不同（前者查服务器，后者要用户设变量），
    所以分开列。只列服务器名，不带错误原文：错误文本可能含 URL 或本机路径，
    没必要进入模型上下文。
    """
    skipped = [name for name, status in unavailable_servers.items() if name and status == "skipped"]
    failed = [name for name, status in unavailable_servers.items() if name and status != "skipped"]
    parts: list[str] = []
    if failed:
        parts.append(f"连接失败: {', '.join(failed)}（可提示用户检查服务器是否可达、配置是否正确）")
    if skipped:
        parts.append(
            f"缺少环境变量被跳过: {', '.join(skipped)}（需要用户设置对应环境变量后重启）"
        )
    if not parts:
        return note
    return f"{note}。注意：以下 MCP 服务器当前不可用，它们的工具暂时无法搜索或调用：{'；'.join(parts)}"


def _unknown_server_note(
    server: str,
    all_tools: list[dict[str, Any]],
    unavailable_servers: Mapping[str, str],
) -> str:
    """server 过滤后一个工具都没有：列出实际有工具的服务器，帮模型改正拼写。"""
    known = sorted({str(t["server"]) for t in all_tools if t.get("server")})
    listing = f"；当前有工具的服务器: {', '.join(known)}" if known else ""
    return _with_unavailable_servers(
        f"没有名为 {server} 的 MCP 服务器的可用工具{listing}", unavailable_servers
    )


def _result_entry(entry: dict[str, Any], *, include_schema: bool = True) -> dict[str, Any]:
    """把候选条目投影为搜索结果；name/description 恒定携带，schema 按需附带。"""
    result: dict[str, Any] = {
        "name": str(entry.get("name", "")),
        "description": str(entry.get("description", "")),
    }
    if entry.get("server"):
        result["server"] = str(entry["server"])
    # search_hint 常与 server 同值，重复输出只会多占 token。
    if entry.get("search_hint") and entry.get("search_hint") != entry.get("server"):
        result["search_hint"] = str(entry["search_hint"])
    if include_schema and entry.get("input_schema") is not None:
        result["input_schema"] = entry["input_schema"]
    return result


def _tokenize(query: str) -> list[str]:
    """小写、按空白拆分、过滤停用词与过短词（参考 Qwen tokenize）。"""
    words: list[str] = []
    for raw in query.lower().split():
        word = raw.strip()
        if not word or len(word) < 2 or word in _TOOL_SEARCH_STOP_WORDS:
            continue
        words.append(word)
    return words


def _split_name_parts(name: str) -> list[str]:
    """把工具名拆成可匹配部件：CamelCase→空格、_→空格、小写拆分。

    例如 ``github__create_issue`` → [github, create, issue]，
    ``exitPlanMode`` → [exit, plan, mode]。
    """
    spaced = _CAMEL_SPLIT_RE.sub(r"\1 \2", name).replace("_", " ").lower()
    return spaced.split()


def _compile_term_patterns(terms: list[str]) -> dict[str, re.Pattern[str] | None]:
    """为 ASCII 词编译词边界正则；非 ASCII 词（如中文）退化为 O(1) ``in`` 子串匹配。

    ``\\b`` 在 Python Unicode 模式下把中文字符视为 \\w，词边界正则对中文词
    内部子串不成立，会漏掉"数据库"匹配"数据库查询"这类合法命中。
    """
    patterns: dict[str, re.Pattern[str] | None] = {}
    for term in terms:
        if term.isascii():
            patterns[term] = re.compile(rf"\b{re.escape(term)}\b")
        else:
            patterns[term] = None
    return patterns


def _term_matches(term: str, pattern: re.Pattern[str] | None, text: str) -> bool:
    if term not in text:
        return False
    if pattern is None:
        return True
    return pattern.search(text) is not None


def _matches_required_prepared(
    parts: list[str],
    description: str,
    hint: str,
    required: list[str],
    patterns: Mapping[str, re.Pattern[str] | None],
) -> bool:
    return all(
        term in parts
        or _term_matches(term, patterns[term], description)
        or (hint and _term_matches(term, patterns[term], hint))
        for term in required
    )


def _matches_required(
    entry: dict[str, Any],
    required: list[str],
    patterns: Mapping[str, re.Pattern[str] | None],
) -> bool:
    """必选词全部命中（名称部件或描述或 search_hint 之一）才放行。"""
    parts = _split_name_parts(str(entry.get("name", "")))
    description = str(entry.get("description", "")).lower()
    hint = str(entry.get("search_hint", "")).lower()
    return _matches_required_prepared(parts, description, hint, required, patterns)


def _score_tool_prepared(
    is_mcp: bool,
    full_lower: str,
    parts: list[str],
    description: str,
    hint: str,
    terms: list[str],
    patterns: Mapping[str, re.Pattern[str] | None],
) -> int:
    exact_weight = _SCORE_NAME_EXACT_MCP if is_mcp else _SCORE_NAME_EXACT_BUILTIN
    substr_weight = _SCORE_NAME_SUBSTR_MCP if is_mcp else _SCORE_NAME_SUBSTR_BUILTIN

    total = 0
    for term in terms:
        pattern = patterns[term]
        if term in parts:
            total += exact_weight
        elif any(term in part for part in parts):
            total += substr_weight
        elif term in full_lower and total == 0:
            # 全名兜底：该工具此前无任何得分时，全名子串命中仍让其入候选。
            total += _SCORE_NAME_FULL_FALLBACK
        if hint and _term_matches(term, pattern, hint):
            total += _SCORE_SEARCH_HINT
        if _term_matches(term, pattern, description):
            total += _SCORE_DESCRIPTION
    return total


def _score_tool(
    entry: dict[str, Any],
    terms: list[str],
    patterns: Mapping[str, re.Pattern[str] | None],
) -> int:
    """对单个工具按词累加打分（参考 Qwen scoreTool / Claude searchToolsWithKeywords）。"""
    name = str(entry.get("name", ""))
    return _score_tool_prepared(
        bool(entry.get("is_mcp", False)),
        name.lower(),
        _split_name_parts(name),
        str(entry.get("description", "")).lower(),
        str(entry.get("search_hint", "")).lower(),
        terms,
        patterns,
    )


def render_deferred_tool_catalog(
    deferred_tools: Sequence[Mapping[str, Any]],
    *,
    budget_tokens: int = DEFAULT_CATALOG_BUDGET_TOKENS,
) -> str:
    """生成受 2,000 token 预算保护的按 Server 分组延迟工具目录。

    对每个分组（内置延迟工具优先，其后按 MCP Server 字母序）：
    - 若整组全部工具行能放入剩余预算，则全量展开；
    - 否则折叠为单行工具计数，绝不截断出半个 Server 误导模型以为缺少工具。
    """
    if not deferred_tools:
        return ""

    groups: dict[tuple[int, str], list[Mapping[str, Any]]] = {}
    for entry in deferred_tools:
        is_mcp = bool(entry.get("is_mcp", False))
        server = str(entry.get("server") or "").strip()
        if not is_mcp:
            key = (0, "builtin")
        else:
            key = (1, server or "mcp")
        groups.setdefault(key, []).append(entry)

    header = [
        "<deferred_tool_catalog>",
        "以下扩展工具默认延迟加载（参数 Schema 尚未注入上下文）。请先用 `tool_search` 检索参数，再通过 `mcp_invoke(tool_name=..., arguments=...)` 调用：",
    ]
    footer = ["</deferred_tool_catalog>"]
    used_tokens = estimate_tokens_cjk("\n".join([*header, *footer]))
    body: list[str] = []
    sorted_groups = sorted(groups.items(), key=lambda kv: (kv[0][0], kv[0][1]))
    per_group_reserve_tokens = 10

    for idx_g, ((_, group_name), items) in enumerate(sorted_groups):
        sorted_items = sorted(items, key=lambda item: str(item.get("name", "")))
        remaining_groups = len(sorted_groups) - 1 - idx_g
        reserve = remaining_groups * per_group_reserve_tokens
        if group_name == "builtin":
            group_header = f"[builtin: {len(sorted_items)} tools]"
        else:
            group_header = f"[server `{group_name}`: {len(sorted_items)} tools]"
        item_lines = []
        for item in sorted_items:
            tname = str(item.get("name", ""))
            desc = " ".join(str(item.get("description", "") or "").split())[:90]
            item_lines.append(f"  - {tname}: {desc}" if desc else f"  - {tname}")
        full_block = "\n".join([group_header, *item_lines])
        full_cost = estimate_tokens_cjk(full_block)
        if used_tokens + full_cost + reserve <= budget_tokens:
            body.append(full_block)
            used_tokens += full_cost
            continue
        # 预算不足时以单行服务器计数折叠，提示可用 tool_search(server=...) 查询。
        if group_name == "builtin":
            collapsed = f"[builtin: {len(sorted_items)} tools — {', '.join(str(i.get('name', '')) for i in sorted_items)}]"
        else:
            collapsed = f'- server `{group_name}` ({len(sorted_items)} tools) — call `tool_search(server="{group_name}", query="...")`'
        collapsed_cost = estimate_tokens_cjk(collapsed)
        if used_tokens + collapsed_cost + reserve <= budget_tokens:
            body.append(collapsed)
            used_tokens += collapsed_cost
        else:
            short_line = f"- {group_name} ({len(sorted_items)})"
            body.append(short_line)
            used_tokens += estimate_tokens_cjk(short_line)

    return "\n".join([*header, *body, *footer])


_UNSAFE_JSON_KEYS = frozenset({"__proto__", "constructor", "prototype"})
_MAX_REPAIR_DEPTH = 32


def _coerce_value_for_schema(value: Any, schema: Mapping[str, Any] | None, depth: int) -> tuple[Any, bool]:
    """对单值按 JSON Schema 做无损可逆类型修复；无法无损还原时原样返回让校验 fail closed。"""
    if depth > _MAX_REPAIR_DEPTH or not isinstance(schema, Mapping):
        return value, False

    expected_type = schema.get("type")
    if isinstance(expected_type, list):
        # 优先尝试非 null 分支
        non_null = [t for t in expected_type if t != "null"]
        if value is None and "null" in expected_type:
            return None, False
        if len(non_null) == 1:
            expected_type = non_null[0]
        elif isinstance(value, str):
            # 若允许 string 则不强转
            if "string" in non_null:
                return value, False
            expected_type = non_null[0] if non_null else None

    if expected_type == "integer":
        if isinstance(value, str):
            stripped = value.strip()
            if re.fullmatch(r"[+-]?[0-9]+", stripped):
                try:
                    return int(stripped, 10), True
                except ValueError:
                    return value, False
        return value, False

    if expected_type == "number":
        if isinstance(value, str):
            stripped = value.strip()
            if stripped and stripped.lower() not in {"nan", "inf", "+inf", "-inf", "infinity", "+infinity", "-infinity"}:
                try:
                    parsed = float(stripped)
                    if math.isfinite(parsed):
                        return parsed, True
                except ValueError:
                    return value, False
        return value, False

    if expected_type == "boolean":
        if isinstance(value, str):
            lowered = value.strip().lower()
            if lowered == "true":
                return True, True
            if lowered == "false":
                return False, True
        return value, False

    if expected_type == "array":
        items_schema = schema.get("items") if isinstance(schema.get("items"), Mapping) else None
        seq: list[Any] | None = None
        changed = False
        if isinstance(value, list):
            seq = list(value)
        elif isinstance(value, str):
            stripped = value.strip()
            if stripped.startswith("[") and stripped.endswith("]"):
                try:
                    parsed = json.loads(stripped)
                    if isinstance(parsed, list):
                        seq = parsed
                        changed = True
                except ValueError:
                    return value, False
        elif isinstance(value, Mapping):
            # 某些模型会把数组包成 {"item": [...]} 或 {"items": [...]}
            for wrapper_key in ("item", "items"):
                wrapped = value.get(wrapper_key)
                if len(value) == 1 and isinstance(wrapped, list):
                    seq = list(wrapped)
                    changed = True
                    break
        if seq is None:
            return value, False
        if items_schema is not None:
            out_list: list[Any] = []
            for elem in seq:
                repaired_elem, elem_changed = _coerce_value_for_schema(elem, items_schema, depth + 1)
                out_list.append(repaired_elem)
                changed = changed or elem_changed
            return out_list, changed
        return seq, changed

    if expected_type == "object" or isinstance(schema.get("properties"), Mapping):
        obj: dict[str, Any] | None = None
        changed = False
        if isinstance(value, Mapping):
            obj = {str(k): v for k, v in value.items() if str(k) not in _UNSAFE_JSON_KEYS}
            if len(obj) != len(value):
                changed = True
        elif isinstance(value, str):
            stripped = value.strip()
            if stripped.startswith("{") and stripped.endswith("}"):
                try:
                    parsed = json.loads(stripped)
                    if isinstance(parsed, dict):
                        obj = {str(k): v for k, v in parsed.items() if str(k) not in _UNSAFE_JSON_KEYS}
                        changed = True
                except ValueError:
                    return value, False
        if obj is None:
            return value, False
        props = schema.get("properties")
        if isinstance(props, Mapping):
            repaired_obj: dict[str, Any] = {}
            for k, v in obj.items():
                prop_schema = props.get(k)
                if isinstance(prop_schema, Mapping):
                    rv, r_changed = _coerce_value_for_schema(v, prop_schema, depth + 1)
                    repaired_obj[k] = rv
                    changed = changed or r_changed
                else:
                    repaired_obj[k] = v
            return repaired_obj, changed
        return obj, changed

    return value, False


def repair_tool_arguments(
    schema: Mapping[str, Any] | None,
    arguments: Mapping[str, Any] | None,
) -> tuple[dict[str, Any], bool]:
    """对延迟工具入参做无损类型修复（如字符串数字/布尔、JSON 字符串、单键包装数组）。"""
    raw = dict(arguments or {})
    cleaned = {str(k): v for k, v in raw.items() if str(k) not in _UNSAFE_JSON_KEYS}
    changed = len(cleaned) != len(raw)
    if not isinstance(schema, Mapping):
        return cleaned, changed
    repaired, schema_changed = _coerce_value_for_schema(cleaned, schema, 0)
    if isinstance(repaired, dict):
        return repaired, changed or schema_changed
    return cleaned, changed
