package workbench.collaboration.interfaces.rest;

import java.util.*;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import workbench.collaboration.application.service.TeamAssetService;
import workbench.collaboration.interfaces.http.ApiResponses;
import workbench.collaboration.interfaces.http.PageInput;

/** 团队资产的具名用户会话路由；正文/扫描交服务端复核，身份不取自请求字段。 */
@RestController
@RequestMapping("/api/v1/workspaces/{workspaceId}")
public class TeamAssetController {
  private final TeamAssetService service;

  public TeamAssetController(TeamAssetService service) {
    this.service = service;
  }

  private String actor() {
    return CurrentSession.userId();
  }

  @GetMapping("/team-assets")
  public ResponseEntity<String> list(
      @PathVariable String workspaceId,
      @RequestParam(required = false) String kind,
      @RequestParam(defaultValue = "") String q,
      @RequestParam(defaultValue = "published") String state,
      @RequestParam(defaultValue = "") String afterId,
      @RequestParam(required = false) String limit,
      @RequestParam(defaultValue = "all") String scopeMode,
      @RequestParam(defaultValue = "") String repositoryIds) {
    return ApiResponses.json(
        200,
        service.list(
            actor(),
            workspaceId,
            kind,
            q,
            state,
            afterId,
            PageInput.limit(limit),
            scopeMode,
            repositoryIds.isEmpty() ? List.of() : Arrays.asList(repositoryIds.split(","))));
  }

  @GetMapping("/team-assets/{assetId}")
  public ResponseEntity<String> read(
      @PathVariable String workspaceId, @PathVariable String assetId) {
    return ApiResponses.json(200, service.read(actor(), workspaceId, assetId));
  }

  @GetMapping("/team-assets/{assetId}/versions")
  public ResponseEntity<String> versions(
      @PathVariable String workspaceId,
      @PathVariable String assetId,
      @RequestParam(defaultValue = "") String afterId,
      @RequestParam(required = false) String limit) {
    return ApiResponses.json(
        200, service.versions(actor(), workspaceId, assetId, afterId, PageInput.limit(limit)));
  }

  @GetMapping("/team-assets/{assetId}/versions/{versionId}")
  public ResponseEntity<String> version(
      @PathVariable String workspaceId,
      @PathVariable String assetId,
      @PathVariable String versionId) {
    return ApiResponses.json(200, service.version(actor(), workspaceId, assetId, versionId));
  }

  @PostMapping("/team-assets/resolve")
  public ResponseEntity<String> resolve(
      @PathVariable String workspaceId, @RequestBody String body) {
    return ApiResponses.json(200, service.resolve(actor(), workspaceId, body));
  }

  @PostMapping("/team-assets/{assetId}/withdraw")
  public ResponseEntity<String> withdraw(
      @PathVariable String workspaceId, @PathVariable String assetId, @RequestBody String body) {
    return ApiResponses.json(200, service.withdraw(actor(), workspaceId, assetId, body));
  }

  @PostMapping("/team-asset-proposals")
  public ResponseEntity<String> create(@PathVariable String workspaceId, @RequestBody String body) {
    return ApiResponses.json(201, service.create(actor(), workspaceId, body));
  }

  @GetMapping("/team-asset-proposals")
  public ResponseEntity<String> proposals(
      @PathVariable String workspaceId,
      @RequestParam(defaultValue = "mine") String view,
      @RequestParam(required = false) String status,
      @RequestParam(defaultValue = "") String afterId,
      @RequestParam(required = false) String limit) {
    return ApiResponses.json(
        200,
        service.proposals(actor(), workspaceId, view, status, afterId, PageInput.limit(limit)));
  }

  @GetMapping("/team-asset-proposals/{proposalId}")
  public ResponseEntity<String> proposal(
      @PathVariable String workspaceId,
      @PathVariable String proposalId,
      @RequestParam(defaultValue = "") String afterId,
      @RequestParam(required = false) String limit) {
    return ApiResponses.json(
        200,
        service.readProposal(actor(), workspaceId, proposalId, afterId, PageInput.limit(limit)));
  }

  @PatchMapping("/team-asset-proposals/{proposalId}")
  public ResponseEntity<String> edit(
      @PathVariable String workspaceId, @PathVariable String proposalId, @RequestBody String body) {
    return ApiResponses.json(200, service.edit(actor(), workspaceId, proposalId, body));
  }

  @PostMapping("/team-asset-proposals/{proposalId}/submit")
  public ResponseEntity<String> submit(
      @PathVariable String workspaceId, @PathVariable String proposalId, @RequestBody String body) {
    return ApiResponses.json(200, service.action(actor(), workspaceId, proposalId, "submit", body));
  }

  @PostMapping("/team-asset-proposals/{proposalId}/withdraw")
  public ResponseEntity<String> cancel(
      @PathVariable String workspaceId, @PathVariable String proposalId, @RequestBody String body) {
    return ApiResponses.json(
        200, service.action(actor(), workspaceId, proposalId, "withdraw", body));
  }

  @PostMapping("/team-asset-proposals/{proposalId}/review")
  public ResponseEntity<String> review(
      @PathVariable String workspaceId, @PathVariable String proposalId, @RequestBody String body) {
    return ApiResponses.json(200, service.review(actor(), workspaceId, proposalId, body));
  }
}
