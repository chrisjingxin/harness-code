package workbench.collaboration.application.port;

import workbench.collaboration.domain.attachment.Attachment;
import java.io.InputStream;
import java.util.function.Supplier;

/**
 * 附件字节存储窄端口；应用服务负责成员资格和数据库事实，实现负责受控路径、完整性及持久写入。
 * 单实例内同一对象的传输、确认和回收串行；互斥期间允许多次短事务，绝不跨传输持数据库锁。
 * 存储故障统一抛 ATTACHMENT_STORAGE_UNAVAILABLE，内容不符抛 ATTACHMENT_CONTENT_MISMATCH。
 */
public interface AttachmentObjectStore {
    /** 对同一内部对象串行执行操作；只接受服务端生成的键，不能传客户端路径。 */
    <T> T exclusive(String objectKey, Supplier<T> operation);

    /** 有界接收、验证、持久化后发布不可变对象；同一摘要重放可恢复数据库确认。 */
    void put(Attachment attachment, InputStream input);

    /** 校验完整对象后返回至多20MiB；调用方在交付或下载前重新核对授权。 */
    byte[] read(Attachment attachment);

    /** 删除完整对象和该预约的中断临时文件；对象不存在也视为成功。 */
    void delete(String objectKey);
}
