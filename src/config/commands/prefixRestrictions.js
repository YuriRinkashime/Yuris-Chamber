// Prefix responses are visible to everyone in the channel. Opt in explicitly.
export const PREFIX_COMMANDS = new Set(['ping', 'valorant']);

export function getPrefixRestriction(command) {
  const allowed = PREFIX_COMMANDS.has(command?.data?.name) &&
    command.prefixOnly !== false && !command.slashOnly;
  return allowed ? { blocked: false } : {
    blocked: true, reason: 'This command is only available as a slash command.',
  };
}

export function isPrefixRestrictedCommand(command) {
  return getPrefixRestriction(command).blocked;
}
