/** 保留样式目录结构，让发布包及工作区共用同一套相对 @import 路径。 */
import { copyFile, mkdir, readdir } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const source = fileURLToPath(new URL("../src/", import.meta.url))
const destination = fileURLToPath(new URL("../dist/", import.meta.url))

for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".css")) continue
  const from = join(entry.parentPath, entry.name)
  const to = join(destination, relative(source, from))
  await mkdir(dirname(to), { recursive: true })
  await copyFile(from, to)
}
