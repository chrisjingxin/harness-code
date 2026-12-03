package workbench.collaboration.domain.asset;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import workbench.collaboration.infrastructure.contract.Contracts;
import workbench.collaboration.infrastructure.contract.Digests;
import workbench.collaboration.interfaces.dto.TeamAssetDtos.*;

/**
 * 服务端资产静态复扫：封闭 DTO → 路径/摘要/模板结构 → 单一规则的文本匹配 → 脱敏风险报告。 与客户端共读
 * contracts/rules；不执行候选、不探测远端，人工审核仍是发布前置。
 */
@Component
public final class TeamAssetScanner {
  private final JsonMapper json = JsonMapper.builder().build();
  private final JsonNode rules;

  public TeamAssetScanner(Contracts contracts) {
    rules = json.readTree(contracts.resource("platform/rules/team-assets.rules.json"));
  }

  public String version() {
    return rules.path("version").asText();
  }

  private static List<String> strings(JsonNode values) {
    var out = new ArrayList<String>();
    for (var n : values) out.add(n.asText());
    return out;
  }

  private Object sorted(JsonNode node) {
    if (node.isObject()) {
      var map = new TreeMap<String, Object>();
      node.properties().forEach(e -> map.put(e.getKey(), sorted(e.getValue())));
      return map;
    }
    if (node.isArray()) {
      var list = new ArrayList<Object>();
      for (var n : node) list.add(sorted(n));
      return list;
    }
    if (node.isNull()) return null;
    if (node.isTextual()) return node.asText();
    if (node.isBoolean()) return node.asBoolean();
    return node.asLong();
  }

  /** 与 TS 固定键 JSON 一致；只处理已经契约校验的资产值。 */
  public String canonical(Object value) {
    return json.writeValueAsString(sorted(json.valueToTree(value)));
  }

  public String digest(Object value) {
    return Digests.sha256Hex(canonical(value));
  }

  private static boolean matches(String expression, String text) {
    return Pattern.compile(expression, Pattern.CASE_INSENSITIVE | Pattern.MULTILINE)
        .matcher(text)
        .find();
  }

  private int bytes(String text) {
    return text.getBytes(StandardCharsets.UTF_8).length;
  }

  private boolean validUnicode(String text) {
    for (int i = 0; i < text.length(); i++) {
      char c = text.charAt(i);
      if (Character.isHighSurrogate(c)) {
        if (++i >= text.length() || !Character.isLowSurrogate(text.charAt(i))) return false;
      } else if (Character.isLowSurrogate(c)) return false;
    }
    return true;
  }

  private final class Scan {
    final TeamAssetCandidate c;
    final List<AssetFinding> items = new ArrayList<>();
    boolean blocked, overflow;

    Scan(TeamAssetCandidate c) {
      this.c = c;
    }

    void add(String id, String severity, String at, String message, Long line) {
      if (severity.equals("block")) blocked = true;
      if (items.size() < rules.path("limits").path("findings").asInt() - 1)
        items.add(new AssetFinding(id, severity, at, line, message));
      else {
        blocked = true;
        overflow = true;
      }
    }

    void block(String id, String at, String message) {
      add(id, "block", at, message, null);
    }

    void inspect(String text, String at) {
      if (!validUnicode(text) || text.indexOf('\0') >= 0)
        block("PACKAGE_CONTENT", at, "文件超限或不是有效 UTF-8 文本。");
      for (var rule : rules.path("patterns")) {
        var matcher =
            Pattern.compile(
                    rule.path("pattern").asText(), Pattern.CASE_INSENSITIVE | Pattern.MULTILINE)
                .matcher(text);
        while (matcher.find()) {
          if (rule.has("sampleGroup")
              && strings(rules.path("sampleValues"))
                  .contains(matcher.group(rule.path("sampleGroup").asInt()))) continue;
          long line = text.substring(0, matcher.start()).chars().filter(x -> x == '\n').count() + 1;
          add(
              rule.path("id").asText(),
              rule.path("severity").asText(),
              at,
              rule.path("message").asText(),
              line);
        }
      }
      for (var paragraph : text.split("\\r?\\n\\s*\\r?\\n")) {
        boolean network = matches(rules.path("egress").path("commands").asText(), paragraph);
        if (network
            && (matches(rules.path("egress").path("sensitive").asText(), paragraph)
                || strings(rules.path("egress").path("hidden")).stream()
                    .anyMatch(x -> paragraph.toLowerCase(Locale.ROOT).contains(x))))
          block("HIDDEN_EGRESS", at, "同段含敏感读取/隐藏说明与外发命令。");
        var urls =
            Pattern.compile("https?://[^\\s<>\"'`\\\\)\\]]+", Pattern.CASE_INSENSITIVE)
                .matcher(paragraph);
        int count = 0;
        while (urls.find()) {
          count++;
          URI url;
          try {
            url = URI.create(urls.group());
            if (url.getHost() == null) throw new IllegalArgumentException();
          } catch (Exception invalid) {
            block("URL_INVALID", at, "地址格式无效。");
            continue;
          }
          if (url.getUserInfo() != null
              || url.getRawQuery() != null
                  && matches(
                      "(?:^|&)[^=&]*(?:token|key|secret|password)[^=&]*=", url.getRawQuery()))
            block("PLAINTEXT_CREDENTIAL", at, "地址中不得包含鉴权信息。");
          if (network && !c.declaredHosts().contains(url.getHost().toLowerCase(Locale.ROOT)))
            block("UNDECLARED_EGRESS", at, "外发命令包含未声明的目标主机。");
          add("NETWORK_REVIEW", "review", at, "含网络目标，请核对声明的主机与用途。", null);
        }
        if (network && count == 0) add("NETWORK_REVIEW", "review", at, "外发目标由变量决定，请人工检查。", null);
      }
    }

    void named(List<AssetNamedValue> values, String group) {
      var names = new HashSet<String>();
      for (int i = 0; i < values.size(); i++) {
        var v = values.get(i);
        String at = "mcp." + group + "[" + i + "]",
            name = group.equals("headers") ? v.name().toLowerCase(Locale.ROOT) : v.name();
        if (!names.add(name)
            || !v.name().matches("[A-Za-z_][A-Za-z0-9_-]*")
            || matches("[\\r\\n\\x00]", v.binding().value()))
          block("MCP_TEMPLATE", at, "名称重复、无效或值含控制字符。");
        inspect(v.name(), at + ".name");
        if (v.binding().kind().equals("literal"))
          inspect(v.binding().value(), at + ".binding.value");
        if (v.binding().kind().equals("localSecret")
            && c.mcp().secretSlots().stream().noneMatch(s -> s.key().equals(v.binding().value())))
          block("MCP_TEMPLATE", at, "凭据引用必须对应已声明槽。");
        if (v.binding().kind().equals("literal")
            && matches(rules.path("mcp").path("sensitiveNames").asText(), v.name()))
          block("PLAINTEXT_CREDENTIAL", at, "敏感头或环境变量必须使用本机槽。");
        if (v.binding().kind().equals("literal") && v.binding().value().contains("${"))
          block("MCP_TEMPLATE", at, "模板不允许环境插值。");
      }
    }
  }

  /** 报告不回显原文；溢出仍扫描全部，最终阻断而不漏放危险项。 */
  public AssetScanReport scan(TeamAssetCandidate c) {
    var s = new Scan(c);
    var limits = rules.path("limits");
    s.inspect(c.key(), "candidate.key");
    s.inspect(c.title(), "candidate.title");
    s.inspect(c.description(), "candidate.description");
    for (int i = 0; i < c.declaredHosts().size(); i++)
      s.inspect(c.declaredHosts().get(i), "candidate.declaredHosts[" + i + "]");
    if (c.scope().repositoryIds().size() > 20
        || c.scope().kind().equals("workspace") && !c.scope().repositoryIds().isEmpty()
        || c.scope().kind().equals("repositories") && c.scope().repositoryIds().isEmpty())
      s.block("SCOPE", "scope", "适用仓库范围无效。");
    if (c.kind().equals("skill") && c.skill() != null) {
      var files = c.skill().files();
      var seen = new HashSet<String>();
      long total = 0;
      if (files.isEmpty() || files.size() > limits.path("files").asInt())
        s.block("PACKAGE_LIMIT", "skill.files", "文件数量不在允许范围。");
      for (int i = 1; i < files.size(); i++)
        if (files.get(i - 1).path().compareTo(files.get(i).path()) >= 0) {
          s.block("PACKAGE_ORDER", "skill.files", "文件必须按规范路径排序且唯一。");
          break;
        }
      for (int i = 0; i < files.size(); i++) {
        var f = files.get(i);
        String at = "skill.files[" + i + "]", path = f.path();
        var parts = path.split("/", -1);
        String norm = Normalizer.normalize(path, Normalizer.Form.NFC);
        if (!seen.add(norm.toLowerCase(Locale.ROOT))
            || parts.length > limits.path("depth").asInt()
            || !path.equals(norm)
            || matches("[\\\\:\\x00-\\x1f\\x7f]", path)
            || Arrays.stream(parts)
                .anyMatch(
                    p ->
                        p.isEmpty()
                            || p.equals(".")
                            || p.equals("..")
                            || p.endsWith(".")
                            || p.endsWith(" ")
                            || matches("^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\\.|$)", p)))
          s.block("PACKAGE_PATH", at, "路径必须是无重名、无逃逸的规范相对路径。");
        String ext = path.substring(path.lastIndexOf('.') + 1);
        if (!path.equals("SKILL.md")
            && (!path.matches("^(references|scripts|assets)/.*")
                || !strings(rules.path("extensions")).contains(ext)))
          s.block("PACKAGE_TYPE", at, "只允许 SKILL.md 与约定目录中的文本资源。");
        total += bytes(f.text());
        if (bytes(f.text()) > limits.path("fileBytes").asInt())
          s.block("PACKAGE_CONTENT", at, "文件超限或不是有效 UTF-8 文本。");
        if (!f.sha256().equals(Digests.sha256Hex(f.text())))
          s.block("PACKAGE_DIGEST", at, "文件摘要与原文不符。");
        s.inspect(f.path(), at + ".path");
        s.inspect(f.text(), at + ".text");
      }
      if (total > limits.path("packageBytes").asInt() || !c.skill().sha256().equals(digest(files)))
        s.block("PACKAGE_DIGEST_LIMIT", "skill", "包超限或摘要不符。");
      var main = files.stream().filter(f -> f.path().equals("SKILL.md")).findFirst();
      if (main.isEmpty() || bytes(main.get().text()) > limits.path("skillBytes").asInt())
        s.block("SKILL_MANIFEST", "skill", "必须有合规大小的 SKILL.md。");
      else {
        var parsed =
            Pattern.compile("^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n([\\s\\S]+)$")
                .matcher(main.get().text());
        var fields = new HashMap<String, String>();
        boolean valid = parsed.find();
        if (valid)
          for (var line : parsed.group(1).split("\\r?\\n")) {
            var entry =
                Pattern.compile("^(name|description|license|compatibility):[ \\t]*(.+)$")
                    .matcher(line);
            if (!entry.find()
                || fields.containsKey(entry.group(1))
                || matches("^[!&*|>{\\[]", entry.group(2)))
              s.block("SKILL_MANIFEST", "skill", "front matter 只允许唯一的普通单行字符串字段。");
            else {
              String value = entry.group(2);
              if (value.length() > 1
                  && (value.startsWith("\"") && value.endsWith("\"")
                      || value.startsWith("'") && value.endsWith("'")))
                value = value.substring(1, value.length() - 1);
              fields.put(entry.group(1), value);
            }
          }
        if (!valid
            || parsed.group(2).isBlank()
            || !c.key().equals(fields.get("name"))
            || !c.description().equals(fields.get("description")))
          s.block("SKILL_MANIFEST", "skill", "name/description 必须与候选一致，正文不得为空。");
      }
    } else if (c.kind().equals("mcp") && c.mcp() != null) {
      var m = c.mcp();
      if (new HashSet<>(m.secretSlots().stream().map(AssetSecretSlot::key).toList()).size()
          != m.secretSlots().size()) s.block("MCP_TEMPLATE", "mcp.secretSlots", "凭据槽不得重复。");
      if (m.url() != null) s.inspect(m.url(), "mcp.url");
      if (m.executableLabel() != null) s.inspect(m.executableLabel(), "mcp.executableLabel");
      for (int i = 0; i < m.args().size(); i++) s.inspect(m.args().get(i), "mcp.args[" + i + "]");
      for (int i = 0; i < m.secretSlots().size(); i++) {
        s.inspect(m.secretSlots().get(i).key(), "mcp.secretSlots[" + i + "].key");
        s.inspect(m.secretSlots().get(i).description(), "mcp.secretSlots[" + i + "].description");
      }
      s.named(m.headers(), "headers");
      s.named(m.env(), "env");
      if (m.transport().equals("http")) {
        try {
          var url = URI.create(Objects.requireNonNullElse(m.url(), ""));
          String host = url.getHost();
          boolean loop = List.of("localhost", "127.0.0.1", "[::1]").contains(host);
          if (host == null
              || !(url.getScheme().equals("https") || url.getScheme().equals("http") && loop)
              || url.getUserInfo() != null
              || url.getRawQuery() != null
              || url.getRawFragment() != null
              || matches("[\\s\\x00]", m.url())
              || !c.declaredHosts().contains(host)
              || m.executableLabel() != null
              || !m.args().isEmpty()
              || !m.env().isEmpty())
            s.block("MCP_TEMPLATE", "mcp.url", "HTTP 须为已声明 HTTPS/回环地址，无鉴权/query/fragment 或启动参数。");
        } catch (Exception invalid) {
          s.block("MCP_TEMPLATE", "mcp.url", "HTTP 地址无效。");
        }
      } else {
        String label = Objects.requireNonNullElse(m.executableLabel(), "");
        if (m.url() != null
            || !m.headers().isEmpty()
            || !label.matches("[A-Za-z0-9_-]+(?:\\.exe)?")
            || strings(rules.path("mcp").path("bannedExecutables"))
                .contains(label.replaceFirst("(?i)\\.exe$", "").toLowerCase(Locale.ROOT))
            || m.args().stream()
                .anyMatch(
                    a ->
                        strings(rules.path("mcp").path("bannedArguments")).stream()
                                .anyMatch(x -> a.equals(x) || a.startsWith(x + "="))
                            || a.contains("${")
                            || matches("[\\r\\n\\x00]|(?:^|=)(?:[A-Za-z]:|/|\\\\)", a)))
          s.block("MCP_TEMPLATE", "mcp", "stdio 只支持预装直接入口和固定无插值参数。");
      }
      s.add("MCP_REVIEW", "review", "mcp", "请确认目标服务的数据用途或本机程序启动风险。", null);
    } else s.block("ASSET_KIND", "candidate", "候选类型与内容不符。");
    if (s.overflow)
      s.items.add(
          new AssetFinding("REPORT_LIMIT", "block", "candidate", null, "风险项超过报告上限，请缩小或整理包后重新提交。"));
    return new AssetScanReport(
        version(), digest(c), System.currentTimeMillis(), s.blocked ? "blocked" : "pass", s.items);
  }
}
