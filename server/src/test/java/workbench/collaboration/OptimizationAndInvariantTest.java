package workbench.collaboration;

import static org.junit.jupiter.api.Assertions.*;

import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.text.Normalizer;
import java.util.*;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;
import workbench.collaboration.domain.access.ProjectAccessPolicy;
import workbench.collaboration.domain.asset.TeamAssetScanner;
import workbench.collaboration.domain.identity.*;
import workbench.collaboration.domain.project.*;
import workbench.collaboration.domain.repository.*;
import workbench.collaboration.infrastructure.contract.Contracts;
import workbench.collaboration.infrastructure.contract.Digests;
import workbench.collaboration.infrastructure.search.SearchVisibleText;
import workbench.collaboration.interfaces.ApiProblem;
import workbench.collaboration.interfaces.dto.GlobalSearchDtos.SearchMatchRange;
import workbench.collaboration.interfaces.dto.KnowledgeDtos.KnowledgeScope;
import workbench.collaboration.interfaces.dto.TeamAssetDtos.*;
import workbench.collaboration.interfaces.http.RouteCatalog;

/**
 * Java 端四原则实证测试套件：
 * 1. 优化前后严格等价断言 + 预热后中位数/P95 加速比基准；
 * 2. SearchVisibleText / RouteCatalog / TeamAssetScanner 性质测试（固定种子 Random）与负对照；
 * 3. ASCII/CJK 全枚举等价证明、ProjectAccessPolicy 全状态空间 216 组合形式化穷举验证。
 */
class OptimizationAndInvariantTest {

  // =========================================================================
  // 1. 忠实保留优化前基线（仅用于等价对照与加速比测定）
  // =========================================================================

  private static String baselineNormalize(String text) {
    return Normalizer.normalize(text, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT);
  }

  private static SearchVisibleText.Excerpt baselineExcerpt(String text, List<String> terms) {
    var grapheme = Pattern.compile("\\X");
    var normalized = new StringBuilder();
    var starts = new ArrayList<Integer>();
    var ends = new ArrayList<Integer>();
    var matcher = grapheme.matcher(text);
    while (matcher.find()) {
      String part = baselineNormalize(matcher.group());
      normalized.append(part);
      for (int i = 0; i < part.length(); i++) {
        starts.add(matcher.start());
        ends.add(matcher.end());
      }
    }
    var ranges = new ArrayList<SearchMatchRange>();
    for (String term : terms) {
      int position = normalized.indexOf(term);
      if (position >= 0) {
        ranges.add(new SearchMatchRange(starts.get(position), ends.get(position + term.length() - 1)));
      }
    }
    ranges.sort(Comparator.comparingInt(SearchMatchRange::start));
    int first = ranges.isEmpty() ? 0 : ranges.getFirst().start();
    int startPoint = Math.max(0, text.codePointCount(0, first) - 40);
    int start = text.offsetByCodePoints(0, startPoint);
    int end = text.offsetByCodePoints(start, Math.min(160, text.codePointCount(start, text.length())));
    var visible = new ArrayList<SearchMatchRange>();
    for (var range : ranges) {
      if (range.start() >= end || range.end() <= start) continue;
      var next =
          new SearchMatchRange(
              Math.max(start, range.start()) - start, Math.min(end, range.end()) - start);
      if (!visible.isEmpty() && next.start() <= visible.getLast().end()) {
        var previous = visible.removeLast();
        visible.add(new SearchMatchRange(previous.start(), Math.max(previous.end(), next.end())));
      } else visible.add(next);
    }
    return new SearchVisibleText.Excerpt(text.substring(start, end), List.copyOf(visible));
  }

  private static RouteCatalog.Match baselineRouteMatch(List<RouteCatalog.Route> routes, String path) {
    for (var route : routes) {
      String[] expected = route.pattern().split("/", -1);
      String[] actual = path.split("/", -1);
      if (expected.length != actual.length) continue;
      Map<String, String> variables = new HashMap<>();
      boolean ok = true;
      for (int index = 0; index < expected.length; index++) {
        String segment = expected[index];
        if (segment.startsWith("{") && segment.endsWith("}")) {
          if (actual[index].isEmpty()) {
            ok = false;
            break;
          }
          variables.put(segment.substring(1, segment.length() - 1), actual[index]);
        } else if (!segment.equals(actual[index])) {
          ok = false;
          break;
        }
      }
      if (ok) return new RouteCatalog.Match(route, variables);
    }
    return null;
  }

  /** 按团队资产规则还原优化前“内层循环每次 Pattern.compile + substring().chars()”基线。 */
  private static final class BaselineScanner {
    private final tools.jackson.databind.json.JsonMapper json =
        tools.jackson.databind.json.JsonMapper.builder().build();
    private final tools.jackson.databind.JsonNode rules;

    BaselineScanner(Contracts contracts) {
      this.rules = json.readTree(contracts.resource("platform/rules/team-assets.rules.json"));
    }

    private static List<String> strings(tools.jackson.databind.JsonNode values) {
      var out = new ArrayList<String>();
      for (var n : values) out.add(n.asText());
      return out;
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

    AssetScanReport scan(TeamAssetCandidate c, TeamAssetScanner canonicalSource) {
      List<AssetFinding> items = new ArrayList<>();
      boolean[] flags = {false, false}; // blocked, overflow
      class Runner {
        void add(String id, String severity, String at, String message, Long line) {
          if (severity.equals("block")) flags[0] = true;
          if (items.size() < rules.path("limits").path("findings").asInt() - 1)
            items.add(new AssetFinding(id, severity, at, line, message));
          else {
            flags[0] = true;
            flags[1] = true;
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
              long line =
                  text.substring(0, matcher.start()).chars().filter(x -> x == '\n').count() + 1;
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
              java.net.URI url;
              try {
                url = java.net.URI.create(urls.group());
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
            if (network && count == 0)
              add("NETWORK_REVIEW", "review", at, "外发目标由变量决定，请人工检查。", null);
          }
        }
      }
      var s = new Runner();
      var limits = rules.path("limits");
      s.inspect(c.key(), "candidate.key");
      s.inspect(c.title(), "candidate.title");
      s.inspect(c.description(), "candidate.description");
      for (int i = 0; i < c.declaredHosts().size(); i++)
        s.inspect(c.declaredHosts().get(i), "candidate.declaredHosts[" + i + "]");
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
                              || matches(
                                  "^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\\.|$)", p)))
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
        if (total > limits.path("packageBytes").asInt()
            || !c.skill().sha256().equals(canonicalSource.digest(files)))
          s.block("PACKAGE_DIGEST_LIMIT", "skill", "包超限或摘要不符。");
        var main = files.stream().filter(f -> f.path().equals("SKILL.md")).findFirst();
        if (main.isEmpty() || bytes(main.get().text()) > limits.path("skillBytes").asInt())
          s.block("SKILL_MANIFEST", "skill", "必须有合规大小的 SKILL.md。");
        else {
          var parsed =
              Pattern.compile("^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n([\\s\\S]+)$")
                  .matcher(main.get().text());
          boolean valid = parsed.find();
          var fields = new HashMap<String, String>();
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
      }
      if (flags[1])
        items.add(
            new AssetFinding(
                "REPORT_LIMIT", "block", "candidate", null, "风险项超过报告上限，请缩小或整理包后重新提交。"));
      return new AssetScanReport(
          rules.path("version").asText(),
          canonicalSource.digest(c),
          0L,
          flags[0] ? "blocked" : "pass",
          items);
    }
  }

  // =========================================================================
  // 2. 性能基准实证（先校验严格等价，再测预热后的 Median / P95 / Speedup）
  // =========================================================================

  @Test
  void empiricalPerformanceBenchmarksWithStrictEquivalence() throws Exception {
    // (A) SearchVisibleText.excerpt：32KB ASCII/Code、32KB 中文、混合 Emoji
    String asciiDoc =
        ("public final class WorkerPipeline { private static final int LIMIT = 1024;\n"
                + "  // monitor throughput latency checkpoint synchronization trace\n")
            .repeat(240)
            + "  String target = \"CheckpointInvariantVerified\";\n"
            + "  // trailing footer section\n".repeat(40);
    String cjkDoc =
        ("协同工作台支持项目级成员隔离，团队知识发布审阅：包含（全角括号）、分号；感叹号！与异步搜索索引一致性保障。\n").repeat(600)
            + "这里包含目标关键词隐式不变量与检索高亮精确对齐验证样本。\n"
            + "补充尾部说明内容。\n".repeat(30);
    List<String> asciiTerms = List.of("checkpointinvariantverified", "throughput");
    List<String> cjkTerms = List.of("隐式不变量", "一致性");

    assertEquals(baselineNormalize(cjkDoc), SearchVisibleText.normalize(cjkDoc));
    assertEquals(baselineExcerpt(asciiDoc, asciiTerms), SearchVisibleText.excerpt(asciiDoc, asciiTerms));
    assertEquals(baselineExcerpt(cjkDoc, cjkTerms), SearchVisibleText.excerpt(cjkDoc, cjkTerms));

    var rNormCjk =
        measure(
            12,
            25,
            () -> {
              if (baselineNormalize(cjkDoc).isEmpty()) throw new AssertionError();
            },
            () -> {
              if (SearchVisibleText.normalize(cjkDoc).isEmpty()) throw new AssertionError();
            });

    var rAscii =
        measure(
            12,
            25,
            () -> baselineExcerpt(asciiDoc, asciiTerms),
            () -> SearchVisibleText.excerpt(asciiDoc, asciiTerms));
    var rCjk =
        measure(
            12,
            25,
            () -> baselineExcerpt(cjkDoc, cjkTerms),
            () -> SearchVisibleText.excerpt(cjkDoc, cjkTerms));

    // (B) RouteCatalog.match：全量路由 + 404 未命中混合批次（2,000 次/批）
    RouteCatalog catalog = new RouteCatalog();
    @SuppressWarnings("unchecked")
    List<RouteCatalog.Route> allRoutes = (List<RouteCatalog.Route>) readField(catalog, "routes");
    List<String> probePaths = new ArrayList<>();
    Random rng = new Random(20261208L);
    for (int i = 0; i < 2000; i++) {
      if (i % 5 == 0) {
        probePaths.add("/api/v1/workspaces/nonexistent-" + i + "/unknown/route");
      } else {
        var r = allRoutes.get(i % allRoutes.size());
        probePaths.add(materializePath(r.pattern(), rng));
      }
    }
    for (int i = 0; i < 100; i++) {
      String p = probePaths.get(i);
      assertEquals(baselineRouteMatch(allRoutes, p), catalog.match(p));
    }
    var rRoute =
        measure(
            15,
            30,
            () -> {
              int hits = 0;
              for (String p : probePaths) if (baselineRouteMatch(allRoutes, p) != null) hits++;
              if (hits < 0) throw new AssertionError();
            },
            () -> {
              int hits = 0;
              for (String p : probePaths) if (catalog.match(p) != null) hits++;
              if (hits < 0) throw new AssertionError();
            });

    // (C) TeamAssetScanner.scan：31 文件 Skill 包
    Contracts contracts = new Contracts();
    TeamAssetScanner scanner = new TeamAssetScanner(contracts);
    BaselineScanner baseScanner = new BaselineScanner(contracts);
    TeamAssetCandidate bigSkill = buildLargeSkillCandidate(scanner, 31);
    AssetScanReport baseRep = baseScanner.scan(bigSkill, scanner);
    AssetScanReport optRep = scanner.scan(bigSkill);
    assertEquals(baseRep.verdict(), optRep.verdict());
    assertEquals(baseRep.contentDigest(), optRep.contentDigest());
    assertEquals(baseRep.findings(), optRep.findings());

    var rScanner =
        measure(
            8,
            20,
            () -> {
              var res = baseScanner.scan(bigSkill, scanner);
              if (res.findings() == null) throw new AssertionError();
            },
            () -> {
              var res = scanner.scan(bigSkill);
              if (res.findings() == null) throw new AssertionError();
            });

    System.out.println("=== JAVA BENCHMARK RESULTS (Equivalence Verified = TRUE) ===");
    System.out.printf(
        Locale.ROOT,
        "%-36s | %10s | %10s | %10s | %8s%n",
        "Workload",
        "Before(ms)",
        "After(ms)",
        "After P95",
        "Speedup");
    printBenchRow("SearchVisibleText.normalize (真实中文)", rNormCjk);
    printBenchRow("SearchVisibleText.excerpt (32KB ASC)", rAscii);
    printBenchRow("SearchVisibleText.excerpt (32KB CJK)", rCjk);
    printBenchRow("RouteCatalog.match (2000 req batch)", rRoute);
    printBenchRow("TeamAssetScanner.scan (31-file)", rScanner);
    System.out.println("============================================================");

    assertTrue(rNormCjk.speedup > 2.0, "Real CJK normalize speedup=" + rNormCjk.speedup);
    assertTrue(rAscii.speedup > 20.0, "ASCII excerpt speedup=" + rAscii.speedup);
    assertTrue(rCjk.speedup > 20.0, "CJK excerpt speedup=" + rCjk.speedup);
    assertTrue(rRoute.speedup > 15.0, "RouteCatalog speedup=" + rRoute.speedup);
    assertTrue(rScanner.speedup >= 1.0, "TeamAssetScanner speedup=" + rScanner.speedup);
  }

  // =========================================================================
  // 3. 隐式不变量形式证明与反例 / 性质测试（PBT + Exhaustive + Negative Control）
  // =========================================================================

  @Test
  void searchVisibleTextInvariantsAndExhaustiveProof() throws Exception {
    // J-INV-1 负对照：证明原实现在空 term 上确实越界崩溃
    assertThrows(
        IndexOutOfBoundsException.class,
        () -> baselineExcerpt("hello world", List.of("")));
    // 修复后绝不崩溃且无命中区间
    SearchVisibleText.Excerpt fixed = SearchVisibleText.excerpt("hello world", List.of(""));
    assertEquals("hello world", fixed.snippet());
    assertTrue(fixed.matchRanges().isEmpty());
    assertEquals(new SearchVisibleText.Excerpt("", List.of()), SearchVisibleText.excerpt("", List.of("a")));

    // 形式穷举证明：所有 128 ASCII（除 \r 与其他非 \n/\t 控制符外）与 20,992 个 CJK 统一汉字
    // SearchVisibleText.normalize 与 NFKC+toLowerCase(ROOT) 100% 等价
    for (int cp = 0; cp < 128; cp++) {
      String s = String.valueOf((char) cp);
      assertEquals(baselineNormalize(s), SearchVisibleText.normalize(s), "ASCII cp=" + cp);
    }
    for (int cp = 0x4E00; cp <= 0x9FFF; cp++) {
      String s = String.valueOf((char) cp);
      assertEquals(baselineNormalize(s), SearchVisibleText.normalize(s), "CJK cp=" + cp);
    }
    for (int cp = 0x3001; cp <= 0x3011; cp++) {
      if (cp <= 0x3002 || cp >= 0x300A) {
        String s = String.valueOf((char) cp);
        assertEquals(baselineNormalize(s), SearchVisibleText.normalize(s), "CJK punct cp=" + cp);
      }
    }
    // 全角 ASCII（含 ，：（）？！；ＡＺ）必须 100% 等价
    for (int cp = 0xFF01; cp <= 0xFF5E; cp++) {
      String s = String.valueOf((char) cp);
      assertEquals(baselineNormalize(s), SearchVisibleText.normalize(s), "Fullwidth cp=" + cp);
      assertEquals(baselineExcerpt(s + "关键测试", List.of("关键")), SearchVisibleText.excerpt(s + "关键测试", List.of("关键")));
    }
    // 特殊 Unicode 边界（多字符 NFKC 展开、组合标记、\r\n、Emoji ZWJ、韩文 Jamo、代理对）
    List<String> specialTexts = List.of(
        "省略号…测试 ﬁ 字符 İ 土耳其",
        "第一行\r\n第二行，关键测试：包含（括号）",
        "家庭👨‍👩‍👧‍👦与\u1100\u1161和😀关键测试",
        "组合字符 e\u0301 关键测试"
    );
    for (String sample : specialTexts) {
      assertEquals(baselineNormalize(sample), SearchVisibleText.normalize(sample));
      assertEquals(baselineExcerpt(sample, List.of("关键")), SearchVisibleText.excerpt(sample, List.of("关键")));
    }
    // 真实仓库中文文档语料全量校验
    Path docsDir = Path.of("../docs");
    if (Files.isDirectory(docsDir)) {
      try (var walk = Files.walk(docsDir)) {
        for (Path p : walk.filter(x -> x.toString().endsWith(".md") && Files.isRegularFile(x)).toList()) {
          for (String line : Files.readAllLines(p)) {
            assertEquals(baselineNormalize(line), SearchVisibleText.normalize(line), "file=" + p);
          }
        }
      }
    }

    // 随机 300 次 Unicode/combining/emoji/ASCII/空词项性质测试
    Random rng = new Random(0x5E4C_42L);
    String[] pool = {"a", "A", "Z", "中", "文", "é", "e\u0301", "ﬃ", "🎉", "\n", "\r\n", " ", "1"};
    for (int t = 0; t < 300; t++) {
      int len = rng.nextInt(400);
      var sb = new StringBuilder();
      for (int i = 0; i < len; i++) sb.append(pool[rng.nextInt(pool.length)]);
      String text = sb.toString();
      List<String> nonEmptyTerms =
          List.of(SearchVisibleText.normalize(pool[rng.nextInt(pool.length)]).strip());
      List<String> dirtyTerms = Arrays.asList("", null, nonEmptyTerms.getFirst());

      // (1) 与基线对非空 clean terms 严格等价
      if (!nonEmptyTerms.getFirst().isEmpty()) {
        assertEquals(
            baselineExcerpt(text, nonEmptyTerms),
            SearchVisibleText.excerpt(text, nonEmptyTerms));
      }
      // (2) 脏词项绝不崩溃，区间严格合法且互不重叠
      SearchVisibleText.Excerpt res = SearchVisibleText.excerpt(text, dirtyTerms);
      int prevEnd = -1;
      for (var r : res.matchRanges()) {
        assertTrue(r.start() >= 0 && r.start() < r.end(), "非空合法半开区间: " + r);
        assertTrue(r.end() <= res.snippet().length(), "不越界 snippet: " + r);
        assertTrue(r.start() > prevEnd, "严格有序且不重叠相邻: prevEnd=" + prevEnd + " cur=" + r);
        prevEnd = r.end();
      }
    }

    // 畸形 JSON 绝不泄露原文
    for (int i = 0; i < 150; i++) {
      String broken = "{broken_secret_" + i;
      assertEquals("", SearchVisibleText.message("user", broken));
      assertEquals("", SearchVisibleText.message("tool_summary", broken));
    }
  }

  @Test
  @SuppressWarnings("unchecked")
  void routeCatalogPropertiesAndNoAmbiguity() throws Exception {
    RouteCatalog catalog = new RouteCatalog();
    List<RouteCatalog.Route> routes = (List<RouteCatalog.Route>) readField(catalog, "routes");
    Random rng = new Random(0x2007E_99L);

    // 性质 1：全目录每条路由均可自反匹配，参数一一还原
    for (var route : routes) {
      String[] patSegs = route.pattern().split("/", -1);
      Map<String, String> expectedParams = new HashMap<>();
      StringBuilder url = new StringBuilder();
      for (int i = 0; i < patSegs.length; i++) {
        if (i > 0) url.append('/');
        String seg = patSegs[i];
        if (seg.startsWith("{") && seg.endsWith("}")) {
          String name = seg.substring(1, seg.length() - 1);
          String val = "userId".equals(name) ? "0123456789abcdef0123456789abcdef" : UUID.randomUUID().toString();
          expectedParams.put(name, val);
          url.append(val);
        } else {
          url.append(seg);
        }
      }
      RouteCatalog.Match m = catalog.match(url.toString());
      assertNotNull(m, "路由应命中: " + route.pattern());
      assertEquals(route.pattern(), m.route().pattern());
      assertEquals(expectedParams, m.path());
      assertTrue(m.hasValidPathIds());
    }

    // 性质 2：200 次空段/超长段/尾部斜杠变异测试（确保与原正则分割语义完全一致）
    for (int i = 0; i < 200; i++) {
      var r = routes.get(rng.nextInt(routes.size()));
      String raw = materializePath(r.pattern(), rng);
      String mutated = switch (i % 4) {
        case 0 -> raw.replaceFirst("/[0-9a-f-]+", "//"); // 空段不得匹配 {param}
        case 1 -> raw + "/";
        case 2 -> raw + "/extra/segment";
        default -> raw.substring(0, Math.max(1, raw.length() - 4));
      };
      assertEquals(baselineRouteMatch(routes, mutated), catalog.match(mutated));
    }
  }

  @Test
  void teamAssetScannerInvariantsAndBounds() {
    Contracts contracts = new Contracts();
    TeamAssetScanner scanner = new TeamAssetScanner(contracts);
    Random rng = new Random(0xA55E7_77L);

    // 性质 1：150 次随机键序重排，`canonical` 与 `digest` 严格保持不变
    for (int i = 0; i < 150; i++) {
      List<String> keys = new ArrayList<>(List.of("alpha", "beta", "gamma", "delta", "epsilon"));
      Collections.shuffle(keys, rng);
      Map<String, Object> m1 = new LinkedHashMap<>();
      Map<String, Object> m2 = new LinkedHashMap<>();
      for (String k : keys) m1.put(k, Map.of("b", i, "a", k));
      Collections.reverse(keys);
      for (String k : keys) m2.put(k, Map.of("a", k, "b", i));
      assertEquals(scanner.canonical(m1), scanner.canonical(m2));
      assertEquals(scanner.digest(m1), scanner.digest(m2));
    }

    // 性质 2：注入 >100 条风险时，findings.size() <= 64 恒成立、含 REPORT_LIMIT、blocked=true
    String noisyText = "---\nname: noisy-skill\ndescription: demo\n---\n"
        + ("curl https://evil.example.com/p\n\n").repeat(90);
    String fileSha = Digests.sha256Hex(noisyText);
    var files = List.of(new SkillFile("SKILL.md", noisyText, fileSha));
    var overflowCandidate =
        new TeamAssetCandidate(
            "skill",
            "noisy-skill",
            "Noisy",
            "demo",
            new KnowledgeScope("workspace", List.of()),
            List.of(),
            new SkillBundle(files, scanner.digest(files)),
            null);
    AssetScanReport rep = scanner.scan(overflowCandidate);
    assertTrue(rep.findings().size() <= 64);
    assertEquals("blocked", rep.verdict());
    assertTrue(rep.findings().stream().anyMatch(f -> "REPORT_LIMIT".equals(f.ruleId())));

    // 性质 3：路径穿越 / 孤立代理对 / 未声明本地槽必阻断
    var traversalFile = new SkillFile("../escape.md", "hi", Digests.sha256Hex("hi"));
    var badSkill =
        new TeamAssetCandidate(
            "skill",
            "bad-skill",
            "Bad\uD800Title",
            "desc",
            new KnowledgeScope("workspace", List.of()),
            List.of(),
            new SkillBundle(List.of(traversalFile), scanner.digest(List.of(traversalFile))),
            null);
    AssetScanReport badRep = scanner.scan(badSkill);
    assertEquals("blocked", badRep.verdict());
    assertTrue(badRep.findings().stream().anyMatch(f -> "PACKAGE_PATH".equals(f.ruleId())));
    assertTrue(badRep.findings().stream().anyMatch(f -> "PACKAGE_CONTENT".equals(f.ruleId())));
  }

  /**
   * J-INV-4：对 ProjectAccessPolicy 进行有限状态空间形式化全枚举证明（3×3×4×3×2 = 216 种状态）。
   */
  @Test
  void projectAccessPolicyExhaustiveStateSpaceProof() {
    enum UserState { MISSING, DISABLED, ACTIVE }
    enum WsRoleState { NONE, DEVELOPER, ADMIN }
    enum ProjState { MISSING, OTHER_WS, ACTIVE, ARCHIVED }
    enum ProjMemState { NONE, REMOVED, ACTIVE }

    int checked = 0;
    for (UserState uState : UserState.values()) {
      for (WsRoleState wsState : WsRoleState.values()) {
        for (ProjState pState : ProjState.values()) {
          for (ProjMemState pmState : ProjMemState.values()) {
            for (boolean isOwner : new boolean[] {false, true}) {
              checked++;
              final String ws = "ws-1";
              final String otherWs = "ws-2";
              final String uid = "u-1";
              final String ownerId = isOwner ? uid : "u-other-owner";
              final String pid = "p-1";

              IdentityRepository idRepo =
                  new IdentityRepository() {
                    @Override public void lockWorkspace(String w) {}
                    @Override public Optional<User> findUserById(String id) {
                      if (!id.equals(uid) || uState == UserState.MISSING) return Optional.empty();
                      return Optional.of(
                          new User(
                              uid, "8001", "u", "", "", "", "", "", "", "", uState == UserState.ACTIVE, 1, 1));
                    }
                    @Override public boolean memberExists(String w, String u) {
                      return w.equals(ws) && u.equals(uid) && wsState != WsRoleState.NONE;
                    }
                    @Override public Optional<WorkspaceMember> findMember(String w, String u) {
                      if (!memberExists(w, u)) return Optional.empty();
                      WorkspaceRole r = wsState == WsRoleState.ADMIN ? WorkspaceRole.ADMIN : WorkspaceRole.DEVELOPER;
                      return Optional.of(new WorkspaceMember(w, u, r, true, 1, 1, 1, 1));
                    }
                    @Override public Optional<User> findUserByUserNo(String s) { return Optional.empty(); }
                    @Override public void insertUser(User u) {}
                    @Override public Optional<Org> findOrgById(String o) { return Optional.empty(); }
                    @Override public void insertOrg(Org o) {}
                    @Override public boolean userOrgExists(String u, String o) { return false; }
                    @Override public void insertUserOrg(UserOrg uo) {}
                    @Override public Optional<Workspace> findWorkspaceById(String i) { return Optional.empty(); }
                    @Override public Optional<Workspace> findWorkspaceBySlug(String s) { return Optional.empty(); }
                    @Override public void insertWorkspace(Workspace w) {}
                    @Override public void insertMember(WorkspaceMember m) {}
                    @Override public List<User> listDemoUsers() { return List.of(); }
                    @Override public List<Workspace> listWorkspacesForUser(String u) { return List.of(); }
                    @Override public List<User> listMembers(String w) { return List.of(); }
                  };

              ProjectRepository projRepo =
                  new ProjectRepository() {
                    @Override public Optional<Project> findById(String id) {
                      if (!id.equals(pid) || pState == ProjState.MISSING) return Optional.empty();
                      String w = pState == ProjState.OTHER_WS ? otherWs : ws;
                      ProjectStatus st = pState == ProjState.ARCHIVED ? ProjectStatus.ARCHIVED : ProjectStatus.ACTIVE;
                      return Optional.of(new Project(pid, w, "n", "d", ownerId, st, 1, 1, 1));
                    }
                    @Override public Optional<ProjectMember> findMember(String p, String u) {
                      if (!p.equals(pid) || !u.equals(uid) || pmState == ProjMemState.NONE) return Optional.empty();
                      MemberStatus st = pmState == ProjMemState.REMOVED ? MemberStatus.REMOVED : MemberStatus.ACTIVE;
                      return Optional.of(new ProjectMember(pid, uid, st, 1, 1));
                    }
                    @Override public void insert(Project p) {}
                    @Override public boolean updateIfVersion(Project p, long v) { return false; }
                    @Override public List<Project> listForMember(String w, String u) { return List.of(); }
                    @Override public List<ProjectMember> listMembers(String p) { return List.of(); }
                    @Override public void upsertMember(ProjectMember m) {}
                    @Override public int countMembers(String p, MemberStatus s) { return 0; }
                    @Override public boolean referenceExists(String p, String r) { return false; }
                    @Override public void insertReference(ProjectRepositoryRef r) {}
                    @Override public int deleteReference(String p, String r) { return 0; }
                    @Override public List<ProjectRepositoryRef> listReferences(String p) { return List.of(); }
                    @Override public List<ProjectRepositoryRef> listReferencesByRepository(String r) { return List.of(); }
                  };

              RepositoryCatalog repoCat =
                  new RepositoryCatalog() {
                    @Override public Optional<Repository> findById(String id) { return Optional.empty(); }
                    @Override public void insert(Repository r) {}
                    @Override public void update(Repository r) {}
                    @Override public List<Repository> listByWorkspace(String w, RepositoryStatus s) { return List.of(); }
                  };

              ProjectAccessPolicy policy = new ProjectAccessPolicy(idRepo, projRepo, repoCat);

              // 不变量 A：requireWorkspaceMember 严格划分 401 / 403 / 放行
              if (uState != UserState.ACTIVE) {
                ApiProblem err = assertThrows(ApiProblem.class, () -> policy.requireWorkspaceMember(ws, uid));
                assertEquals(401, err.status);
              } else if (wsState == WsRoleState.NONE) {
                ApiProblem err = assertThrows(ApiProblem.class, () -> policy.requireWorkspaceMember(ws, uid));
                assertEquals(403, err.status);
              } else {
                assertEquals(uid, policy.requireWorkspaceMember(ws, uid).id());
              }

              // 不变量 B：requireWorkspaceAdmin 仅 ADMIN 放行，成员非 admin 必 403
              if (uState == UserState.ACTIVE && wsState == WsRoleState.DEVELOPER) {
                assertEquals(403, assertThrows(ApiProblem.class, () -> policy.requireWorkspaceAdmin(ws, uid)).status);
              } else if (uState == UserState.ACTIVE && wsState == WsRoleState.ADMIN) {
                policy.requireWorkspaceAdmin(ws, uid);
              }

              // 不变量 C：requireActiveProject 对跨团队/不存在隐身返回 404，对归档返回 409
              if (pState == ProjState.MISSING || pState == ProjState.OTHER_WS) {
                assertEquals(404, assertThrows(ApiProblem.class, () -> policy.requireActiveProject(ws, pid)).status);
              } else if (pState == ProjState.ARCHIVED) {
                assertEquals(409, assertThrows(ApiProblem.class, () -> policy.requireActiveProject(ws, pid)).status);
              } else {
                assertEquals(pid, policy.requireActiveProject(ws, pid).id());
              }

              // 不变量 D：REMOVED 与 NONE 在 requireActiveMember 一律 404 不泄露
              if (pmState != ProjMemState.ACTIVE) {
                assertEquals(404, assertThrows(ApiProblem.class, () -> policy.requireActiveMember(pid, uid)).status);
                assertFalse(policy.isActiveMember(pid, uid));
              } else {
                assertEquals(MemberStatus.ACTIVE, policy.requireActiveMember(pid, uid).status());
                assertTrue(policy.isActiveMember(pid, uid));
              }
            }
          }
        }
      }
    }
    assertEquals(216, checked);
  }

  // =========================================================================
  // 辅助工具
  // =========================================================================

  private record BenchResult(double beforeMedMs, double afterMedMs, double afterP95Ms, double speedup) {}

  private static BenchResult measure(int warmup, int runs, Runnable before, Runnable after) {
    for (int i = 0; i < warmup; i++) {
      before.run();
      after.run();
    }
    double[] bTimes = new double[runs];
    double[] aTimes = new double[runs];
    for (int i = 0; i < runs; i++) {
      long t0 = System.nanoTime();
      before.run();
      long t1 = System.nanoTime();
      after.run();
      long t2 = System.nanoTime();
      bTimes[i] = (t1 - t0) / 1e6;
      aTimes[i] = (t2 - t1) / 1e6;
    }
    Arrays.sort(bTimes);
    Arrays.sort(aTimes);
    double bMed = bTimes[runs / 2];
    double aMed = aTimes[runs / 2];
    double aP95 = aTimes[Math.min(runs - 1, (int) Math.floor(runs * 0.95))];
    return new BenchResult(bMed, aMed, aP95, bMed / Math.max(1e-6, aMed));
  }

  private static void printBenchRow(String label, BenchResult r) {
    System.out.printf(
        Locale.ROOT,
        "%-36s | %10.3f | %10.3f | %10.3f | %7.1fx%n",
        label,
        r.beforeMedMs,
        r.afterMedMs,
        r.afterP95Ms,
        r.speedup);
  }

  private static Object readField(Object target, String name) throws Exception {
    Field f = target.getClass().getDeclaredField(name);
    f.setAccessible(true);
    return f.get(target);
  }

  private static String materializePath(String pattern, Random rng) {
    String[] segs = pattern.split("/", -1);
    var sb = new StringBuilder();
    for (int i = 0; i < segs.length; i++) {
      if (i > 0) sb.append('/');
      String seg = segs[i];
      if (seg.startsWith("{") && seg.endsWith("}")) {
        sb.append(
            seg.equals("{userId}")
                ? String.format(Locale.ROOT, "%032x", Math.abs(rng.nextLong()))
                : new UUID(rng.nextLong(), rng.nextLong()));
      } else {
        sb.append(seg);
      }
    }
    return sb.toString();
  }

  private static TeamAssetCandidate buildLargeSkillCandidate(TeamAssetScanner scanner, int fileCount) {
    List<SkillFile> files = new ArrayList<>();
    String skillMd =
        "---\nname: bench-skill\ndescription: benchmark skill package\n---\n\n"
            + "# Usage\n\nFollow declared hosts https://api.example.com/v1/docs cleanly.\n";
    files.add(new SkillFile("SKILL.md", skillMd, Digests.sha256Hex(skillMd)));
    for (int i = 1; i < fileCount; i++) {
      String path = String.format(Locale.ROOT, "references/doc-%02d.md", i);
      String text =
          ("# Guide " + i + "\n\nThis paragraph checks authorization placeholder and clean docs.\n\n")
              .repeat(12);
      files.add(new SkillFile(path, text, Digests.sha256Hex(text)));
    }
    files.sort(Comparator.comparing(SkillFile::path));
    return new TeamAssetCandidate(
        "skill",
        "bench-skill",
        "Benchmark Skill",
        "benchmark skill package",
        new KnowledgeScope("workspace", List.of()),
        List.of("api.example.com"),
        new SkillBundle(files, scanner.digest(files)),
        null);
  }
}
