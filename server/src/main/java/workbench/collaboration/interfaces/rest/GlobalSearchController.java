package workbench.collaboration.interfaces.rest;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import workbench.collaboration.application.service.GlobalSearchAppService;
import workbench.collaboration.interfaces.http.ApiResponses;

/** 当前登录用户关键词搜索。复用正式装配的只读服务；身份来自现有 Cookie/Security 边界。 */
@RestController
@RequestMapping("/api/v1/me/search")
public final class GlobalSearchController {
    private final GlobalSearchAppService search;
    public GlobalSearchController(GlobalSearchAppService search) { this.search = search; }
    @PostMapping
    public ResponseEntity<String> search(@RequestBody String body) {
        return ApiResponses.json(200, search.search(CurrentSession.userId(), body));
    }
}
