export interface HarnessTodo {
  id?: string;
  title: string;
  isDone?: boolean;
  status?: string;
}

export interface NodeAttachment {
  id?: string;
  name: string;
  localPath?: string;
  webFallbackUrl?: string;
  mimeType?: string;
}

export interface NodeHarness {
  harnessName?: string;
  sessionId?: string;
  sessionTitle?: string;
  status?: string;
  summary?: string;
  workspacePath?: string;
  resumeCommand?: string;
  todos?: HarnessTodo[];
  doneTodos?: number;
  totalTodos?: number;
  updatedAt?: string;
}

export interface SnapshotNode {
  id: string;
  parentId: string | null;
  childrenIds?: string[];
  depth: number;
  title: string;
  rawTitle?: string;
  kind?: string;
  isTask?: boolean;
  isDone?: boolean;
  isCollapsed?: boolean;
  dueDate?: string;
  note?: string;
  attachments?: NodeAttachment[];
  taskProgress?: { done: number; total: number };
  harness?: NodeHarness;
}

export interface SheetSummary {
  id: string;
  title: string;
  nodeCount?: number;
}

export interface ProjectSummaryItem {
  id: string;
  name: string;
  nodeCount?: number | null;
  projectRevision?: number;
}

export interface SnapshotData {
  source?: string;
  legacyServer?: boolean;
  projectId: string;
  projectName: string;
  sheetId: string;
  sheetTitle: string;
  sheets?: SheetSummary[];
  rootNodeId: string;
  structure?: string;
  selectedNodeId?: string | null;
  revision?: number;
  projectRevision?: number;
  snapshotRevision?: number;
  updatedAt?: string | null;
  nodeCount?: number;
  nodes?: SnapshotNode[];
  nodesTruncated?: boolean;
}

export interface OutboxEntry {
  id: string;
  toolName: string;
  lastError?: string | null;
  createdAt?: string;
}

export interface ConversationBinding {
  projectId?: string | null;
  projectName?: string | null;
  sheetId?: string | null;
  sheetTitle?: string | null;
  primaryNodeId?: string | null;
  sessionTitle?: string | null;
  relatedNodeIds?: string[];
  status?: string | null;
  summary?: string | null;
  updatedAt?: string | null;
}

export interface SessionSummary {
  conversationId: string;
  sessionTitle?: string | null;
  workspacePaths: string[];
  binding: ConversationBinding | null;
  startedAt: string | null;
  lastSeenAt: string | null;
}

export interface ViewState {
  pluginVersion?: string;
  ts?: string;
  connectionState?: 'online' | 'degraded_readonly' | 'disconnected';
  legacyServer?: boolean;
  sseConnected?: boolean;
  port?: number;
  offlineReason?: string;
  error?: string;
  errorCode?: string;
  conversationId?: string;
  conversationTitle?: string;
  workspacePath?: string;
  bindingMode?: 'bound' | 'workspace_default' | 'preview_unbound';
  binding?: ConversationBinding | null;
  workspaceDefault?: {
    workspacePath?: string;
    projectId: string;
    sheetId?: string | null;
    projectName?: string | null;
  } | null;
  isViewingBoundTarget?: boolean;
  projects?: ProjectSummaryItem[];
  snapshot?: SnapshotData | null;
  outboxCount?: number;
  outbox?: OutboxEntry[];
  sessionsCount?: number;
  governance?: {
    mode: 'gentle' | 'strict' | 'off';
    milestoneWriteThreshold: number;
    milestoneMinutesThreshold: number;
    exmindPort?: number;
  };
  notModified?: boolean;
  revision?: number;
}

export type ViewMode = 'graph' | 'outline';
export type FilterMode = 'all' | 'bound' | 'running' | 'undone' | 'error';

export interface LayoutNode {
  node: SnapshotNode;
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
  hasChildren: boolean;
  hiddenDescendantCount: number;
}

export interface LayoutEdge {
  fromId: string;
  toId: string;
  path: string;
  isHighlighted: boolean;
}

export interface TreeBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface TreeLayoutResult {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  nodeMap: Map<string, LayoutNode>;
  bounds: TreeBounds;
}

export interface CameraTransform {
  x: number;
  y: number;
  scale: number;
}
