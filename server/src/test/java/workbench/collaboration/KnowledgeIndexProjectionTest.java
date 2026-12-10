package workbench.collaboration;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import java.util.*;
import org.junit.jupiter.api.Test;
import workbench.collaboration.infrastructure.persistence.KnowledgeStore;
import workbench.collaboration.infrastructure.persistence.KnowledgeStore.IndexDocument;
import workbench.collaboration.infrastructure.search.ElasticsearchMessageStoreAdapter;
import workbench.collaboration.infrastructure.search.KnowledgeIndexProjection;

/**
 * 验证 KnowledgeIndexProjection 在持续满批积压下既不被毒丸阻塞，也不会永久饿死失败项。
 */
class KnowledgeIndexProjectionTest {

  private static List<IndexDocument> makeDocs(int count) {
    var list = new ArrayList<IndexDocument>(count);
    for (int i = 1; i <= count; i++) {
      list.add(
          new IndexDocument(
              i,
              "ws-1",
              "k-" + i,
              1L,
              false,
              "term-" + i,
              "cat",
              "Title " + i,
              "Body " + i));
    }
    return list;
  }

  @Test
  void sustainedFullBatchBacklogStillRetriesFailedItemWithinBoundedCycles() {
    var docs = makeDocs(120);
    var indexedIds = new HashSet<Long>();
    var attempts = new HashMap<Long, Integer>();

    KnowledgeStore store = mock(KnowledgeStore.class);
    when(store.pendingIndex(anyLong(), anyInt()))
        .thenAnswer(
            inv -> {
              long after = inv.getArgument(0);
              int limit = inv.getArgument(1);
              return docs.stream()
                  .filter(d -> d.rowId() > after && !indexedIds.contains(d.rowId()))
                  .limit(limit)
                  .toList();
            });
    doAnswer(
            inv -> {
              IndexDocument doc = inv.getArgument(0);
              indexedIds.add(doc.rowId());
              return null;
            })
        .when(store)
        .markIndexed(any());

    ElasticsearchMessageStoreAdapter search = mock(ElasticsearchMessageStoreAdapter.class);
    when(search.indexKnowledge(anyString(), anyString(), anyLong(), any()))
        .thenAnswer(
            inv -> {
              String kid = inv.getArgument(1);
              long rowId = Long.parseLong(kid.substring(2));
              int count = attempts.merge(rowId, 1, Integer::sum);
              // rowId=1 首次失败，第 2 次重试时恢复成功
              return !(rowId == 1L && count == 1);
            });

    KnowledgeIndexProjection projection = new KnowledgeIndexProjection(store, search);
    for (int round = 0; round < 6; round++) {
      projection.project();
    }

    assertTrue(attempts.getOrDefault(1L, 0) >= 2, "持续满批积压下失败项必须在有界轮次内被重试");
    assertTrue(indexedIds.contains(1L), "恢复正常的失败项必须最终完成 markIndexed");
  }

  @Test
  void poisonItemsDoNotBlockHealthyTrailingItemsAndArePeriodicallyRetried() {
    var docs = makeDocs(48);
    var indexedIds = new HashSet<Long>();
    var attempts = new HashMap<Long, Integer>();

    KnowledgeStore store = mock(KnowledgeStore.class);
    when(store.pendingIndex(anyLong(), anyInt()))
        .thenAnswer(
            inv -> {
              long after = inv.getArgument(0);
              int limit = inv.getArgument(1);
              return docs.stream()
                  .filter(d -> d.rowId() > after && !indexedIds.contains(d.rowId()))
                  .limit(limit)
                  .toList();
            });
    doAnswer(
            inv -> {
              IndexDocument doc = inv.getArgument(0);
              indexedIds.add(doc.rowId());
              return null;
            })
        .when(store)
        .markIndexed(any());

    ElasticsearchMessageStoreAdapter search = mock(ElasticsearchMessageStoreAdapter.class);
    when(search.indexKnowledge(anyString(), anyString(), anyLong(), any()))
        .thenAnswer(
            inv -> {
              String kid = inv.getArgument(1);
              long rowId = Long.parseLong(kid.substring(2));
              attempts.merge(rowId, 1, Integer::sum);
              return rowId > 16L;
            });

    KnowledgeIndexProjection projection = new KnowledgeIndexProjection(store, search);
    for (int round = 0; round < 10; round++) {
      projection.project();
    }

    for (long id = 17L; id <= 48L; id++) {
      assertTrue(indexedIds.contains(id), "健康条目不应被前置毒丸阻塞: rowId=" + id);
    }
    for (long id = 1L; id <= 16L; id++) {
      assertFalse(indexedIds.contains(id));
      assertTrue(attempts.getOrDefault(id, 0) >= 2, "毒丸条目仍应周期性重试: rowId=" + id);
    }
  }
}