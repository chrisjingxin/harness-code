package workbench.collaboration.infrastructure.storage;

import workbench.collaboration.application.port.AttachmentObjectStore;
import workbench.collaboration.domain.attachment.Attachment;
import workbench.collaboration.domain.attachment.AttachmentFormat;
import workbench.collaboration.interfaces.ApiProblem;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.file.*;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.UUID;
import java.util.function.Supplier;

/**
 * 单Java实例的持久目录实现；上游附件服务提供可信元数据，本模块不接受文件名作为路径。
 * 输入 → 同对象互斥 → 同卷临时文件/强制落盘 → 验证长度、摘要、格式 → 不覆盖地发布 → 短事务确认。
 * 数据库未确认前崩溃留下的完整对象可重验；临时文件由该预约重试或到期回收。
 * 多实例互读和目标持久卷恢复未在此实现，不把节点私有目录当作集群存储。
 */
public final class FileAttachmentObjectStore implements AttachmentObjectStore {
    private final Path root;
    private final Object[] locks = new Object[256];

    /** root 必须由服务端配置；启动时拒绝软链目录，不能取自HTTP请求。 */
    public FileAttachmentObjectStore(Path root) {
        this.root = root.toAbsolutePath().normalize();
        for (int i = 0; i < locks.length; i++) locks[i] = new Object();
        try { ensureDirectory(this.root); }
        catch (IOException e) { throw unavailable(); }
    }

    @Override
    public <T> T exclusive(String key, Supplier<T> operation) {
        validateKey(key);
        synchronized (locks[(key.hashCode() & Integer.MAX_VALUE) % locks.length]) { return operation.get(); }
    }

    @Override
    public void put(Attachment attachment, InputStream input) {
        Path temp = null;
        try {
            Path target = target(attachment.objectKey());
            ensureDirectory(target.getParent());
            removeTemps(target);
            temp = target.resolveSibling("." + target.getFileName() + "-" + UUID.randomUUID() + ".upload");
            MessageDigest digest = digest();
            long length = 0;
            try (FileChannel output = FileChannel.open(temp, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE,
                    LinkOption.NOFOLLOW_LINKS)) {
                byte[] buffer = new byte[64 * 1024];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    length += count;
                    if (length > Attachment.MAX_BYTES) throw new ApiProblem(413, "ATTACHMENT_TOO_LARGE");
                    if (length > attachment.sizeBytes()) throw mismatch();
                    digest.update(buffer, 0, count);
                    ByteBuffer block = ByteBuffer.wrap(buffer, 0, count);
                    while (block.hasRemaining()) output.write(block);
                }
                output.force(true);
            }
            if (length != attachment.sizeBytes() || !HexFormat.of().formatHex(digest.digest()).equals(attachment.sha256())) {
                throw mismatch();
            }
            AttachmentFormat.requireContent(attachment.contentType(), readBounded(temp, attachment.sizeBytes()));
            try {
                // 同卷硬链接原子发布且绝不替换已存在对象；不能用可能覆盖目标的原子move。
                Files.createLink(target, temp);
            } catch (FileAlreadyExistsException existing) {
                read(attachment); // 响应丢失或确认前崩溃：现有完整对象必须仍与预约一致。
            }
            syncDirectory(target.getParent());
            syncDirectory(root); // 新建Project目录的父目录项也须持久化，不能只刷文件所在目录。
        } catch (IOException | UnsupportedOperationException e) { throw unavailable(); }
        finally {
            if (temp != null) {
                try { Files.deleteIfExists(temp); } catch (IOException ignored) { /* 到期回收仍会处理。 */ }
            }
        }
    }

    @Override
    public byte[] read(Attachment attachment) {
        try {
            Path file = target(attachment.objectKey());
            byte[] bytes = readBounded(file, attachment.sizeBytes());
            if (!HexFormat.of().formatHex(digest().digest(bytes)).equals(attachment.sha256())) throw unavailable();
            AttachmentFormat.requireContent(attachment.contentType(), bytes);
            return bytes;
        } catch (IOException e) { throw unavailable(); }
    }

    @Override
    public void delete(String key) {
        try {
            Path file = target(key);
            if (!Files.exists(file.getParent(), LinkOption.NOFOLLOW_LINKS)) return;
            requireNoLinks(file.getParent());
            Files.deleteIfExists(file);
            removeTemps(file);
            syncDirectory(file.getParent());
        } catch (IOException e) { throw unavailable(); }
    }

    private Path target(String key) throws IOException {
        validateKey(key);
        requireNoLinks(root);
        Path file = root.resolve(key).normalize();
        requireNoLinks(file.getParent());
        if (Files.isSymbolicLink(file)) throw new IOException("对象不允许软链");
        return file;
    }

    private static void validateKey(String key) {
        if (key == null || !key.matches("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")) {
            throw unavailable();
        }
    }

    private static byte[] readBounded(Path file, long expected) throws IOException {
        if (expected < 1 || expected > Attachment.MAX_BYTES || !Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) {
            throw new IOException("对象不可读取");
        }
        try (InputStream input = Files.newInputStream(file, LinkOption.NOFOLLOW_LINKS)) {
            byte[] bytes = input.readNBytes((int) expected + 1);
            if (bytes.length != expected) throw new IOException("对象长度不符");
            return bytes;
        }
    }

    private static void ensureDirectory(Path directory) throws IOException {
        requireNoLinks(directory);
        Files.createDirectories(directory);
        requireNoLinks(directory);
    }

    private static void requireNoLinks(Path path) throws IOException {
        for (Path part = path; part != null; part = part.getParent()) {
            if (Files.isSymbolicLink(part)) throw new IOException("目录不允许软链");
        }
    }

    private static void removeTemps(Path target) throws IOException {
        try (DirectoryStream<Path> files = Files.newDirectoryStream(target.getParent(), "." + target.getFileName() + "-*.upload")) {
            for (Path temp : files) Files.delete(temp);
        }
    }

    private static void syncDirectory(Path directory) throws IOException {
        try (FileChannel channel = FileChannel.open(directory, StandardOpenOption.READ)) { channel.force(true); }
    }

    private static MessageDigest digest() {
        try { return MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException e) { throw new IllegalStateException("运行时缺少SHA-256", e); }
    }
    private static ApiProblem mismatch() { return new ApiProblem(422, "ATTACHMENT_CONTENT_MISMATCH"); }
    private static ApiProblem unavailable() { return new ApiProblem(503, "ATTACHMENT_STORAGE_UNAVAILABLE"); }
}
