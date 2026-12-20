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
