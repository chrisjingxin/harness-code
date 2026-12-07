#!/bin/sh
set -eu

# Harness Personal Workbench Web + Harness Agent 一键安装与增量升级脚本（macOS / Linux）

# 构建期可由 package-web.mjs 按环境变量注入默认发布配置（源码仓库保持为空）。
DEFAULT_BASE_URL=""
DEFAULT_ORIGIN=""
DEFAULT_BUNDLE_NODE="0"

BASE_URL="${WORKBENCH_INSTALL_BASE_URL:-$DEFAULT_BASE_URL}"
FROM_DIR="${WORKBENCH_INSTALL_FROM_DIR:-}"
INSTALL_DIR="${WORKBENCH_INSTALL_DIR:-$HOME/.harness-workbench}"
BIN_DIR="${WORKBENCH_BIN_DIR:-$HOME/.local/bin}"
ORIGIN="${WORKBENCH_SERVICE_ORIGIN:-$DEFAULT_ORIGIN}"
BUNDLE_NODE="${WORKBENCH_BUNDLE_NODE:-$DEFAULT_BUNDLE_NODE}"
SKIP_AGENT="${WORKBENCH_SKIP_AGENT:-0}"

print_help() {
  cat <<'EOF'
Harness Personal Workbench Web + Harness Agent 安装脚本（macOS / Linux）

用法：
  sh install.sh [选项]

选项：
  --base-url <url>      内网制品库基址（拉取 manifest.json 与对应压缩包）
  --from-dir <dir>      离线安装源目录（包含 manifest.json 与制品压缩包）
  --install-dir <dir>   安装根目录（默认 ~/.harness-workbench）
  --bin-dir <dir>       命令软链目录（默认 ~/.local/bin）
  --origin <url>        可选：写入默认协作服务端地址到 config.json
  --bundle-node         强制安装便携 Node 运行时到安装目录（不复用系统 Node）
  --skip-agent          跳过 Harness Agent 安装/更新（用于仅增量升级 Web UI）
  -h, --help            显示帮助并退出

环境变量（适用于 curl ... | sh 管道安装）：
  WORKBENCH_INSTALL_BASE_URL / WORKBENCH_INSTALL_FROM_DIR /
  WORKBENCH_INSTALL_DIR / WORKBENCH_BIN_DIR / WORKBENCH_SERVICE_ORIGIN /
  WORKBENCH_BUNDLE_NODE=1 / WORKBENCH_SKIP_AGENT=1
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --base-url) BASE_URL="${2:?--base-url 缺少参数}"; shift 2 ;;
    --base-url=*) BASE_URL="${1#*=}"; shift ;;
    --from-dir) FROM_DIR="${2:?--from-dir 缺少参数}"; shift 2 ;;
    --from-dir=*) FROM_DIR="${1#*=}"; shift ;;
    --install-dir) INSTALL_DIR="${2:?--install-dir 缺少参数}"; shift 2 ;;
    --install-dir=*) INSTALL_DIR="${1#*=}"; shift ;;
    --bin-dir) BIN_DIR="${2:?--bin-dir 缺少参数}"; shift 2 ;;
    --bin-dir=*) BIN_DIR="${1#*=}"; shift ;;
    --origin) ORIGIN="${2:?--origin 缺少参数}"; shift 2 ;;
    --origin=*) ORIGIN="${1#*=}"; shift ;;
    --bundle-node) BUNDLE_NODE=1; shift ;;
    --skip-agent) SKIP_AGENT=1; shift ;;
    -h|--help) print_help; exit 0 ;;
    *) echo "未知选项：$1" >&2; exit 2 ;;
  esac
done

if [ -z "$BASE_URL" ] && [ -z "$FROM_DIR" ]; then
  _script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd || true)"
  if [ -n "$_script_dir" ] && [ -f "$_script_dir/manifest.json" ]; then
    FROM_DIR="$_script_dir"
  else
    echo "请指定 --base-url <url> 或 --from-dir <dir>。" >&2
    exit 2
  fi
fi

if [ -n "$BASE_URL" ]; then
  BASE_URL="${BASE_URL%/}"
fi

detect_platform() {
  _os="$(uname -s)"
  _arch="$(uname -m)"
  case "$_os" in
    Darwin) _os="darwin" ;;
    Linux) _os="linux" ;;
    *) echo "不支持的操作系统：$_os" >&2; exit 1 ;;
  esac
  case "$_arch" in
    arm64|aarch64) _arch="arm64" ;;
    x86_64|amd64) _arch="x64" ;;
    *) echo "不支持的 CPU 架构：$_arch" >&2; exit 1 ;;
  esac
  printf '%s-%s' "$_os" "$_arch"
}

fetch_file() {
  _rel="$1"
  _dst="$2"
  if [ -n "$FROM_DIR" ]; then
    _src="$FROM_DIR/$_rel"
    [ -f "$_src" ] || { echo "离线源缺少文件：$_src" >&2; exit 1; }
    cp "$_src" "$_dst"
  else
    _url="$BASE_URL/$_rel"
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL "$_url" -o "$_dst"
    elif command -v wget >/dev/null 2>&1; then
      wget -qO "$_dst" "$_url"
    else
      echo "系统缺少 curl 或 wget，无法从 $_url 下载。" >&2
      exit 1
    fi
  fi
}

compute_sha256() {
  _file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$_file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$_file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$_file" | awk '{print tolower($NF)}'
  else
    echo "无法校验 SHA-256（缺少 sha256sum/shasum/openssl）。" >&2
    exit 1
  fi
}

verify_sha256() {
  _file="$1"
  _expected="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"
  _actual="$(compute_sha256 "$_file")"
  if [ "$_actual" != "$_expected" ]; then
    echo "SHA-256 校验失败：$_file (期望 $_expected，实际 $_actual)" >&2
    exit 1
  fi
}

manifest_get() {
  _manifest="$1"
  _path="$2"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      let cur = data;
      for (const k of process.argv[2].split(".")) cur = cur && typeof cur === "object" ? cur[k] : undefined;
      if (cur !== undefined && cur !== null) process.stdout.write(String(cur));
    ' "$_manifest" "$_path"
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
cur = data
for k in sys.argv[2].split("."):
    cur = cur.get(k) if isinstance(cur, dict) else None
if cur is not None:
    sys.stdout.write(str(cur))
' "$_manifest" "$_path"
    return 0
  fi
  # 无 node/python3 的最简环境回退：扁平解析 manifest.json（由 package-web.mjs 固定缩进输出）
  awk -v target="$_path" '
    BEGIN {
      n = split(target, want, ".");
      depth = 0;
    }
    {
      line = $0;
      if (match(line, /^[[:space:]]*"([^"]+)"[[:space:]]*:[[:space:]]*\{/)) {
        key = line;
        sub(/^[[:space:]]*"/, "", key);
        sub(/".*$/, "", key);
        depth++;
        stack[depth] = key;
        next;
      }
      if (match(line, /^[[:space:]]*\}/)) {
        if (depth > 0) depth--;
        next;
      }
      if (depth == n - 1 && match(line, /^[[:space:]]*"([^"]+)"[[:space:]]*:[[:space:]]*"([^"]*)"/)) {
        key = line; sub(/^[[:space:]]*"/, "", key); sub(/".*$/, "", key);
        ok = (key == want[n]);
        for (i = 1; i <= depth && ok; i++) if (stack[i] != want[i]) ok = 0;
        if (ok) {
          val = line;
          sub(/^[[:space:]]*"[^"]+"[[:space:]]*:[[:space:]]*"/, "", val);
          sub(/".*$/, "", val);
          printf "%s", val;
          exit 0;
        }
      }
    }
  ' "$_manifest"
}

check_system_node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  _ver="$(node -v 2>/dev/null || true)"
  _ver="${_ver#v}"
  _major="$(printf '%s' "$_ver" | cut -d. -f1)"
  _minor="$(printf '%s' "$_ver" | cut -d. -f2)"
  [ -n "$_major" ] && [ -n "$_minor" ] || return 1
  if [ "$_major" -gt 22 ]; then return 0; fi
  if [ "$_major" -eq 22 ] && [ "$_minor" -ge 12 ]; then return 0; fi
  return 1
}

atomic_extract_targz() {
  _archive="$1"
  _target_dir="$2"
  _parent="$(dirname "$_target_dir")"
  mkdir -p "$_parent"
  _tmp_dir="${_target_dir}.tmp.$$"
  _bak_dir="${_target_dir}.bak.$$"
  rm -rf "$_tmp_dir" "$_bak_dir"
  mkdir -p "$_tmp_dir"
  tar -xzf "$_archive" -C "$_tmp_dir"
  if [ -d "$_target_dir" ]; then
    mv "$_target_dir" "$_bak_dir"
  fi
  mv "$_tmp_dir" "$_target_dir"
  rm -rf "$_bak_dir"
}

PLAT_KEY="$(detect_platform)"
WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/wb-install.XXXXXX")"
trap 'rm -rf "$WORK_TMP"' EXIT INT TERM

MANIFEST="$WORK_TMP/manifest.json"
fetch_file "manifest.json" "$MANIFEST"

VERSION="$(manifest_get "$MANIFEST" "version")"
WEB_FILE="$(manifest_get "$MANIFEST" "webApp.tarGz.file")"
WEB_SHA="$(manifest_get "$MANIFEST" "webApp.tarGz.sha256")"
[ -n "$WEB_FILE" ] && [ -n "$WEB_SHA" ] || { echo "manifest.json 缺少 webApp.tarGz 信息。" >&2; exit 1; }

echo "==> 准备安装 Harness Personal Workbench Web v${VERSION} (${PLAT_KEY}) 到 ${INSTALL_DIR}"

mkdir -p "$INSTALL_DIR/bin" "$BIN_DIR"

# 1. Node 运行时准备
if [ "$BUNDLE_NODE" != "1" ] && check_system_node_ok; then
  echo "--> 复用系统已安装的 Node $(node -v)"
  if [ -d "$INSTALL_DIR/runtime/node" ]; then
    rm -rf "$INSTALL_DIR/runtime/node"
  fi
else
  NODE_FILE="$(manifest_get "$MANIFEST" "nodeRuntimes.${PLAT_KEY}.file")"
  NODE_SHA="$(manifest_get "$MANIFEST" "nodeRuntimes.${PLAT_KEY}.sha256")"
  if [ -z "$NODE_FILE" ] || [ -z "$NODE_SHA" ]; then
    echo "错误：本机无 Node >= 22.12.0，且发布源 manifest.json 未提供 ${PLAT_KEY} 的便携 Node 运行时。" >&2
    exit 1
  fi
  _installed_node_sha=""
  if [ -f "$INSTALL_DIR/runtime/node/.installed-sha256" ]; then
    _installed_node_sha="$(cat "$INSTALL_DIR/runtime/node/.installed-sha256" 2>/dev/null || true)"
  fi
  if [ "$_installed_node_sha" = "$NODE_SHA" ] && [ -x "$INSTALL_DIR/runtime/node/bin/node" ]; then
    echo "--> 便携 Node (${NODE_FILE}) 已是最新，跳过重复解压。"
  else
    echo "--> 下载并安装便携 Node (${NODE_FILE})..."
    fetch_file "$NODE_FILE" "$WORK_TMP/$NODE_FILE"
    verify_sha256 "$WORK_TMP/$NODE_FILE" "$NODE_SHA"
    atomic_extract_targz "$WORK_TMP/$NODE_FILE" "$INSTALL_DIR/runtime/node"
    chmod +x "$INSTALL_DIR/runtime/node/bin/node"
    printf '%s\n' "$NODE_SHA" > "$INSTALL_DIR/runtime/node/.installed-sha256"
  fi
fi

# 2. Web 应用包（约 2 MiB）
echo "--> 安装 Web 应用包 (${WEB_FILE})..."
fetch_file "$WEB_FILE" "$WORK_TMP/$WEB_FILE"
verify_sha256 "$WORK_TMP/$WEB_FILE" "$WEB_SHA"
atomic_extract_targz "$WORK_TMP/$WEB_FILE" "$INSTALL_DIR/web"
chmod +x "$INSTALL_DIR/web/server.mjs"

# 3. Harness Agent 运行包（支持 SHA-256 一致跳过与 --skip-agent）
if [ "$SKIP_AGENT" = "1" ]; then
  echo "--> 已指定 --skip-agent，跳过 Harness Agent 更新。"
else
  AGENT_FILE="$(manifest_get "$MANIFEST" "agents.${PLAT_KEY}.file")"
  AGENT_SHA="$(manifest_get "$MANIFEST" "agents.${PLAT_KEY}.sha256")"
  if [ -z "$AGENT_FILE" ] || [ -z "$AGENT_SHA" ]; then
    echo "警告：manifest.json 未提供 ${PLAT_KEY} 的 Harness Agent 运行包，将跳过 Agent 安装。" >&2
  else
    _installed_sha=""
    if [ -f "$INSTALL_DIR/agent/.installed-sha256" ]; then
      _installed_sha="$(cat "$INSTALL_DIR/agent/.installed-sha256" 2>/dev/null || true)"
    fi
    if [ "$_installed_sha" = "$AGENT_SHA" ] && [ -f "$INSTALL_DIR/agent/bundle-manifest.json" ]; then
      echo "--> Harness Agent (${AGENT_FILE}) 已是最新，跳过重复解压。"
    else
      echo "--> 下载并安装 Harness Agent (${AGENT_FILE})..."
      fetch_file "$AGENT_FILE" "$WORK_TMP/$AGENT_FILE"
      verify_sha256 "$WORK_TMP/$AGENT_FILE" "$AGENT_SHA"
      atomic_extract_targz "$WORK_TMP/$AGENT_FILE" "$INSTALL_DIR/agent"
      printf '%s\n' "$AGENT_SHA" > "$INSTALL_DIR/agent/.installed-sha256"
    fi
  fi
fi

# 4. 生成启动器与命令链接
LAUNCHER="$INSTALL_DIR/bin/harness-code"
cat > "$LAUNCHER" <<EOF
#!/bin/sh
set -eu
INSTALL_DIR="$INSTALL_DIR"
if [ -x "\$INSTALL_DIR/runtime/node/bin/node" ]; then
  NODE_BIN="\$INSTALL_DIR/runtime/node/bin/node"
else
  NODE_BIN="node"
fi
if [ -d "\$INSTALL_DIR/agent" ]; then
  export HARNESS_BUNDLED_AGENT_DIR="\$INSTALL_DIR/agent"
fi
exec "\$NODE_BIN" "\$INSTALL_DIR/web/server.mjs" "\$@"
EOF
chmod 0755 "$LAUNCHER"

ln -sf "$LAUNCHER" "$BIN_DIR/harness-code"
if [ -x "$INSTALL_DIR/agent/bin/harness-agent" ]; then
  ln -sf "$INSTALL_DIR/agent/bin/harness-agent" "$BIN_DIR/harness-agent"
fi

# 5. 可选写入默认服务地址配置
if [ -n "$ORIGIN" ]; then
  if command -v node >/dev/null 2>&1; then
    node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1], JSON.stringify({serviceOrigin:process.argv[2]}, null, 2)+"\n");' "$INSTALL_DIR/config.json" "$ORIGIN"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json, sys; open(sys.argv[1],"w",encoding="utf-8").write(json.dumps({"serviceOrigin":sys.argv[2]},indent=2)+"\n")' "$INSTALL_DIR/config.json" "$ORIGIN"
  else
    printf '{\n  "serviceOrigin": "%s"\n}\n' "$ORIGIN" > "$INSTALL_DIR/config.json"
  fi
  chmod 0600 "$INSTALL_DIR/config.json"
fi

echo "==> 安装完成！"
echo "    启动命令：$BIN_DIR/harness-code"
case ":${PATH:-}:" in
  *":$BIN_DIR:"*) ;;
  *) echo "    提示：请将 $BIN_DIR 加入 PATH，例如：export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac
