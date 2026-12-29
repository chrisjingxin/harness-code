/** 对话区公开入口。 */
export { ConversationView } from "./view.js"
export { ConversationComposer } from "./composer.js"
export { ComposerImagesBar, MessageImagesBar } from "./image-attachments.js"
export { preparePastedImage } from "./image-compression.js"
export {
  fitImageAttachmentSize,
  formatImageByteSize,
  formatImageDimensions,
  inferImageMimeFromName,
} from "./image-sizing.js"
export { ConversationToolBlocks } from "./tool-blocks.js"
export { SelectionToolbar, resolveFileSelectionSource } from "./selection-toolbar.js"
export {
  ANNOTATION_BLOCK_HEADER,
  ANNOTATION_SECTION_SEPARATOR,
  composeAnnotatedPrompt,
  computeLineRangeFromOffsets,
  normalizeAnnotationComment,
  normalizeAnnotationSelectedText,
  normalizeAnnotationSourceLabel,
  parseAnnotatedUserMessage,
} from "./annotations-codec.js"
export {
  extractMentionToken,
  applyLeadingSlashCommand,
  insertMentionTrigger,
  mergeAttachmentPaths,
  removeLeadingCommandOnBackspace,
  splitComposerHighlightSegments,
} from "./mention-policy.js"
export type { ComposerHighlightSegment } from "./mention-policy.js"
export type {
  ConversationActions,
  ConversationAvailability,
  ConversationComposerContextBar,
  ConversationComposerView,
  ConversationContextActionItem,
  ConversationContextMenuIcon,
  ConversationContextMenuItem,
  ConversationContextMenuView,
  ConversationDirectoryContextView,
  ConversationDraft,
  ConversationDraftImage,
  ConversationFileCandidate,
  ConversationFileCandidateRequest,
  ConversationFileCandidateResult,
  ConversationFileLineRange,
  ConversationGitContextView,
  ConversationInteractionAnswer,
  ConversationInteractionView,
  ConversationMentionOrigin,
  ConversationMenuItemView,
  ConversationMessageAttachment,
  ConversationViewChange,
  ConversationViewState,
  ConversationReferenceView,
  ConversationSelectionAnnotation,
  ConversationSendResult,
  ConversationMentionCandidate,
  ConversationMentionCandidateResult,
  ConversationMentionGroup,
  ConversationRevealTarget,
  ConversationTimelineActivity,
  ConversationTimelineChange,
  ConversationTimelineEntry,
  ConversationTimelineProps,
  ConversationTimelineScroll,
  ConversationTimelineState,
  ConversationToolBlock,
  ConversationToolDetailView,
  ConversationViewProps,
} from "./types.js"
export { ConversationInteraction } from "./interaction.js"
export { createImagePreviewCache } from "./image-preview-cache.js"
export { extractForkableTurnId, formatAssistantRunSummary } from "./timeline-model.js"
