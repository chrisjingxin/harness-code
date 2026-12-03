#!/usr/bin/env bash
# HC-245 A：只管理自己创建的临时 MySQL/Java，先旧服务建回执，停写改名，再新服务验证。
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
: "${JAVA_HOME:?请指定 JDK21}"
: "${HC245_MYSQL_ROOT:?请指定 MySQL8 安装目录}"
: "${HC245_BASELINE_JAR:?请指定与派发基线对应的旧33表构建}"
hc245_root=$(mktemp -d /private/tmp/hc245-live.XXXXXX)
printf '%s\n' "$hc245_root" > /private/tmp/hc245-active-smoke-root
printf 'HC-245 隔离证据目录 %s\n' "$hc245_root"
read -r hc245_mysql_port hc245_java_port < <(node --input-type=module <<'JS'
import {createServer} from 'node:net'
const a=createServer(),b=createServer();await new Promise(r=>a.listen(0,'127.0.0.1',r));await new Promise(r=>b.listen(0,'127.0.0.1',r));console.log(a.address().port,b.address().port);a.close();b.close()
JS
)
hc245_db_pid=
hc245_java_pid=
cleanup(){ for pid in "$hc245_java_pid" "$hc245_db_pid"; do if [[ -n $pid ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi; done; rm -f "$hc245_root/jdbc.properties"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
python3 - "$HC245_BASELINE_JAR" "$hc245_root" <<'PY'
from pathlib import Path
import zipfile,sys
with zipfile.ZipFile(sys.argv[1]) as z:Path(sys.argv[2],'legacy-schema.sql').write_bytes(z.read('BOOT-INF/classes/db/schema.sql'))
s=Path('server/src/main/resources/db/schema.sql').read_text();Path(sys.argv[2],'asset-tables.sql').write_text(s[s.index('-- HC-245：'):])
PY
mkdir "$hc245_root/mysql"
hc245_sql=("$HC245_MYSQL_ROOT/bin/mysql" --no-defaults --protocol=SOCKET --socket="$hc245_root/mysql.sock" -uroot --default-character-set=utf8mb4)
"$HC245_MYSQL_ROOT/bin/mysqld" --no-defaults --basedir="$HC245_MYSQL_ROOT" --datadir="$hc245_root/mysql" --initialize-insecure >"$hc245_root/mysql-init.log" 2>&1
"$HC245_MYSQL_ROOT/bin/mysqld" --no-defaults --basedir="$HC245_MYSQL_ROOT" --datadir="$hc245_root/mysql" --bind-address=127.0.0.1 --port="$hc245_mysql_port" --mysqlx=OFF --socket="$hc245_root/mysql.sock" --pid-file="$hc245_root/mysql.pid" >"$hc245_root/mysql.log" 2>&1 &
hc245_db_pid=$!
for ((i=0;i<120;i++)); do if "${hc245_sql[@]}" -e 'SELECT 1' >/dev/null 2>&1; then break; fi; kill -0 "$hc245_db_pid"; sleep .2; done
hc245_password=$(openssl rand -hex 24)
"${hc245_sql[@]}" <<SQL
CREATE DATABASE hc245_smoke CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'hc245_smoke'@'127.0.0.1' IDENTIFIED BY '$hc245_password' REQUIRE SSL;
GRANT SELECT,INSERT,UPDATE,DELETE ON hc245_smoke.* TO 'hc245_smoke'@'127.0.0.1';
SQL
"${hc245_sql[@]}" hc245_smoke < "$hc245_root/legacy-schema.sql"
"${hc245_sql[@]}" hc245_smoke < server/src/main/resources/db/demo-data.sql
hc245_origin=http://127.0.0.1:$hc245_java_port
printf '%s\n' "$hc245_origin" > "$hc245_root/origin"
cat > "$hc245_root/jdbc.properties" <<PROPERTIES
spring.datasource.url=jdbc:mysql://127.0.0.1:$hc245_mysql_port/hc245_smoke?sslMode=REQUIRED
spring.datasource.username=hc245_smoke
spring.datasource.password=$hc245_password
PROPERTIES
start_java(){
  env -i PATH="$PATH" TMPDIR="$hc245_root" "$JAVA_HOME/bin/java" -jar "$1" --workbench.command=start --workbench.middleware.mode=standalone --spring.config.additional-location="file:$hc245_root/jdbc.properties" --server.address=127.0.0.1 --server.port="$hc245_java_port" --workbench.origin="$hc245_origin" >"$hc245_root/$2.log" 2>&1 &
  hc245_java_pid=$!
  for ((i=0;i<180;i++)); do if curl --noproxy '*' -fsS --max-time 1 "$hc245_origin/health" >/dev/null 2>&1; then return; fi; kill -0 "$hc245_java_pid"; sleep .25; done
  return 1
}
start_java "$HC245_BASELINE_JAR" legacy-java
node scripts/workbench/smoke-team-assets.mjs legacy "$hc245_origin" "$hc245_root"
hc245_receipt="SELECT JSON_OBJECT('action',action,'fingerprint',fingerprint,'response',response,'requestId',request_id,'actorId',actor_id,'workspaceId',workspace_id) FROM wb_knowledge_request"
"${hc245_sql[@]}" --batch --raw --skip-column-names hc245_smoke -e "$hc245_receipt" > "$hc245_root/receipt-before.json"
kill "$hc245_java_pid"; wait "$hc245_java_pid" || true; hc245_java_pid=
# 旧写入已停止，显式改名保留原行；不运行应用自动 DDL。
"${hc245_sql[@]}" hc245_smoke -e 'RENAME TABLE wb_knowledge_request TO wb_workspace_operation_request'
"${hc245_sql[@]}" hc245_smoke < "$hc245_root/asset-tables.sql"
"${hc245_sql[@]}" --batch --raw --skip-column-names hc245_smoke -e "${hc245_receipt/wb_knowledge_request/wb_workspace_operation_request}" > "$hc245_root/receipt-after.json"
start_java "server/target/collaboration-server-$(tr -d '\r\n' < VERSION).jar" current-java
node scripts/workbench/smoke-team-assets.mjs current "$hc245_origin" "$hc245_root"
"${hc245_sql[@]}" --batch --raw hc245_smoke -e "SELECT COUNT(*) AS table_count FROM information_schema.tables WHERE table_schema='hc245_smoke'; SELECT COUNT(*) AS old_receipt_table_count FROM information_schema.tables WHERE table_schema='hc245_smoke' AND table_name='wb_knowledge_request'; SELECT state,revision FROM wb_team_asset_item;" > "$hc245_root/state.tsv"
printf 'PASS：HC-245 A 隔离服务与保数据改名证据 %s\n' "$hc245_root"
