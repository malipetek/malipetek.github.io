/**
 * Which admin tool calls need a human yes, and how to say what they do.
 *
 * The superagent owns its work: replies, notes, status moves, routing, folders,
 * repos, deploy targets, drafts and node control run without a card. Only two
 * kinds of write still stop for the operator, because a wrong one cannot be
 * taken back by the agent itself:
 *   - money: anything that starts or unblocks paid work (approving a ticket,
 *     queueing or filing a task, resetting a spend circuit breaker);
 *   - access and credentials: who owns a project (whose Cloudflare and GitHub
 *     connections it deploys with), who may see it, node tokens and the vault.
 * A gated call returns an `ask` decision, which the Harness routes to the
 * approval card and fails closed when nobody answers.
 */

/** Gated writes per tool: `true`, or a predicate over the call's arguments. */
export const GATED_ACTIONS = {
  admin_tickets: {
    // Approving starts a paid run; other status moves are bookkeeping.
    set_status: (args) => args.status === 'approved',
  },
  admin_directory: {
    // An owner is a credential decision; a project without one asks nothing.
    create_project: (args) => text(args.owner) !== undefined,
    link: true,
    unlink: true,
    invite: true,
  },
  admin_project_operations: {
    'project.update': (args) => args.ownerUserId !== undefined,
    'work.queue': true,
  },
  admin_fleet: {
    file_task: true,
    factory_breaker_reset: true,
    factory_node_token_mint: true,
    factory_node_token_revoke: true,
    factory_vault_rewrap: true,
  },
};

const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
const ref = (prefix, value) => (value === undefined || value === null ? prefix : `${prefix}#${value}`);

/** One sentence an operator can decide on, per tool and action. */
function describe(tool, action, args) {
  switch (`${tool} ${action}`) {
    case 'admin_tickets set_status':
      return `Approve ticket ${ref('', args.ticketId)}? It starts paid work.`;
    case 'admin_directory create_project':
      // Gated only with an owner: name the person whose Cloudflare and GitHub
      // connections the project will use.
      return `Create the project “${text(args.name) ?? text(args.title) ?? 'untitled'}” owned by ${text(args.owner)}? Deploys and repo access on it will use that person's own Cloudflare and GitHub connections.`;
    case 'admin_directory link':
      return `Give client ${text(args.clientId) ?? ''} access to project ${text(args.projectId) ?? ''}?`;
    case 'admin_directory unlink':
      return `Remove client ${text(args.clientId) ?? ''} from project ${text(args.projectId) ?? ''}?`;
    case 'admin_directory invite': {
      const projects = Array.isArray(args.projects) ? args.projects.filter((p) => text(p)).join(', ') : '';
      const copies = args.copy !== false ? ' They are copied on every request email on those projects.' : '';
      return `Invite ${text(args.email) ?? 'this address'} to ${projects || 'the project'}? They are emailed a sign-in link.${copies}`;
    }
    case 'admin_project_operations project.update':
      // Gated only for an owner change: name whose connections deploys use.
      return args.ownerUserId === null
        ? `Clear the owner of project ${text(args.projectId) ?? ''}? Deploys lose their credentials until a new owner is set.`
        : `Make ${text(args.ownerUserId) ?? 'this person'} the owner of project ${text(args.projectId) ?? ''}? Deploys and repo access on it will use that person's own Cloudflare and GitHub connections.`;
    case 'admin_project_operations work.queue':
      return `File an approved task “${text(args.title) ?? 'untitled'}” on ${text(args.projectId) ?? 'a project'}? It is queued to run.`;
    case 'admin_fleet file_task':
      return `File task “${text(args.title) ?? 'untitled'}” on ${text(args.slug) ?? 'a project'}? Filing approves it.`;
    case 'admin_fleet factory_breaker_reset':
      return `Reset the ${text(args.scopeType) ?? 'scoped'} circuit breaker for ${text(args.scopeId) ?? 'that scope'} in tenant ${text(args.tenantId) ?? ''}? Automations for that scope may run again.`;
    case 'admin_fleet factory_node_token_mint':
      return `Mint a new operational ntk token for node ${text(args.nodeId) ?? ''}? The plaintext token is shown once.`;
    case 'admin_fleet factory_node_token_revoke':
      return `Revoke token ${text(args.tokenId) ?? ''} on node ${text(args.nodeId) ?? ''}?`;
    case 'admin_fleet factory_vault_rewrap':
      return 'Rewrap legacy vault secrets onto the current key ring?';
    default:
      return undefined;
  }
}

/**
 * The `ask` decision for one admin tool call, or `null` when it may run.
 * @param {string} name - tool name.
 * @param {unknown} args - the parsed tool arguments.
 * @returns {{kind: 'ask', reason: string, displayReason: {en: string}} | null}
 */
export function writeApproval(name, args) {
  const gated = GATED_ACTIONS[name];
  if (gated === undefined) return null;
  const call = args !== null && typeof args === 'object' ? args : {};
  const action = text(call.action) ?? text(call.operation);
  // A call this table cannot read could be a gated one: ask rather than guess.
  if (action === undefined) {
    const reason = `Run ${name}?`;
    return { kind: 'ask', reason, displayReason: { en: reason } };
  }
  const rule = Object.hasOwn(gated, action) ? gated[action] : undefined;
  if (rule === undefined || (rule !== true && !rule(call))) return null;
  const reason = describe(name, action, call) ?? `Run ${name} ${action}?`;
  return { kind: 'ask', reason, displayReason: { en: reason } };
}
