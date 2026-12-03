-- 协作中继服务单文件 DDL（HC-211，方案 D7）
-- 唯一建表依据：应用从不执行 DDL，启动时只读核对本文件声明的全部表与关键列。
--
-- 团队数据库规范落实说明：
-- 1. 全表 utf8mb4 + utf8mb4_unicode_ci；id 类关联列统一覆写 ascii_bin（规则 15 跨表一致）。
-- 2. 主键统一 id BIGINT UNSIGNED AUTO_INCREMENT（规则 2/3）；
--    业务标识列带实体前缀（user_id/workspace_id/…），UUID 仅作唯一业务索引。
-- 3. 时间列统一 DATETIME(3) 毫秒精度（规则 10），按应用当前时区写入；
--    DATETIME 不存时区，JDBC 会话时区必须与应用时区一致。
-- 4. 低基数状态列统一 TINYINT UNSIGNED 数值码（规则 9），枚举词见列注释。
-- 5. 全部列 NOT NULL（规则 6）：可空语义以 '' 空串哨兵表达"未绑定/未生成"。
-- 6. 索引命名 uk_字段名 / idx_字段名（规则 5）；无外键/触发器/过程/视图（规则 18/19）。
-- 7. remote_url 唯一约束落到 SHA-256 摘要列：前缀索引会产生 >255 字符误冲突。
-- 8. DATETIME(3) 由应用写入；禁止依赖 CURRENT_TIMESTAMP 隐式默认值。
--
-- 状态数值码约定：TINYINT 从 1 起编，0 保留给"未知/哨兵"含义，不使用。

-- ============ 身份与团队 ============

CREATE TABLE wb_user (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '用户全局唯一业务标识(32位无横杠UUID)',
  user_no VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '员工工号/一号通标识(如 80278667，未绑定为空串)',
  user_name VARCHAR(80) NOT NULL COMMENT '用户名称',
  photo VARCHAR(255) NOT NULL DEFAULT '' COMMENT '用户头像URL(未设置为空串)',
  org_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '所属内部机构ID(空串表示未绑定)',
  org_no VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '所属外部机构ID(空串表示未绑定)',
  org_name VARCHAR(128) NOT NULL DEFAULT '' COMMENT '所属机构名称',
  org_path_id VARCHAR(1024) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '内部机构路径ID',
  org_path_no VARCHAR(1024) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '外部机构路径ID',
  org_path_name VARCHAR(1024) NOT NULL DEFAULT '' COMMENT '机构路径名称',
  enabled TINYINT UNSIGNED NOT NULL COMMENT '账号是否启用：0=停用,1=启用',
  created_at DATETIME(3) NOT NULL COMMENT '创建时间',
  updated_at DATETIME(3) NOT NULL COMMENT '最近更新时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_user_id (user_id),
  KEY idx_user_no (user_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='用户账号表';

CREATE TABLE wb_user_org (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '用户全局唯一业务标识(32位无横杠UUID)',
  position_type TINYINT UNSIGNED NOT NULL COMMENT '岗位类型：1=主岗,2=兼岗(对应原系统 0/1)',
  org_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '内部机构ID',
  org_no VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '外部/租户机构ID',
  org_name VARCHAR(128) NOT NULL COMMENT '机构名称',
  org_path_id VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '内部机构路径ID',
  org_path_no VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '外部机构路径ID',
  org_path_name VARCHAR(512) NOT NULL DEFAULT '' COMMENT '机构路径名称',
  status TINYINT UNSIGNED NOT NULL COMMENT '关系状态：1=有效,2=无效(对应原系统 0/3)',
  created_at DATETIME(3) NOT NULL COMMENT '创建时间',
  updated_at DATETIME(3) NOT NULL COMMENT '最近更新时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_user_id_org_id (user_id, org_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='用户和机构关系表';

CREATE TABLE wb_org (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  org_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '内部机构ID',
  org_no VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '外部/一号通机构ID',
  org_name VARCHAR(128) NOT NULL COMMENT '机构名称',
  parent_org_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '内部父级机构ID(根机构为空串)',
  parent_org_no VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '外部父级机构ID(根机构为空串)',
  parent_org_name VARCHAR(256) NOT NULL DEFAULT '' COMMENT '父级机构名称',
  path_id VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '内部机构路径ID',
  path_no VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '外部机构路径ID',
  path_name VARCHAR(512) NOT NULL DEFAULT '' COMMENT '机构路径名称',
  is_leaf TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '是否叶子机构：0=否,1=是',
  created_at DATETIME(3) NOT NULL COMMENT '创建时间',
  updated_at DATETIME(3) NOT NULL COMMENT '最近更新时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_org_id (org_id),
  UNIQUE KEY uk_org_no (org_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='一号通机构信息表';

CREATE TABLE wb_workspace (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '工作区全局唯一业务标识(UUID)',
  slug VARCHAR(40) NOT NULL COMMENT 'URL 友好短路径标识',
  name VARCHAR(80) NOT NULL COMMENT '工作区展示名称',
  creator_user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '已核实的创建者，未知为空',
  access_version BIGINT NOT NULL DEFAULT 1 COMMENT '团队成员权限修订号',
  created_at DATETIME(3) NOT NULL COMMENT '创建时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_workspace_id (workspace_id),
  UNIQUE KEY uk_slug (slug)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='工作区(团队)表';

CREATE TABLE wb_workspace_member (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '所属工作区标识',
  user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '成员用户标识',
  role TINYINT UNSIGNED NOT NULL COMMENT '1管理员，2开发者，0待显式初始化',
  status TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '1在册，2移出保留历史',
  version BIGINT NOT NULL DEFAULT 1 COMMENT '成员修订号',
  updated_at DATETIME(3) NOT NULL COMMENT '成员修改时间',
  left_at DATETIME(3) NOT NULL COMMENT '移出时间，在册取加入时间',
  created_at DATETIME(3) NOT NULL COMMENT '加入时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_workspace_id_user_id (workspace_id, user_id),
  KEY idx_workspace_status_role (workspace_id, status, role),
  KEY idx_user_id_workspace_id (user_id, workspace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='工作区成员关联表';

-- ============ 团队仓库目录（D3：团队级资产） ============

CREATE TABLE wb_repository (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  repository_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '仓库全局唯一业务标识(UUID)',
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '所属团队标识',
  name VARCHAR(120) NOT NULL COMMENT '目录显示名',
  remote_url VARCHAR(512) NOT NULL COMMENT '远端仓库地址',
  remote_url_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'remote_url 的 SHA-256(团队内唯一，替代前缀索引)',
  default_branch VARCHAR(128) NOT NULL COMMENT '默认分支名',
  status TINYINT UNSIGNED NOT NULL COMMENT '目录状态：1=active,2=archived',
  created_by_user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '登记者用户标识',
  owner_user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '当前负责人，空为待认领',
  version BIGINT NOT NULL DEFAULT 1 COMMENT '仓库修订号',
  created_at DATETIME(3) NOT NULL COMMENT '登记时间',
  updated_at DATETIME(3) NOT NULL COMMENT '最近修改时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_repository_id (repository_id),
  UNIQUE KEY uk_workspace_id_remote_url_sha256 (workspace_id, remote_url_sha256),
  KEY idx_workspace_id_status (workspace_id, status),
  KEY idx_workspace_owner (workspace_id, owner_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='团队仓库目录表';

-- ============ 业务项目与成员 ============

CREATE TABLE wb_project (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '项目全局唯一业务标识(UUID)',
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '所属团队标识',
  name VARCHAR(80) NOT NULL COMMENT '项目显示名',
  description VARCHAR(2000) NOT NULL COMMENT '项目说明',
  owner_user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '项目负责人用户标识',
  status TINYINT UNSIGNED NOT NULL COMMENT '项目状态：1=active,2=archived',
  version BIGINT NOT NULL DEFAULT 1 COMMENT '乐观并发版本号，创建为1，每次CAS写入+1',
  created_at DATETIME(3) NOT NULL COMMENT '创建时间',
  updated_at DATETIME(3) NOT NULL COMMENT '最近修改时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_project_id (project_id),
  KEY idx_workspace_id_status (workspace_id, status),
  KEY idx_owner_user_id (owner_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='业务项目表';

CREATE TABLE wb_project_member (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '所属项目标识',
  user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '成员用户标识',
  status TINYINT UNSIGNED NOT NULL COMMENT '成员状态：1=active,2=removed(移出保留不删,D9)',
  created_at DATETIME(3) NOT NULL COMMENT '首次加入时间(回active保留原值)',
  updated_at DATETIME(3) NOT NULL COMMENT '状态最近变更时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_project_id_user_id (project_id, user_id),
  KEY idx_user_id_status (user_id, status),
  KEY idx_project_id_created_at (project_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='项目成员关联表';

CREATE TABLE wb_project_repository (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '引用方项目标识',
  repository_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '被引用的团队仓库标识',
  created_at DATETIME(3) NOT NULL COMMENT '引用建立时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_project_id_repository_id (project_id, repository_id),
  KEY idx_repository_id (repository_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='项目仓库引用表';

-- ============ 会话（新形态：owner 固定 + 项目归属 + 简报 + 已同步序号） ============

CREATE TABLE wb_conversation (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  conversation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '会话全局唯一业务标识(UUID)',
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '所属工作区标识',
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '所属业务项目标识',
  owner_user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '会话主人用户标识(创建者,固定不变)',
  agent_config_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '绑定的Agent配置标识(''表示未绑定)',
  task_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '关联任务卡片标识(''表示无,HC-212写入)',
  status TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '会话状态：1=idle,2=running,3=waiting_approval,4=error',
  title VARCHAR(120) NOT NULL COMMENT '会话标题',
  brief_text VARCHAR(2000) NOT NULL DEFAULT '' COMMENT '最近简报正文(''表示无简报)',
  brief_source TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '简报来源：1=rule,2=agent(agent为B1预留)',
  brief_updated_at DATETIME(3) NOT NULL COMMENT '简报最近更新时间(登记时取created_at基线)',
  synced_sequence BIGINT NOT NULL DEFAULT 0 COMMENT '已确认的最大已上传消息序号(单调水位)',
  native_session_id VARCHAR(512) NOT NULL DEFAULT '' COMMENT '绑定的底层Agent本地会话标识(''表示未绑定)',
  share_mode TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '团队共享档位: 1=full(全文同步) 2=summary_only(仅简报)',
  share_status TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '共享状态: 1=active(持续同步) 2=stopped(已停止共享)',
  stopped_at DATETIME(3) NOT NULL COMMENT '停止共享时间(active时等于created_at)',
  created_at DATETIME(3) NOT NULL COMMENT '创建时间',
  updated_at DATETIME(3) NOT NULL COMMENT '最近修改时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_conversation_id (conversation_id),
  KEY idx_project_id_updated_at_conversation_id (project_id, updated_at, conversation_id),
  KEY idx_owner_user_id_updated_at_conversation_id (owner_user_id, updated_at, conversation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='项目内会话头表';

-- 会话涉及仓库（D3：必须是项目引用集合的子集，登记时写入后不再变更）
CREATE TABLE wb_conversation_repository (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  conversation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '会话标识',
  repository_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '团队仓库目录条目标识',
  created_at DATETIME(3) NOT NULL COMMENT '关联写入时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_conversation_id_repository_id (conversation_id, repository_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='会话涉及仓库关联表';

-- ============ 项目内固定会话快照（HC-212，方案 D5） ============

CREATE TABLE wb_snapshot (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  snapshot_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '固定快照业务标识(UUID)',
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '所属业务项目标识',
  source_conversation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '来源会话标识',
  source_owner_user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '创建时来源会话主人标识',
  source_title VARCHAR(120) NOT NULL COMMENT '创建时来源会话标题',
  source_synced_sequence BIGINT NOT NULL COMMENT '创建时来源已确认同步序号',
  source_synced_at DATETIME(3) NOT NULL COMMENT '创建时来源同步时间',
  from_sequence BIGINT NOT NULL COMMENT '起点序号(含)，0 表示仅简报',
  to_sequence BIGINT NOT NULL COMMENT '终点序号(含)，0 表示仅简报',
  message_count INT UNSIGNED NOT NULL COMMENT '固定的消息条数，简报为 0',
  text MEDIUMTEXT NOT NULL COMMENT '固定正文，应用校验最大 65536 UTF-8 字节',
  sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'UTF-8 正文 SHA-256 小写十六进制摘要',
  storage_uri VARCHAR(1024) NOT NULL DEFAULT '' COMMENT '预留超限全文对象地址，空串表示正文内联',
  created_by_user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '创建快照的项目成员',
  created_at DATETIME(3) NOT NULL COMMENT '快照创建时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_snapshot_id (snapshot_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='项目内不可变会话快照';

-- ============ 产品任务、固定引用、审计与请求回执 ============

-- 文件字节由受控持久目录保存；本表只保存鉴权、预约容量与完整上传确认。
CREATE TABLE wb_project_attachment (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  attachment_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  uploader_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_conversation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  display_name VARCHAR(180) NOT NULL COMMENT '仅用于展示，禁止参与文件路径拼接',
  content_type VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  size_bytes BIGINT UNSIGNED NOT NULL,
  sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  object_key VARCHAR(160) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '服务端生成的内部键，不对客户端公开',
  status TINYINT UNSIGNED NOT NULL COMMENT '1 uploading, 2 ready, 3 removed',
  request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME(3) NOT NULL,
  ready_at DATETIME(3) NOT NULL COMMENT '未确认用应用时间哨兵',
  expires_at DATETIME(3) NOT NULL COMMENT '仅上传预约有效，ready 用应用时间哨兵',
  reclaimed_at DATETIME(3) NOT NULL COMMENT '物理字节回收确认时间；未回收仍占容量',
  PRIMARY KEY (id),
  UNIQUE KEY uk_attachment_id (attachment_id),
  UNIQUE KEY uk_project_id_uploader_id_request_id (project_id, uploader_id, request_id),
  KEY idx_project_id_status_attachment_id (project_id, status, attachment_id),
  KEY idx_project_id_source_conversation_id_attachment_id (project_id, source_conversation_id, attachment_id),
  KEY idx_status_expires_at (status, expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='项目共享附件预约与确认';

CREATE TABLE wb_task (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  task_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  title VARCHAR(200) NOT NULL,
  description TEXT NOT NULL,
  creator_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  assignee_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status TINYINT UNSIGNED NOT NULL COMMENT '1 todo, 2 doing, 3 review, 4 done, 5 cancelled',
  version BIGINT NOT NULL,
  conversation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_task_id (task_id),
  KEY idx_project_id_task_id (project_id, task_id),
  KEY idx_project_id_updated_at (project_id, updated_at),
  KEY idx_assignee_id_status (assignee_id, status),
  KEY idx_creator_id_status (creator_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE wb_task_transition (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  task_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version BIGINT NOT NULL,
  kind VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  from_status TINYINT UNSIGNED NOT NULL COMMENT '0 表示任务创建前无状态',
  to_status TINYINT UNSIGNED NOT NULL,
  note VARCHAR(1024) NOT NULL,
  from_assignee_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  to_assignee_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  previous_conversation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  commit_sha VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  submission_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '对应固定交付；旧记录为空',
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_task_id_version (task_id, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 每次提交创建新版本；验收/退回记录引用该版本，不覆盖已提交内容。
CREATE TABLE wb_task_submission (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  submission_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  task_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  submission_number BIGINT UNSIGNED NOT NULL,
  task_version BIGINT UNSIGNED NOT NULL,
  submitted_by CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME(3) NOT NULL,
  delivery_json MEDIUMTEXT NOT NULL COMMENT '固定交付和附件展示元数据，保持单一线上形状',
  content_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_submission_id (submission_id),
  UNIQUE KEY uk_task_id_submission_number (task_id, submission_number),
  UNIQUE KEY uk_task_id_task_version (task_id, task_version),
  KEY idx_project_id_task_id (project_id, task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='任务不可变交付版本';

CREATE TABLE wb_task_submission_attachment (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  task_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  submission_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attachment_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_submission_id_attachment_id (submission_id, attachment_id),
  KEY idx_attachment_id (attachment_id),
  KEY idx_task_id (task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='历次交付附件引用与删除保护';

CREATE TABLE wb_task_link (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  task_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  link_type TINYINT UNSIGNED NOT NULL COMMENT '1 快照，2 知识版本',
  version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '快照或固定知识版本',
  knowledge_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  UNIQUE KEY uk_task_id_link_type_version_id (task_id, link_type, version_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE wb_task_request (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  response MEDIUMTEXT NOT NULL COMMENT '同事务保存首次成功响应',
  PRIMARY KEY (id),
  UNIQUE KEY uk_project_id_actor_id_request_id (project_id, actor_id, request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============ 团队知识及固定正文版本 ============

CREATE TABLE wb_knowledge_item (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  knowledge_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  term_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  category VARCHAR(80) NOT NULL,
  title VARCHAR(200) NOT NULL,
  current_version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version BIGINT NOT NULL COMMENT '条目修改或归档递增',
  indexed_version BIGINT NOT NULL DEFAULT 0 COMMENT '已成功写检索索引的条目版本',
  last_reviewed_at DATETIME(3) NULL COMMENT '未知复核保持空，不伪造审查',
  reviewed_feedback_id BIGINT NOT NULL DEFAULT 0,
  archived TINYINT UNSIGNED NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_knowledge_id (knowledge_id),
  UNIQUE KEY uk_workspace_id_term_key (workspace_id, term_key),
  KEY idx_workspace_id_knowledge_id (workspace_id, knowledge_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE wb_knowledge_version (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  knowledge_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version BIGINT NOT NULL,
  category VARCHAR(80) NOT NULL,
  title VARCHAR(200) NOT NULL,
  author_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  text MEDIUMTEXT NOT NULL,
  level VARCHAR(16) CHARACTER SET ascii NOT NULL,
  scope_kind VARCHAR(16) CHARACTER SET ascii NOT NULL,
  content_type VARCHAR(24) CHARACTER SET ascii NOT NULL,
  contributors MEDIUMTEXT NOT NULL,
  proposal_id CHAR(36) CHARACTER SET ascii NOT NULL,
  reviewer_id CHAR(32) CHARACTER SET ascii NOT NULL,
  reviewed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_version_id (version_id),
  UNIQUE KEY uk_knowledge_id_version (knowledge_id, version),
  KEY idx_knowledge_id_version_id (knowledge_id, version_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============ 用户级轻量通知（业务事务发件箱） ============

CREATE TABLE wb_notification_outbox (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '用户分页和 SSE 重连游标',
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  event_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  event_type VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  object_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_event_id_user_id (event_id, user_id),
  KEY idx_workspace_id_user_id_id (workspace_id, user_id, id),
  KEY idx_user_id_id (user_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 团队管理回执与最小事实记录；与权限/交接业务同事务提交。
CREATE TABLE wb_workspace_request (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  action VARCHAR(24) NOT NULL,
  target_user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  change_summary MEDIUMTEXT NOT NULL,
  response MEDIUMTEXT NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_workspace_actor_request (workspace_id, actor_id, request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============ 用户级通知降噪偏好与外部IM轻通知出站队列（HC-246） ============

CREATE TABLE wb_user_notification_pref (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '用户全局唯一业务标识',
  external_enabled TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '是否允许外部IM轻通知：1=启用,2=停用',
  subscribed_events VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '逗号分隔订阅事件类型白名单',
  dnd_enabled TINYINT UNSIGNED NOT NULL DEFAULT 2 COMMENT '免打扰开关：1=开启,2=关闭',
  dnd_start_minute SMALLINT UNSIGNED NOT NULL DEFAULT 1320 COMMENT '免打扰开始分钟(0-1439，默认22:00=1320)',
  dnd_end_minute SMALLINT UNSIGNED NOT NULL DEFAULT 540 COMMENT '免打扰结束分钟(0-1439，默认09:00=540)',
  dnd_timezone VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'Asia/Shanghai' COMMENT 'IANA时区标识',
  merge_window_sec INT UNSIGNED NOT NULL DEFAULT 60 COMMENT '同项目同类事件合批等待窗口秒数(0-600，默认60)',
  version BIGINT NOT NULL DEFAULT 1 COMMENT '乐观并发版本号',
  created_at DATETIME(3) NOT NULL COMMENT '创建时间',
  updated_at DATETIME(3) NOT NULL COMMENT '最近更新时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_user_id (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='用户通知降噪与外部通道偏好表';

CREATE TABLE wb_external_notification_delivery (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '物理主键',
  delivery_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '外部投递幂等业务标识(UUID)',
  user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '目标接收人用户标识',
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '所属团队标识',
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '所属项目标识(团队级事件为空串)',
  event_type VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '通知事件类型(如task.assigned)',
  object_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '目标对象业务标识(如taskId)',
  actor_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '触发操作人用户标识',
  urgency TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '紧迫度：1=normal,2=urgent',
  title_snapshot VARCHAR(120) NOT NULL COMMENT '经截断脱敏的对象标题快照(严禁含正文)',
  merge_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '合批键(如projectId:eventType)',
  status TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '投递状态：1=pending,2=sending,3=sent,4=skipped,5=failed',
  skip_reason VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '跳过原因(如already_resolved/disabled/unsubscribed)',
  attempt_count TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '已尝试投递次数',
  max_attempts TINYINT UNSIGNED NOT NULL DEFAULT 3 COMMENT '最大重试次数',
  available_at DATETIME(3) NOT NULL COMMENT '最早可投递时间(含合批窗口/免打扰顺延/退避时间)',
  last_error VARCHAR(256) NOT NULL DEFAULT '' COMMENT '最近一次投递失败摘要(不含敏感正文)',
  occurred_at DATETIME(3) NOT NULL COMMENT '业务事件发生时间',
  created_at DATETIME(3) NOT NULL COMMENT '入队时间',
  updated_at DATETIME(3) NOT NULL COMMENT '状态更新时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_delivery_id (delivery_id),
  KEY idx_status_available_at (status, available_at, id),
  KEY idx_user_merge_status (user_id, merge_key, status, available_at),
  KEY idx_object_user_status (object_id, user_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='外部IM轻通知出站队列与投递元数据表';
-- 知识适用范围只属于不可变发布版本；草稿不进入这些关系。
CREATE TABLE wb_knowledge_version_repository (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  repository_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (id), UNIQUE KEY uk_business (version_id, repository_id),
  KEY idx_repository_version (repository_id, version_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE wb_knowledge_proposal (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  proposal_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  proposer_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  proposer_member_version BIGINT NOT NULL,
  content MEDIUMTEXT NOT NULL,
  revision BIGINT NOT NULL,
  status VARCHAR(16) CHARACTER SET ascii NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  submitted_at DATETIME(3) NULL,
  last_reason VARCHAR(1000) NOT NULL,
  published_knowledge_id CHAR(36) CHARACTER SET ascii NOT NULL,
  published_version_id CHAR(36) CHARACTER SET ascii NOT NULL,
  reviewer_id CHAR(32) CHARACTER SET ascii NOT NULL,
  outcome VARCHAR(16) CHARACTER SET ascii NOT NULL,
  PRIMARY KEY (id), UNIQUE KEY uk_business (proposal_id),
  KEY idx_workspace_proposer (workspace_id, proposer_id, proposal_id),
  KEY idx_workspace_status (workspace_id, status, proposal_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE wb_knowledge_proposal_event (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  proposal_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id CHAR(32) CHARACTER SET ascii NOT NULL,
  kind VARCHAR(30) NOT NULL,
  note VARCHAR(1000) NOT NULL,
  content MEDIUMTEXT NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id), KEY idx_proposal_event (proposal_id,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE wb_workspace_operation_request (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  action VARCHAR(128) NOT NULL,
  fingerprint CHAR(64) CHARACTER SET ascii NOT NULL,
  response MEDIUMTEXT NOT NULL,
  PRIMARY KEY (id), UNIQUE KEY uk_business (workspace_id,actor_id,request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 读取回执不保存账号、会话、路径和模型输入；统计在同事务按首次回执递增。
CREATE TABLE wb_knowledge_read_receipt (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  read_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  knowledge_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id), UNIQUE KEY uk_business (read_id), KEY idx_version_receipt (version_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE wb_knowledge_usage (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  knowledge_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  read_count BIGINT NOT NULL,
  PRIMARY KEY (id), UNIQUE KEY uk_business (version_id), KEY idx_knowledge_usage (knowledge_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE wb_knowledge_feedback (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  knowledge_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  value VARCHAR(16) NOT NULL,
  note VARCHAR(280) NOT NULL,
  event_id BIGINT NOT NULL,
  PRIMARY KEY (id), UNIQUE KEY uk_business (version_id,user_id), KEY idx_feedback_knowledge (knowledge_id,event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE wb_knowledge_review_event (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  knowledge_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id CHAR(32) CHARACTER SET ascii NOT NULL,
  kind VARCHAR(30) NOT NULL,
  value VARCHAR(16) NOT NULL,
  note VARCHAR(1000) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id), KEY idx_knowledge_review (knowledge_id,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- HC-245：团队资产。仅管理员审核后的不可变版本进入公开目录；本机订阅/凭据不上云。
CREATE TABLE wb_team_asset_item (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  asset_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  withdrawn_by VARCHAR(32) CHARACTER SET ascii NOT NULL DEFAULT '',
  withdraw_reason VARCHAR(1024) NOT NULL DEFAULT '',
  asset_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind VARCHAR(8) NOT NULL,
  title VARCHAR(80) NOT NULL,
  current_version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  revision BIGINT UNSIGNED NOT NULL,
  state VARCHAR(16) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY(id), UNIQUE KEY uk_asset(asset_id), UNIQUE KEY uk_workspace_asset_key(workspace_id,asset_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE wb_team_asset_version (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  asset_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  number BIGINT UNSIGNED NOT NULL,
  content MEDIUMTEXT NOT NULL,
  scan_report MEDIUMTEXT NOT NULL,
  content_digest CHAR(64) CHARACTER SET ascii NOT NULL,
  scope_kind VARCHAR(16) NOT NULL,
  proposer_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reviewer_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  proposal_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  published_at DATETIME(3) NOT NULL,
  PRIMARY KEY(id), UNIQUE KEY uk_asset_version(version_id), UNIQUE KEY uk_asset_number(asset_id,number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE wb_team_asset_version_repository (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  repository_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY(id), UNIQUE KEY uk_asset_version_repo(version_id,repository_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE wb_team_asset_proposal (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  proposal_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  workspace_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  proposer_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  proposer_member_version BIGINT UNSIGNED NOT NULL,
  content MEDIUMTEXT NOT NULL,
  scan_report MEDIUMTEXT NOT NULL,
  revision BIGINT UNSIGNED NOT NULL,
  status VARCHAR(16) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  submitted_at DATETIME(3) NULL,
  last_reason VARCHAR(1024) NOT NULL,
  published_asset_id VARCHAR(36) CHARACTER SET ascii NOT NULL,
  published_version_id VARCHAR(36) CHARACTER SET ascii NOT NULL,
  reviewer_id VARCHAR(32) CHARACTER SET ascii NOT NULL,
  PRIMARY KEY(id), UNIQUE KEY uk_asset_proposal(proposal_id), KEY idx_asset_proposal_ws(workspace_id,status,proposal_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE wb_team_asset_proposal_event (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  proposal_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind VARCHAR(16) NOT NULL,
  note VARCHAR(1024) NOT NULL,
  content MEDIUMTEXT NOT NULL,
  scan_report MEDIUMTEXT NOT NULL,
  occurred_at DATETIME(3) NOT NULL,
  PRIMARY KEY(id), KEY idx_asset_proposal_event(proposal_id,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
