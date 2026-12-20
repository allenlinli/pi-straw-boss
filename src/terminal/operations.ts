/** Creating a workspace leaves focus where it was. Read the initial tab and pane only when needed:
 * a terminal can return the workspace without either, and reading a missing one can fail. */
export interface CreatedWorkspace {
	readonly workspace: string;
	readonly tab: string;
	readonly pane: string;
}

export interface WorkspaceOperations {
	createWorkspace(cwd: string, label: string): Promise<CreatedWorkspace>;
	closeWorkspace(workspace: string): Promise<unknown>;
}

/** A close sends one request. Its completion alone is not proof that the pane is gone. */
export type ClosePane = (pane: string) => Promise<unknown>;
/** Split to the right without taking focus; return the new pane's id. */
export type SplitPane = (lead: string, cwd: string) => Promise<string>;

export interface TerminalOperations extends WorkspaceOperations {
	closePane: ClosePane;
	splitPane: SplitPane;
}

/** The page starts a member in the new shell. Ordinary splits and server workspaces have no such role. */
export interface MemberOperations extends Pick<TerminalOperations, "closePane" | "closeWorkspace"> {
	createMemberWorkspace(cwd: string, label: string): Promise<CreatedWorkspace & { readonly label?: string | null }>;
	splitMemberPane: SplitPane;
}

export interface TabFocus {
	focusTab(tab: string): Promise<unknown>;
}

/** Schedule the close synchronously; the session must finish shutting down in its pane. */
export interface ExitClose {
	closePaneAfterExit(pid: number, pane: string): void;
}

/** Only a batch close can ask for the whole tab rather than a single pane. */
export interface BatchCloseOperations extends Pick<WorkspaceOperations, "closeWorkspace"> {
	closeTab(tab: string): Promise<unknown>;
}
