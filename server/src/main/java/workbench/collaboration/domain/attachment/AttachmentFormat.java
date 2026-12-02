package workbench.collaboration.domain.attachment;

import workbench.collaboration.interfaces.ApiProblem;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 共享附件的固定格式限制；预约核对文件名/声明类型，传输完成后核对字节。
 * 压缩包仅核对格式头并保存，不解压；此模块不执行内容或病毒扫描。
 */
public final class AttachmentFormat {
    private AttachmentFormat() {}
    private static final Map<String, String> BINARY = Map.of(
            "png", "image/png", "jpg", "image/jpeg", "jpeg", "image/jpeg", "webp", "image/webp",
            "pdf", "application/pdf", "zip", "application/zip", "gz", "application/gzip");
    private static final Map<String, String> TEXT = Map.of(
            "txt", "text/plain", "log", "text/plain", "md", "text/markdown", "csv", "text/csv",
            "json", "application/json", "yaml", "application/yaml", "yml", "application/yaml");
    private static final Set<String> TEXT_TYPES = Set.copyOf(TEXT.values());

    /** 预约拒绝路径、控制字符、未列入允许清单的扩展名和不一致声明。 */
    public static void requireMetadata(String name, String contentType) {
        if (name == null || name.isBlank() || name.codePointCount(0, name.length()) > 180
                || name.equals(".") || name.equals("..") || name.chars().anyMatch(c -> c < 32 || c == 127 || c == '/' || c == '\\')) {
            throw new ApiProblem(400, "INVALID_REQUEST");
        }
        int dot = name.lastIndexOf('.');
        String extension = dot < 0 ? "" : name.substring(dot + 1).toLowerCase(Locale.ROOT);
        String textType = TEXT.get(extension);
        boolean allowed = textType != null
                ? contentType.equals("text/plain") || contentType.equals(textType)
                : contentType.equals(BINARY.get(extension));
        if (!allowed) throw new ApiProblem(415, "ATTACHMENT_TYPE_UNSUPPORTED");
    }

    /** UTF-8文本拒绝空字节；其余类型核对固定格式头，不能用改名绕过允许清单。 */
    public static void requireContent(String type, byte[] bytes) {
        boolean valid;
        if (TEXT_TYPES.contains(type)) {
            try {
                StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                        .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes));
                valid = true;
                for (byte b : bytes) if (b == 0) { valid = false; break; }
            } catch (CharacterCodingException invalidUtf8) { valid = false; }
        } else {
            valid = switch (type) {
                case "image/png" -> starts(bytes, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
                case "image/jpeg" -> starts(bytes, 0xff, 0xd8, 0xff);
                case "image/webp" -> starts(bytes, 0x52, 0x49, 0x46, 0x46) && bytes.length >= 12
                        && bytes[8] == 'W' && bytes[9] == 'E' && bytes[10] == 'B' && bytes[11] == 'P';
                case "application/pdf" -> starts(bytes, 0x25, 0x50, 0x44, 0x46, 0x2d);
                case "application/zip" -> starts(bytes, 0x50, 0x4b, 0x03, 0x04) || starts(bytes, 0x50, 0x4b, 0x05, 0x06)
                        || starts(bytes, 0x50, 0x4b, 0x07, 0x08);
                case "application/gzip" -> starts(bytes, 0x1f, 0x8b, 0x08);
                default -> false;
            };
        }
        if (!valid) throw new ApiProblem(422, "ATTACHMENT_CONTENT_MISMATCH");
    }

    private static boolean starts(byte[] bytes, int... prefix) {
        if (bytes.length < prefix.length) return false;
        for (int i = 0; i < prefix.length; i++) if ((bytes[i] & 255) != prefix[i]) return false;
        return true;
    }
}
