import { PairlinkService } from './service.js'

export const name = 'pairlink'
export const inject = ['tools', 'agents']

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

function tool(service, definition) {
  return {
    ...definition,
    output: textOutput,
    execute(args, exec) {
      return definition.run(service, args ?? {}, exec ?? {})
    },
  }
}

function definitions(service) {
  return [
    tool(service, {
      name: 'pairlink_invite',
      description: 'Create a one-time Pairlink invitation so a friend on another DeepSeek Harness desktop can join this computer as a guest. After you approve, that desktop’s agent can send tasks to this agent (guest → host only; it cannot send tasks to the guest). Returns a PAIRLINK1.… invite string to send them. No access is granted until the host owner runs pairlink_requests and approves with pairlink_decide. A direct LAN route is built in; pass relay_url (or configure PAIRLINK_RELAY_URL / relayUrl) when the desktops cannot reach each other. Pairings are in memory and end when DeepSeek Harness restarts or the plugin unloads.',
      parameters: {
        type: 'object',
        properties: {
          relay_url: {
            type: 'string',
            description: 'Optional ws:// or wss:// relay URL (or https://, converted to wss://). It must be reachable by both desktops. If omitted, PAIRLINK_RELAY_URL or the plugin config relayUrl is used when present; without a relay the invite works only on a reachable direct address.',
          },
          label: {
            type: 'string',
            description: 'Optional name shown to the joining desktop. Defaults to this computer’s hostname.',
          },
        },
        additionalProperties: false,
      },
      run: (svc, args, exec) => svc.invite(args, exec),
    }),
    tool(service, {
      name: 'pairlink_join',
      description: 'Join a friend’s Pairlink invitation as the guest. After the host owner approves, your agent can send tasks to the host’s agent (guest → host only). Paste the full PAIRLINK1.… invite, or give a code plus a reachable host address. This waits briefly for approval and otherwise leaves the request pending; check pairlink_status for approval or a rejection reason. Pairings are in memory and end when DeepSeek Harness restarts or the plugin unloads.',
      parameters: {
        type: 'object',
        properties: {
          invite: {
            type: 'string',
            description: 'The full PAIRLINK1.… invitation string from your friend’s pairlink_invite result. This is the simplest option.',
          },
          code: {
            type: 'string',
            description: 'Pairing code such as PAIR-ABCD-EFGH-IJKL-MNPQ. Only needed when you are not passing invite.',
          },
          address: {
            type: 'string',
            description: 'Optional host address copied from the invitation, such as ws://192.168.1.20:41234/pairlink or 192.168.1.20:41234. Used before the invite’s other routes.',
          },
          name: {
            type: 'string',
            description: 'Optional name shown to the host. Defaults to this computer’s hostname.',
          },
          wait_seconds: {
            type: 'number',
            description: 'Seconds to wait for the host to approve, from 0 to 60. Defaults to 15. A request can still become active after this expires; check pairlink_status.',
          },
        },
        additionalProperties: false,
      },
      run: (svc, args, exec) => svc.join(args, exec),
    }),
    tool(service, {
      name: 'pairlink_requests',
      description: 'Show the Pairlink join request waiting for the host owner’s decision, including the six-digit verification code to compare out loud with your friend and the offered directory. No pairing is approved by this tool. If none is listed yet, your friend may still be joining; wait and call pairlink_requests again.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: (svc, _args, exec) => svc.requests(exec),
    }),
    tool(service, {
      name: 'pairlink_decide',
      description: 'Approve or decline the pending Pairlink join request on this desktop. Only use this after the host owner has explicitly agreed to the pairing and the six-digit code matches your friend’s. Approving grants ongoing access (not per-task) for that desktop’s agent to send tasks to a dedicated session here until pairlink_close. The offered directory is a working directory, not a permission boundary; normal model, tools and approvals still apply.',
      parameters: {
        type: 'object',
        properties: {
          request_id: {
            type: 'string',
            description: 'request_id shown by pairlink_requests.',
          },
          decision: {
            type: 'string',
            enum: ['approve', 'deny'],
            description: 'approve lets the requesting desktop pair; deny closes its request.',
          },
          sas: {
            type: 'string',
            description: 'For approve, the six-digit verification code shown by pairlink_requests. It must match the code on the friend’s desktop. Not needed for deny.',
          },
        },
        required: ['request_id', 'decision'],
        additionalProperties: false,
      },
      run: (svc, args, exec) => svc.decide(args, exec),
    }),
    tool(service, {
      name: 'pairlink_send',
      description: 'Send a task to a host you joined as its guest (guest → host only; hosting a guest does not let you send tasks to it). Its DeepSeek Harness agent works on the task in a dedicated session on that computer and returns its final reply. Text only; 12,000 characters per task and tasks run one at a time per host by default. This waits briefly for the reply; if it is still running it returns a task id for pairlink_result. Pairings are in memory and end on restart or pairlink_close.',
      parameters: {
        type: 'object',
        properties: {
          message: {
            type: 'string',
            description: 'The task or question for the paired desktop’s agent. Its final answer comes back to you; use pairlink_status if you need the peer id.',
          },
          peer_id: {
            type: 'string',
            description: 'Optional paired desktop id. Only needed when this desktop is connected to more than one.',
          },
          wait_seconds: {
            type: 'number',
            description: 'Seconds to wait for the remote answer, from 0 to 60. Defaults to 20. Longer work keeps running and can be collected with pairlink_result.',
          },
        },
        required: ['message'],
        additionalProperties: false,
      },
      run: (svc, args, exec) => svc.send(args, exec),
    }),
    tool(service, {
      name: 'pairlink_result',
      description: 'Get the final reply for a Pairlink task previously started with pairlink_send. Wait briefly if it is still running, or return immediately when done.',
      parameters: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: 'The task id returned by pairlink_send.',
          },
          wait_seconds: {
            type: 'number',
            description: 'Seconds to wait for a pending task, from 0 to 60. Defaults to 30.',
          },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
      run: (svc, args, exec) => svc.result(args, exec),
    }),
    tool(service, {
      name: 'pairlink_status',
      description: 'Show this desktop’s current invitation, pending approval requests, hosted peers (they can send tasks to you), hosts you joined (you can send tasks to them), recent join outcomes and recent tasks, with the ids needed to send, check results or close a pairing.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: (svc, _args, exec) => svc.status(exec),
    }),
    tool(service, {
      name: 'pairlink_close',
      description: 'Close Pairlink pairings. Pass peer_id to close one pairing or cancel one pending join. Pass invite_only to cancel just the current invitation. Omit both to close all pairings, pending joins and the current invitation.',
      parameters: {
        type: 'object',
        properties: {
          peer_id: {
            type: 'string',
            description: 'A paired desktop id or pending join_id from pairlink_status. Closes that pairing or cancels that pending join.',
          },
          invite_only: {
            type: 'boolean',
            description: 'If true, cancel only the current invitation and leave completed pairings alone.',
          },
        },
        additionalProperties: false,
      },
      run: (svc, args, exec) => svc.close(args, exec),
    }),
  ]
}

export function apply(ctx, config = {}) {
  const service = new PairlinkService(ctx, config)
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    return service.dispose()
  }
  ctx.effect(() => cleanup)
  for (const definition of definitions(service)) {
    ctx.effect(() => ctx.tools.register(definition))
  }
}
