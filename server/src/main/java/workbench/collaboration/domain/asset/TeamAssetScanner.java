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
  private static final Pattern PARAGRAPH_SPLIT_RE = Pattern.compile("\\r?\\n\\s*\\r?\\n");
  private static final Pattern LINE_SPLIT_RE = Pattern.compile("\\r?\\n");
  private static final Pattern URL_HTTP_RE =
      Pattern.compile("https?://[^\\s<>\"'`\\\\)\\]]+", Pattern.CASE_INSENSITIVE);
  private static final Pattern URL_CREDENTIAL_QUERY_RE =
      Pattern.compile(
          "(?:^|&)[^=&]*(?:token|key|secret|password)[^=&]*=",
          Pattern.CASE_INSENSITIVE | Pattern.MULTILINE);
  private static final Pattern MCP_NAME_RE = Pattern.compile("[A-Za-z_][A-Za-z0-9_-]*");
  private static final Pattern CONTROL_OR_NL_RE =
      Pattern.compile("[\\r\\n\\x00]", Pattern.CASE_INSENSITIVE | Pattern.MULTILINE);
  private static final Pattern PATH_FORBIDDEN_RE =
      Pattern.compile("[\\\\:\\x00-\\x1f\\x7f]", Pattern.CASE_INSENSITIVE | Pattern.MULTILINE);
  private static final Pattern WINDOWS_RESERVED_RE =
      Pattern.compile(
          "^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\\.|$)",
          Pattern.CASE_INSENSITIVE | Pattern.MULTILINE);
  private static final Pattern ALLOWED_DIR_RE = Pattern.compile("^(references|scripts|assets)/.*");
  private static final Pattern FRONT_MATTER_RE =
      Pattern.compile("^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n([\\s\\S]+)$");
  private static final Pattern FRONT_MATTER_ENTRY_RE =
      Pattern.compile("^(name|description|license|compatibility):[ \\t]*(.+)$");
  private static final Pattern YAML_SPECIAL_PREFIX_RE =
      Pattern.compile("^[!&*|>{\\[]", Pattern.CASE_INSENSITIVE | Pattern.MULTILINE);
  private static final Pattern MCP_WHITESPACE_NUL_RE =
      Pattern.compile("[\\s\\x00]", Pattern.CASE_INSENSITIVE | Pattern.MULTILINE);
  private static final Pattern MCP_EXE_LABEL_RE = Pattern.compile("[A-Za-z0-9_-]+(?:\\.exe)?");
  private static final Pattern EXE_SUFFIX_RE = Pattern.compile("(?i)\\.exe$");
  private static final Pattern MCP_BANNED_ARG_PATH_RE =
      Pattern.compile(
          "[\\r\\n\\x00]|(?:^|=)(?:[A-Za-z]:|/|\\\\)",
          Pattern.CASE_INSENSITIVE | Pattern.MULTILINE);

  private record CompiledRule(
      String id, String severity, int sampleGroup, String message, Pattern pattern) {}

  private final JsonMapper json = JsonMapper.builder().build();
  private final String rulesVersion;
  private final int maxFindings;
  private final int maxFiles;
  private final int maxDepth;
  private final int maxFileBytes;
  private final int maxPackageBytes;
  private final int maxSkillBytes;
  private final Set<String> sampleValues;
  private final Set<String> extensions;
  private final List<CompiledRule> compiledPatterns;
  private final Pattern egressCommands;
  private final Pattern egressSensitive;
  private final List<String> egressHidden;
  private final Pattern mcpSensitiveNames;
  private final Set<String> bannedExecutables;
  private final List<String> bannedArguments;

  public TeamAssetScanner(Contracts contracts) {
    JsonNode rules = json.readTree(contracts.resource("platform/rules/team-assets.rules.json"));
    this.rulesVersion = rules.path("version").asText();
    JsonNode limits = rules.path("limits");
    this.maxFindings = limits.path("findings").asInt();
    this.maxFiles = limits.path("files").asInt();
    this.maxDepth = limits.path("depth").asInt();
    this.maxFileBytes = limits.path("fileBytes").asInt();
    this.maxPackageBytes = limits.path("packageBytes").asInt();
    this.maxSkillBytes = limits.path("skillBytes").asInt();
    this.sampleValues = Set.copyOf(strings(rules.path("sampleValues")));
    this.extensions = Set.copyOf(strings(rules.path("extensions")));
    var compiled = new ArrayList<CompiledRule>();
    for (var rule : rules.path("patterns")) {
      int sampleGroup = rule.has("sampleGroup") ? rule.path("sampleGroup").asInt() : -1;
      compiled.add(
          new CompiledRule(
              rule.path("id").asText(),
              rule.path("severity").asText(),
              sampleGroup,
              rule.path("message").asText(),
              Pattern.compile(
                  rule.path("pattern").asText(), Pattern.CASE_INSENSITIVE | Pattern.MULTILINE)));
    }
    this.compiledPatterns = List.copyOf(compiled);
    JsonNode egress = rules.path("egress");
    this.egressCommands =
        Pattern.compile(
            egress.path("commands").asText(), Pattern.CASE_INSENSITIVE | Pattern.MULTILINE);
    this.egressSensitive =
        Pattern.compile(
            egress.path("sensitive").asText(), Pattern.CASE_INSENSITIVE | Pattern.MULTILINE);
    this.egressHidden = List.copyOf(strings(egress.path("hidden")));
    JsonNode mcp = rules.path("mcp");
    this.mcpSensitiveNames =
        Pattern.compile(
            mcp.path("sensitiveNames").asText(), Pattern.CASE_INSENSITIVE | Pattern.MULTILINE);
    this.bannedExecutables = Set.copyOf(strings(mcp.path("bannedExecutables")));
    this.bannedArguments = List.copyOf(strings(mcp.path("bannedArguments")));
  }

  public String version() {
    return rulesVersion;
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

  private static boolean containsHttpIgnoreCase(String text) {
    int limit = text.length() - 4;
    for (int i = 0; i <= limit; i++) {
      char c = text.charAt(i);
      if (c == 'h' || c == 'H') {
        char c1 = text.charAt(i + 1);
        char c2 = text.charAt(i + 2);
        char c3 = text.charAt(i + 3);
        if ((c1 == 't' || c1 == 'T')
            && (c2 == 't' || c2 == 'T')
            && (c3 == 'p' || c3 == 'P')) {
          return true;
        }
      }
    }
    return false;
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
    Set<String> declaredSecretSlots;
    boolean blocked, overflow;

    Scan(TeamAssetCandidate c) {
      this.c = c;
    }

    void add(String id, String severity, String at, String message, Long line) {
      if (severity.equals("block")) blocked = true;
      if (items.size() < maxFindings - 1)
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
      for (var rule : compiledPatterns) {
        var matcher = rule.pattern().matcher(text);
        long line = 1;
        int countedUpTo = 0;
        while (matcher.find()) {
          if (rule.sampleGroup() >= 0 && sampleValues.contains(matcher.group(rule.sampleGroup())))
            continue;
          int start = matcher.start();
          for (int p = countedUpTo; p < start; p++) {
            if (text.charAt(p) == '\n') line++;
          }
          countedUpTo = start;
          add(rule.id(), rule.severity(), at, rule.message(), line);
        }
      }
      for (var paragraph : PARAGRAPH_SPLIT_RE.split(text, 0)) {
        boolean network = egressCommands.matcher(paragraph).find();
        if (network) {
          boolean hiddenMatch = egressSensitive.matcher(paragraph).find();
          if (!hiddenMatch && !egressHidden.isEmpty()) {
            String lowerParagraph = paragraph.toLowerCase(Locale.ROOT);
            for (String h : egressHidden) {
              if (lowerParagraph.contains(h)) {
                hiddenMatch = true;
                break;
              }
            }
          }
          if (hiddenMatch) block("HIDDEN_EGRESS", at, "同段含敏感读取/隐藏说明与外发命令。");
        }
        int count = 0;
        if (containsHttpIgnoreCase(paragraph)) {
          var urls = URL_HTTP_RE.matcher(paragraph);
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
                    && URL_CREDENTIAL_QUERY_RE.matcher(url.getRawQuery()).find())
              block("PLAINTEXT_CREDENTIAL", at, "地址中不得包含鉴权信息。");
            if (network && !c.declaredHosts().contains(url.getHost().toLowerCase(Locale.ROOT)))
              block("UNDECLARED_EGRESS", at, "外发命令包含未声明的目标主机。");
            add("NETWORK_REVIEW", "review", at, "含网络目标，请核对声明的主机与用途。", null);
          }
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
            || !MCP_NAME_RE.matcher(v.name()).matches()
            || CONTROL_OR_NL_RE.matcher(v.binding().value()).find())
          block("MCP_TEMPLATE", at, "名称重复、无效或值含控制字符。");
        inspect(v.name(), at + ".name");
        boolean literal = v.binding().kind().equals("literal");
        if (literal) inspect(v.binding().value(), at + ".binding.value");
        if (v.binding().kind().equals("localSecret")
            && (declaredSecretSlots == null
                || !declaredSecretSlots.contains(v.binding().value())))
          block("MCP_TEMPLATE", at, "凭据引用必须对应已声明槽。");
        if (literal && mcpSensitiveNames.matcher(v.name()).find())
          block("PLAINTEXT_CREDENTIAL", at, "敏感头或环境变量必须使用本机槽。");
        if (literal && v.binding().value().contains("${"))
          block("MCP_TEMPLATE", at, "模板不允许环境插值。");
      }
    }
  }

  /** 报告不回显原文；溢出仍扫描全部，最终阻断而不漏放危险项。 */
  public AssetScanReport scan(TeamAssetCandidate c) {
    var s = new Scan(c);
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
      if (files.isEmpty() || files.size() > maxFiles)
        s.block("PACKAGE_LIMIT", "skill.files", "文件数量不在允许范围。");
      for (int i = 1; i < files.size(); i++)
        if (files.get(i - 1).path().compareTo(files.get(i).path()) >= 0) {
          s.block("PACKAGE_ORDER", "skill.files", "文件必须按规范路径排序且唯一。");
          break;
        }
      int mainBytes = -1;
      SkillFile mainFile = null;
      for (int i = 0; i < files.size(); i++) {
        var f = files.get(i);
        String at = "skill.files[" + i + "]", path = f.path();
        var parts = path.split("/", -1);
        String norm = Normalizer.normalize(path, Normalizer.Form.NFC);
        boolean badPart = false;
        for (var p : parts) {
          if (p.isEmpty()
              || p.equals(".")
              || p.equals("..")
              || p.endsWith(".")
              || p.endsWith(" ")
              || WINDOWS_RESERVED_RE.matcher(p).find()) {
            badPart = true;
            break;
          }
        }
        if (!seen.add(norm.toLowerCase(Locale.ROOT))
            || parts.length > maxDepth
            || !path.equals(norm)
            || PATH_FORBIDDEN_RE.matcher(path).find()
            || badPart)
          s.block("PACKAGE_PATH", at, "路径必须是无重名、无逃逸的规范相对路径。");
        String ext = path.substring(path.lastIndexOf('.') + 1);
        boolean isMain = path.equals("SKILL.md");
        if (!isMain && (!ALLOWED_DIR_RE.matcher(path).matches() || !extensions.contains(ext)))
          s.block("PACKAGE_TYPE", at, "只允许 SKILL.md 与约定目录中的文本资源。");
        int fileBytes = bytes(f.text());
        total += fileBytes;
        if (fileBytes > maxFileBytes)
          s.block("PACKAGE_CONTENT", at, "文件超限或不是有效 UTF-8 文本。");
        if (isMain && mainFile == null) {
          mainFile = f;
          mainBytes = fileBytes;
        }
        if (!f.sha256().equals(Digests.sha256Hex(f.text())))
          s.block("PACKAGE_DIGEST", at, "文件摘要与原文不符。");
        s.inspect(f.path(), at + ".path");
        s.inspect(f.text(), at + ".text");
      }
      if (total > maxPackageBytes || !c.skill().sha256().equals(digest(files)))
        s.block("PACKAGE_DIGEST_LIMIT", "skill", "包超限或摘要不符。");
      if (mainFile == null || mainBytes > maxSkillBytes)
        s.block("SKILL_MANIFEST", "skill", "必须有合规大小的 SKILL.md。");
      else {
        var parsed = FRONT_MATTER_RE.matcher(mainFile.text());
        var fields = new HashMap<String, String>();
        boolean valid = parsed.find();
        if (valid)
          for (var line : LINE_SPLIT_RE.split(parsed.group(1), 0)) {
            var entry = FRONT_MATTER_ENTRY_RE.matcher(line);
            if (!entry.find()
                || fields.containsKey(entry.group(1))
                || YAML_SPECIAL_PREFIX_RE.matcher(entry.group(2)).find())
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
      var slotKeys = new HashSet<String>(Math.max(4, m.secretSlots().size() * 2));
      for (var slot : m.secretSlots()) slotKeys.add(slot.key());
      if (slotKeys.size() != m.secretSlots().size())
        s.block("MCP_TEMPLATE", "mcp.secretSlots", "凭据槽不得重复。");
      s.declaredSecretSlots = slotKeys;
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
              || MCP_WHITESPACE_NUL_RE.matcher(m.url()).find()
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
        boolean badArg = false;
        for (String a : m.args()) {
          for (String banned : bannedArguments) {
            if (a.equals(banned) || a.startsWith(banned + "=")) {
              badArg = true;
              break;
            }
          }
          if (badArg || a.contains("${") || MCP_BANNED_ARG_PATH_RE.matcher(a).find()) {
            badArg = true;
            break;
          }
        }
        if (m.url() != null
            || !m.headers().isEmpty()
            || !MCP_EXE_LABEL_RE.matcher(label).matches()
            || bannedExecutables.contains(
                EXE_SUFFIX_RE.matcher(label).replaceFirst("").toLowerCase(Locale.ROOT))
            || badArg)
          s.block("MCP_TEMPLATE", "mcp", "stdio 只支持预装直接入口和固定无插值参数。");
      }
      s.add("MCP_REVIEW", "review", "mcp", "请确认目标服务的数据用途或本机程序启动风险。", null);
    } else s.block("ASSET_KIND", "candidate", "候选类型与内容不符。");
    if (s.overflow)
      s.items.add(
          new AssetFinding("REPORT_LIMIT", "block", "candidate", null, "风险项超过报告上限，请缩小或整理包后重新提交。"));
    return new AssetScanReport(
        rulesVersion, digest(c), System.currentTimeMillis(), s.blocked ? "blocked" : "pass", s.items);
  }
}
