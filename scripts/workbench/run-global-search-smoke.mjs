/**
 * HC-248 真实 cluster 准备：独立 MySQL/Redis/Kafka/ES/Java，具名维护后交给 API/正式桌面主路径。
 * 只复用安装工具，每次生成新目录/空库/端口。关闭时仅终止本脚本创建的进程，不触碰用户实例。
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createServer } from "node:net"
import { mkdtemp, mkdir, open, readFile, writeFile, rm, copyFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as pause } from "node:timers/promises"

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const mysql = process.env.HC248_MYSQL_ROOT, es = process.env.HC248_ES_ROOT, kafka = process.env.HC248_KAFKA_ROOT, javaHome = process.env.JAVA_HOME
assert(mysql && es && kafka && javaHome, "请由统筹提供 MySQL/ES/Kafka/JDK 工具根，禁止复用正式实例。")
const root = await mkdtemp(join(tmpdir(), "hc248-live-"))
await writeFile("/private/tmp/hc248-active-search-root", root, { mode: 0o600 })
console.log("HC-248 isolated root: " + root)
const ports = []
for (let index = 0; index < 8; index++) {
  const server = createServer(); await new Promise(ready => server.listen(0, "127.0.0.1", ready))
  ports.push(server.address().port); await new Promise(done => server.close(done))
}
assert.equal(new Set(ports).size, ports.length)
const [mysqlPort, redisPort, kafkaPort, controllerPort, esPort, transportPort, javaPort, reserved] = ports
const origin = `http://127.0.0.1:${javaPort}`, esOrigin = `http://127.0.0.1:${esPort}`
const processes = [], files = []
const version = (await readFile(join(repo, "VERSION"), "utf8")).trim(), jar = join(root, "collaboration-server.jar")
await copyFile(join(repo, "server/target", `collaboration-server-${version}.jar`), jar)
const baseEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: root, NO_PROXY: "127.0.0.1,localhost", JAVA_HOME: javaHome }
async function command(binary, args, { env = {}, input, log, background = false } = {}) {
  const output = log ? await open(join(root, log), "a", 0o600) : null
  if (output) files.push(output)
  const child = spawn(binary, args, { cwd: repo, env: { ...baseEnv, ...env }, stdio: ["pipe", output ? output.fd : "pipe", output ? output.fd : "pipe"] })
  let stdout = "", stderr = ""
  if (!output) { child.stdout.setEncoding("utf8").on("data", value => { stdout += value }); child.stderr.setEncoding("utf8").on("data", value => { stderr += value }) }
  child.stdin.end(input)
  const done = new Promise((fulfill, reject) => { child.once("error", reject); child.once("exit", code => code === 0 ? fulfill(stdout) : reject(new Error(`隔离命令失败 ${log ?? binary} (${code}) ${output ? "见隔离日志" : stderr.slice(-600)}`))) })
  done.catch(() => {})
  if (background) { processes.push({ child, done }); return child }
  return await done
}
async function waitFor(test, child, label, seconds = 90) {
  const end = Date.now() + seconds * 1000
  while (Date.now() < end) {
    try { if (await test()) { console.log(label + " ready"); return } } catch { /* 只等待自己刚启动的实例。 */ }
    if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error(label + " 启动进程已退出")
    await pause(200)
  }
  throw new Error(label + " 启动超时")
}
async function cleanup() {
  for (const { child, done } of processes.reverse()) {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM")
    await Promise.race([done.catch(() => {}), pause(8000)])
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
  }
  await Promise.all(files.map(file => file.close().catch(() => {})))
  await rm(join(root, "jdbc.properties"), { force: true })
}
let interrupted = false
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { interrupted = true; void rm(join(root, "keep-running"), { force: true }) })
try {
  await mkdir(join(root, "mysql"))
  await command(join(mysql, "bin/mysqld"), ["--no-defaults", `--basedir=${mysql}`, `--datadir=${root}/mysql`, "--initialize-insecure"], { log: "mysql-init.log" })
  const database = await command(join(mysql, "bin/mysqld"), ["--no-defaults", `--basedir=${mysql}`, `--datadir=${root}/mysql`, "--bind-address=127.0.0.1", `--port=${mysqlPort}`, "--mysqlx=OFF", `--socket=${root}/mysql.sock`, `--pid-file=${root}/mysql.pid`], { log: "mysql.log", background: true })
  const sqlArgs = ["--no-defaults", "--protocol=SOCKET", `--socket=${root}/mysql.sock`, "-uroot", "--default-character-set=utf8mb4"]
  await waitFor(async () => { await command(join(mysql, "bin/mysql"), [...sqlArgs, "-e", "SELECT 1"]); return true }, database, "MySQL")
  const password = randomBytes(24).toString("hex")
  await command(join(mysql, "bin/mysql"), sqlArgs, { input: `CREATE DATABASE hc248_smoke CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci; CREATE USER 'hc248_smoke'@'127.0.0.1' IDENTIFIED BY '${password}' REQUIRE SSL; GRANT SELECT,INSERT,UPDATE,DELETE ON hc248_smoke.* TO 'hc248_smoke'@'127.0.0.1';` })
  for (const file of ["schema.sql", "demo-data.sql"]) await command(join(mysql, "bin/mysql"), [...sqlArgs, "hc248_smoke"], { input: await readFile(join(repo, "server/src/main/resources/db", file)) })
  const redis = await command(process.env.HC248_REDIS_BIN ?? "/usr/local/opt/redis/bin/redis-server", ["--bind", "127.0.0.1", "--port", String(redisPort), "--save", "", "--appendonly", "no", "--dir", root], { log: "redis.log", background: true })
  await waitFor(async () => { const socket = await import("node:net").then(net => net.connect(redisPort, "127.0.0.1")); return await new Promise(done => { socket.once("connect", () => { socket.end(); done(true) }); socket.once("error", () => done(false)) }) }, redis, "Redis")
  const kafkaConfig = join(root, "kafka.properties")
  await writeFile(kafkaConfig, `process.roles=broker,controller\nnode.id=1\ncontroller.quorum.voters=1@127.0.0.1:${controllerPort}\nlisteners=PLAINTEXT://127.0.0.1:${kafkaPort},CONTROLLER://127.0.0.1:${controllerPort}\nadvertised.listeners=PLAINTEXT://127.0.0.1:${kafkaPort}\nlistener.security.protocol.map=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT\ncontroller.listener.names=CONTROLLER\ninter.broker.listener.name=PLAINTEXT\nlog.dirs=${root}/kafka-data\nnum.partitions=1\noffsets.topic.replication.factor=1\ntransaction.state.log.replication.factor=1\ntransaction.state.log.min.isr=1\ngroup.initial.rebalance.delay.ms=0\n`, { mode: 0o600 })
  const kafkaEnv = { KAFKA_HEAP_OPTS: "-Xms256m -Xmx256m", LOG_DIR: join(root, "kafka-logs") }
  const clusterId = (await command(join(kafka, "bin/kafka-storage.sh"), ["random-uuid"], { env: kafkaEnv })).trim()
  await command(join(kafka, "bin/kafka-storage.sh"), ["format", "-t", clusterId, "-c", kafkaConfig], { env: kafkaEnv, log: "kafka-format.log" })
  const broker = await command(join(kafka, "bin/kafka-server-start.sh"), [kafkaConfig], { env: kafkaEnv, log: "kafka.log", background: true })
  await waitFor(async () => { await command(join(kafka, "bin/kafka-topics.sh"), ["--bootstrap-server", `127.0.0.1:${kafkaPort}`, "--list"], { env: kafkaEnv }); return true }, broker, "Kafka")
  for (const topic of ["wb.collab.notifications", "wb.search.index"]) await command(join(kafka, "bin/kafka-topics.sh"), ["--bootstrap-server", `127.0.0.1:${kafkaPort}`, "--create", "--if-not-exists", "--topic", topic, "--partitions", "1", "--replication-factor", "1"], { env: kafkaEnv, log: "kafka-topics.log" })
  await mkdir(join(root, "es-config"))
  for (const file of ["jvm.options", "log4j2.properties"]) await copyFile(join(es, "config", file), join(root, "es-config", file))
  await writeFile(join(root, "es-config/elasticsearch.yml"), `cluster.name: hc248-${reserved}\nnode.name: hc248-search\nnetwork.host: 127.0.0.1\nhttp.port: ${esPort}\ntransport.port: ${transportPort}\ndiscovery.type: single-node\npath.data: ${root}/es-data\npath.logs: ${root}/es-logs\n`)
  const elastic = await command(join(es, "bin/elasticsearch"), [], { env: { JAVA_HOME: join(es, "jdk.app/Contents/Home"), ES_PATH_CONF: join(root, "es-config"), ES_JAVA_OPTS: "-Xms256m -Xmx256m" }, log: "es.log", background: true })
  await waitFor(async () => (await fetch(esOrigin)).ok, elastic, "Elasticsearch")
  const jdbc = join(root, "jdbc.properties")
  await writeFile(jdbc, `spring.datasource.url=jdbc:mysql://127.0.0.1:${mysqlPort}/hc248_smoke?sslMode=REQUIRED\nspring.datasource.username=hc248_smoke\nspring.datasource.password=${password}\n`, { mode: 0o600 })
  const javaArgs = ["-jar", jar, `--spring.config.additional-location=file:${jdbc}`, "--workbench.middleware.mode=cluster", `--workbench.middleware.redis.port=${redisPort}`, `--workbench.middleware.kafka.bootstrap-servers=127.0.0.1:${kafkaPort}`, `--workbench.middleware.elasticsearch.url=${esOrigin}`, "--server.address=127.0.0.1", `--server.port=${javaPort}`, `--workbench.origin=${origin}`]
  const service = await command(join(javaHome, "bin/java"), [...javaArgs, "--workbench.command=start"], { log: "java.log", background: true })
  await waitFor(async () => (await fetch(origin + "/health")).ok, service, "Java cluster")
  await command(process.execPath, [join(repo, "scripts/workbench/smoke-global-search.mjs"), origin, root, "seed"], { log: "api-seed.log" })
  for (const action of ["inspect", "prepare", "reproject"]) await command(join(javaHome, "bin/java"), [...javaArgs, "--workbench.command=search-index", `--workbench.search-action=${action}`], { log: "maintenance-" + action + ".log" })
  const runtime = { root, origin, esOrigin, javaPort, mysqlPort, redisPort, kafkaPort, accountId: "000000000000400080000000000000d1", workspaceId: "00000000-0000-4000-8000-0000000000c1", projectId: "00000000-0000-4000-8000-0000000000a1" }
  await writeFile(join(root, "runtime.json"), JSON.stringify(runtime, null, 2), { mode: 0o600 })
  await command(process.execPath, [join(repo, "scripts/workbench/smoke-global-search.mjs"), origin, root, "verify"], { log: "api-verify.log" })
  await writeFile(join(root, "keep-running"), "API/desktop smoke owns this isolated instance\n", { mode: 0o600 })
  console.log("HC-248 cluster and explicit index maintenance ready: " + origin)
  while (!interrupted) { try { await readFile(join(root, "keep-running")) } catch { break } await pause(500) }
} finally { await cleanup(); console.log("HC-248 isolated processes stopped") }
