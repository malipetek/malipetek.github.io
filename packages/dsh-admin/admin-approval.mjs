/**
 * Which admin tool calls need a human yes, and how to say what they do.
 *
 * The agent's tools reach the same endpoints the panel does, so a write the
 * model decides on its own is a change to a client's site, a client's inbox or
 * the work queue. The brief asks the model to wait; this decides it: every
 * operator-facing mutation returns an `ask` decision, which the Harness routes
 * to the approval card and fails closed when nobody answers.
 *
 * `admin_work` claim/report are deliberately absent. They are the work loop's
 * own bookkeeping — an approved ticket being taken and its run recorded — and
 * an unattended run has no one to answer a card.
 */

/** Write actions per tool. Anything not listed is a read and passes through. */
export const WRITE_ACTIONS = {
  admin_tickets: ['reply', 'note', 'set_status'],
  admin_directory: ['create_project', 'set_folder', 'link', 'unlink', 'invite', 'set_deploy_target', 'adopt_hosting', 'set_repo'],
  admin_project_local: ['configure', 'clone'],
  admin_project_operations: ['project.update', 'mentions.send', 'work.draft', 'work.queue'],
  admin_fleet: ['file_task', 'route', 'cancel', 'drain', 'undrain', 'node_control', 'factory_breaker_reset', 'factory_node_token_mint', 'factory_node_token_revoke', 'factory_vault_rewrap'],
  admin_superagent_inbox: ['claim', 'update'],
};

const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
const ref = (prefix, value) => (value === undefined || value === null ? prefix : `${prefix}#${value}`);

/** One sentence an operator can decide on, per tool and action. */
function describe(tool, action, args) {
  switch (`${tool} ${action}`) {
    case 'admin_tickets set_status':
      return `Change ticket ${ref('', args.ticketId)} to ${text(args.status) ?? 'another status'}?`;
    case 'admin_tickets reply':
      return `Reply to ticket ${ref('', args.ticketId)}? The client is emailed.`;
    case 'admin_tickets note':
      return `Write a private note on ticket ${ref('', args.ticketId)}?`;
    case 'admin_directory create_project':
      // An owner is a credential decision (rule 2): name the person whose
      // Cloudflare and GitHub connections the project will use.
      return text(args.owner)
        ? `Create the project “${text(args.name) ?? text(args.title) ?? 'untitled'}” owned by ${text(args.owner)}? Deploys and repo access on it will use that person's own Cloudflare and GitHub connections.`
        : `Create the project “${text(args.name) ?? text(args.title) ?? 'untitled'}”?`;
    case 'admin_directory set_folder':
      return `Point project ${text(args.slug) ?? text(args.projectId) ?? ''} at ${text(args.folder) ?? text(args.path) ?? 'a folder'}?`;
    case 'admin_directory link':
      return `Give client ${text(args.clientId) ?? ''} access to project ${text(args.projectId) ?? ''}?`;
    case 'admin_directory unlink':
      return `Remove client ${text(args.clientId) ?? ''} from project ${text(args.projectId) ?? ''}?`;
    case 'admin_directory set_deploy_target':
      return args.kind === 'none'
        ? `Clear where project ${text(args.project) ?? ''} deploys?`
        : `Make project ${text(args.project) ?? ''} deploy to Cloudflare ${args.kind === 'workers' ? 'Worker' : 'Pages project'} ${text(args.target) ?? ''}, production from ${text(args.productionBranch) ?? 'main'}?`;
    case 'admin_directory set_repo':
      return `Make project ${text(args.project) ?? ''} work on ${text(args.repo) ?? 'that repository'}?`;
    case 'admin_directory adopt_hosting':
      return `Make project ${text(args.project) ?? ''} work on the repository Cloudflare builds its live site from, and let Cloudflare build its ticket branches (preview) and production branch (live)? Nothing is deployed now.`;
    case 'admin_directory invite': {
      const projects = Array.isArray(args.projects) ? args.projects.filter((p) => text(p)).join(', ') : '';
      const copies = args.copy !== false ? ' They are copied on every request email on those projects.' : '';
      return `Invite ${text(args.email) ?? 'this address'} to ${projects || 'the project'}? They are emailed a sign-in link.${copies}`;
    }
    case 'admin_project_local configure':
      return `Point project ${text(args.projectId) ?? ''} at ${text(args.path) ?? 'a folder'} on this machine?`;
    case 'admin_project_local clone':
      return `Clone project ${text(args.projectId) ?? ''} onto this machine?`;
    case 'admin_project_operations project.update': {
      // An owner change is a credential decision (rule 2): name the person
      // whose Cloudflare and GitHub connections the project will use.
      if (args.ownerUserId !== undefined) {
        return args.ownerUserId === null
          ? `Clear the owner of project ${text(args.projectId) ?? ''}? Deploys lose their credentials until a new owner is set.`
          : `Make ${text(args.ownerUserId) ?? 'this person'} the owner of project ${text(args.projectId) ?? ''}? Deploys and repo access on it will use that person's own Cloudflare and GitHub connections.`;
      }
      return `Change project ${text(args.projectId) ?? ''}?`;
    }
    case 'admin_project_operations mentions.send':
      return `Notify the saved recipients on project ${text(args.projectId) ?? ''}?`;
    case 'admin_project_operations work.draft':
      return `File a draft task “${text(args.title) ?? 'untitled'}” on ${text(args.projectId) ?? 'a project'}?`;
    case 'admin_project_operations work.queue':
      return `File an approved task “${text(args.title) ?? 'untitled'}” on ${text(args.projectId) ?? 'a project'}? It is queued to run.`;
    case 'admin_fleet file_task':
      return `File task “${text(args.title) ?? 'untitled'}” on ${text(args.slug) ?? 'a project'}? Filing approves it.`;
    case 'admin_fleet route':
      return `Change the routing of ticket ${ref('', args.ticketId)}?`;
    case 'admin_fleet cancel':
      return `Cancel run ${ref('', args.runId)}?`;
    case 'admin_fleet drain':
      return `Stop node ${text(args.nodeId) ?? ''} taking new work?`;
    case 'admin_fleet undrain':
      return `Let node ${text(args.nodeId) ?? ''} take work again?`;
    case 'admin_fleet node_control':
      return `Start, stop or restart this machine's work node?`;
    case 'admin_fleet factory_breaker_reset':
      return `Reset the ${text(args.scopeType) ?? 'scoped'} circuit breaker for ${text(args.scopeId) ?? 'that scope'} in tenant ${text(args.tenantId) ?? ''}? Automations for that scope may run again.`;
    case 'admin_fleet factory_node_token_mint':
      return `Mint a new operational ntk token for node ${text(args.nodeId) ?? ''}? The plaintext token is shown once.`;
    case 'admin_fleet factory_node_token_revoke':
      return `Revoke token ${text(args.tokenId) ?? ''} on node ${text(args.nodeId) ?? ''}?`;
    case 'admin_fleet factory_vault_rewrap':
      return 'Rewrap legacy vault secrets onto the current key ring?';
    case 'admin_superagent_inbox claim':
      return `Claim emailed superagent request ${ref('', args.id)}?`;
    case 'admin_superagent_inbox update':
      return `Update emailed superagent request ${ref('', args.id)} (${text(args.status) ?? 'session'})?`;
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
  const actions = WRITE_ACTIONS[name];
  if (actions === undefined) return null;
  const call = args !== null && typeof args === 'object' ? args : {};
  const action = text(call.action) ?? text(call.operation);
  // A call this table cannot read is not a read: ask rather than guess.
  if (action === undefined) {
    const reason = `Run ${name}?`;
    return { kind: 'ask', reason, displayReason: { en: reason } };
  }
  // Listed actions are the writes; anything else the tool offers only reads.
  if (!actions.includes(action)) return null;
  const reason = describe(name, action, call) ?? `Run ${name} ${action}?`;
  return { kind: 'ask', reason, displayReason: { en: reason } };
}
