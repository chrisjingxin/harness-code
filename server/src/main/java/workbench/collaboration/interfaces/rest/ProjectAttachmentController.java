package workbench.collaboration.interfaces.rest;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import workbench.collaboration.application.service.AttachmentAppService;
import workbench.collaboration.interfaces.http.ApiResponses;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/** 共享附件的固定HTTP路径；内容端点使用原始字节，其余沿用用户JSON包络和统一鉴权。 */
@RestController
@RequestMapping("/api/v1/workspaces/{workspaceId}/projects/{projectId}/attachments")
public class ProjectAttachmentController {
    private final AttachmentAppService attachments;
    public ProjectAttachmentController(AttachmentAppService attachments) { this.attachments = attachments; }

    @PostMapping
    public ResponseEntity<String> create(@PathVariable String workspaceId, @PathVariable String projectId, @RequestBody String body) {
        return ApiResponses.json(201, attachments.create(CurrentSession.userId(), workspaceId, projectId, body));
    }
    @GetMapping
    public ResponseEntity<String> list(@PathVariable String workspaceId, @PathVariable String projectId,
            @RequestParam(defaultValue = "") String afterId, @RequestParam(defaultValue = "20") int limit,
            @RequestParam(required = false) String sourceConversationId) {
        return ApiResponses.json(200, attachments.list(CurrentSession.userId(), workspaceId, projectId, afterId, limit, sourceConversationId));
    }
    @GetMapping("/{attachmentId}")
    public ResponseEntity<String> read(@PathVariable String workspaceId, @PathVariable String projectId, @PathVariable String attachmentId) {
        return ApiResponses.json(200, attachments.read(CurrentSession.userId(), workspaceId, projectId, attachmentId));
    }
    @PutMapping(value = "/{attachmentId}/content", consumes = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    public ResponseEntity<String> upload(@PathVariable String workspaceId, @PathVariable String projectId,
            @PathVariable String attachmentId, HttpServletRequest request) throws IOException {
        return ApiResponses.json(200, attachments.upload(CurrentSession.userId(), workspaceId, projectId, attachmentId, request.getInputStream()));
    }
    @GetMapping("/{attachmentId}/content")
    public ResponseEntity<byte[]> download(@PathVariable String workspaceId, @PathVariable String projectId, @PathVariable String attachmentId) {
        var file = attachments.download(CurrentSession.userId(), workspaceId, projectId, attachmentId);
        return ResponseEntity.ok().contentType(MediaType.APPLICATION_OCTET_STREAM).contentLength(file.bytes().length)
                .header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment().filename(file.name(), StandardCharsets.UTF_8).build().toString())
                .header("X-Content-Type-Options", "nosniff").header(HttpHeaders.CACHE_CONTROL, "no-store").body(file.bytes());
    }
    @DeleteMapping("/{attachmentId}")
    public ResponseEntity<Void> delete(@PathVariable String workspaceId, @PathVariable String projectId, @PathVariable String attachmentId) {
        attachments.delete(CurrentSession.userId(), workspaceId, projectId, attachmentId);
        return ResponseEntity.noContent().build();
    }
}
