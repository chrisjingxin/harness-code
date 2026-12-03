package workbench.collaboration.application.service;

import java.util.Set;
import workbench.collaboration.interfaces.ApiProblem;

/** 知识与团队资产共用的最小审核守卫；只校验修订和状态，不替各业务发布内容。 */
public final class ProposalTransitions {
  private ProposalTransitions() {}

  public static void revision(long actual, long expected) {
    if (actual != expected) throw new ApiProblem(409, "VERSION_CONFLICT");
  }

  public static void require(String status, String... allowed) {
    if (!Set.of(allowed).contains(status)) throw new ApiProblem(409, "PROPOSAL_STATE_CONFLICT");
  }
}
