package workbench.collaboration.application.port;

import java.util.Comparator;
import java.util.List;
import java.util.Map;

/**
 * 只读搜索的内部端口：当前权限快照 → 有限候选 → 当前事实再核对。
 * 不是线上 DTO；只有应用层可把核对后的候选转成最多 160 字的响应。
 */
public interface GlobalSearchReadPort {
    record Workspace(String id, String name, long accessVersion, long memberVersion) {}
    record Project(String id, String workspaceId, String name, long version, long membershipUpdatedAtMs) {}
    record Conversation(String id, String workspaceId, String projectId, String title, String brief,
                        boolean full, boolean stopped, long syncedSequence, long updatedAtMs) {}
    record Scope(String actor, Map<String, Workspace> workspaces, Map<String, Project> projects,
                 Map<String, Conversation> conversations) {}
    /** 升序档位、倒序时间、稳定 ID；不同引擎不比较相关性分数。 */
    record Position(int tier, long updatedAtMs, String key) implements Comparable<Position> {
        @Override public int compareTo(Position other) {
            int tierOrder = Integer.compare(tier, other.tier);
            if (tierOrder != 0) return tierOrder;
            int timeOrder = Long.compare(other.updatedAtMs, updatedAtMs);
            return timeOrder != 0 ? timeOrder : key.compareTo(other.key);
        }
    }
    record Candidate(String source, String key, String workspaceId, String projectId, String objectId,
                     Long sequence, String versionId, long version, String title, String text, Position position) {}
    record Page(List<Candidate> items, String state, String message) {}
    /** after 仅排序位置，不能承载旧权限；读层不能扩大传入 scope。最多 limit 条。 */
    Page read(Scope scope, String source, List<String> terms, Position after, int limit);
    interface Metadata {
        /** 当前账号有效性和成员关系，以 SQL 原事实为准；过滤只收窄。 */
        Scope scope(String actor, String workspaceId, String projectId);
        /** 每个候选回查归属、档位、水位、当前发布版本；失效返回 null。 */
        Candidate recheck(Scope current, Candidate candidate);
    }
    Comparator<Candidate> ORDER = Comparator.comparing(Candidate::position);
}
