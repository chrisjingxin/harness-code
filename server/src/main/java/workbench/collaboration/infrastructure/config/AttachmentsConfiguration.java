package workbench.collaboration.infrastructure.config;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import workbench.collaboration.application.port.AttachmentObjectStore;
import workbench.collaboration.infrastructure.storage.FileAttachmentObjectStore;
import java.nio.file.Path;

/** 附件独立装配；正式部署需显式指定持久卷并与数据库一致备份，不能使用临时目录。 */
@Configuration
public class AttachmentsConfiguration {
    @Bean
    AttachmentObjectStore attachmentObjectStore(@Value("${workbench.attachments.root:./data/attachments}") String root) {
        return new FileAttachmentObjectStore(Path.of(root));
    }
}
