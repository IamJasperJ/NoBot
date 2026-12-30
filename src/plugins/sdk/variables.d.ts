type Variables = Record<string, any>
export type VariableOption =
  | { type: 'chat' | 'character' | 'world' | 'preset' | 'global' }
  | { type: 'message'; message_id?: number | 'latest' }
  | { type: 'script'; script_id?: string }
  | { type: 'extension'; extension_id: string }

export interface VariableApi {
  getVariables(option?: VariableOption): Variables
  getVariable(path: string, option?: VariableOption): unknown
  setVariable(path: string, value: unknown, option?: VariableOption): Variables
  replaceVariables(variables: Variables, option?: VariableOption): void
  updateVariablesWith(
    updater: (variables: Variables) => Promise<Variables>,
    option?: VariableOption,
  ): Promise<Variables>
  updateVariablesWith(updater: (variables: Variables) => Variables, option?: VariableOption): Variables
  insertOrAssignVariables(variables: Variables, option?: VariableOption): Variables
  insertVariables(variables: Variables, option?: VariableOption): Variables
  deleteVariable(variable_path: string, option?: VariableOption): { variables: Variables; delete_occurred: boolean }
}

export declare function variableApi(ctx: object): VariableApi
