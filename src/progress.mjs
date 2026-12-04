export function agentActivity(provider, event) {
  if (provider === 'claude') {
    if (event.type === 'system' && event.subtype === 'init') return 'Session connected; working on your request.';
    const tools = event.type === 'assistant' ? event.message?.content?.filter(part => part.type === 'tool_use') ?? [] : [];
    if (tools.length) {
      const names = tools.map(tool => tool.name);
      if (names.some(name => /^(Read|Grep|Glob)$/.test(name))) return 'Inspecting files and searching the codebase.';
      if (names.some(name => /^(Edit|Write|NotebookEdit)$/.test(name))) return 'Editing project files.';
      if (names.includes('Bash')) return 'Running a local command.';
      return 'Using a tool to gather evidence or carry out the request.';
    }
    if (event.type === 'user' && event.message?.content?.some?.(part => part.type === 'tool_result')) return 'Reviewing tool results.';
  } else if (event.type === 'item.started') {
    if (event.item?.type === 'command_execution') return 'Running a local command.';
    if (event.item?.type === 'mcp_tool_call') return 'Using a connected tool.';
  }
  return null;
}
