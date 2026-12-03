/** Only project-scoped, current-session portal operations. Never use cat_ or global admin tokens. */
const operations = ['project.read','project.update','project.steer','recipients.list','mentions.send','work.list','work.draft','work.queue','transcript.extract','membership.role','watchmen.run','digest.read','digest.send','pipelines.read','pipelines.xcode_cloud_workflow','onboarding.read','onboarding.update','onboarding.chat'];
export const PROJECT_OPERATIONS = {
  description: 'Read or update a project, list its people or work, notify saved-message recipients, or create a draft/queued system task. Uses current signed-in portal authority. project.update can also change the project owner (ownerUserId: a person already attached to the project, by account id or email; null clears it) — the owner\'s own Cloudflare and GitHub connections then carry the project\'s deploys and repo access, so the person must be attached first. project.update also sets the factory guardrails: houseRules (plain-English rules every run obeys), protectedAreas (frozen corners: a path, optionally with a note), monthlyBudgetCents (the monthly AI spend cap in cents, null for no limit) and slackChannelId (the Slack channel proposals and run notices post to, null clears it). project.update also sets watchmen (standing checks config: enabled plus reliability/conversion/operations areas and the daily proposal cap) and digestEnabled (the Friday executive digest). watchmen.run runs the project\'s watchmen now; digest.read previews this week\'s digest; digest.send sends it now (force: false keeps the cadence). pipelines.read inspects automated build pipelines (Xcode Cloud, GitHub Actions, Expo EAS); pipelines.xcode_cloud_workflow creates an Xcode Cloud archive/TestFlight workflow via App Store Connect (productId, name, branch, scheme, containerFilePath, testFlight). onboarding.read loads the project\'s live onboarding guide & persisted chat; onboarding.update saves step progress (currentStep, dismissed, skipStep, unskipStep, skippedSteps, resetChat); onboarding.chat talks to the dedicated project onboarding agent (message, stepId). transcript.extract turns a pasted meeting/call transcript (title optional) into proposed client requests on the project. membership.role sets a trusted member\'s role (userId, role approver|reporter). work.queue creates a NEW approved task; it does not modify an existing ticket. Secrets, membership grants, global settings and raw runner execution require a super-admin decision and are unavailable here. To give a client (by email, account or not) access to a project, use admin_directory with action "invite".',
  parameters: {
    type:'object', additionalProperties:false, required:['operation','projectId'],
    properties: {
      operation:{type:'string',enum:operations}, projectId:{type:'string'},
      name:{type:'string'}, kind:{type:'string',enum:['new','existing']}, brief:{oneOf:[{type:'string'},{type:'object'}]},
      ownerUserId:{oneOf:[{type:'string'},{type:'null'}]},
      houseRules:{type:'array',items:{type:'string'}},
      protectedAreas:{type:'array',items:{oneOf:[{type:'string'},{type:'object',properties:{path:{type:'string'},note:{type:'string'}},required:['path']}]}},
      monthlyBudgetCents:{oneOf:[{type:'integer',minimum:100},{type:'null'}]},
      slackChannelId:{oneOf:[{type:'string'},{type:'null'}]},
      watchmen:{type:'object'},
      digestEnabled:{type:'boolean'},
      force:{type:'boolean'},
      productId:{type:'string'}, branch:{type:'string'}, scheme:{type:'string'}, containerFilePath:{type:'string'}, testFlight:{type:'boolean'},
      currentStep:{oneOf:[{type:'string'},{type:'null'}]}, dismissed:{type:'boolean'}, skipStep:{type:'string'}, unskipStep:{type:'string'}, skippedSteps:{type:'array',items:{type:'string'}}, resetChat:{type:'boolean'},
      message:{type:'string'}, stepId:{type:'string'}, command:{type:'string'},
      transcript:{type:'string'},
      userId:{type:'string'}, role:{type:'string',enum:['approver','reporter']},
      title:{type:'string'}, priority:{type:'string'}, executor:{type:'string'}, requires:{type:'array',items:{type:'string'}},
      ticketId:{type:'integer'},messageId:{type:'integer'},recipientUserIds:{type:'array',items:{type:'string'},minItems:1,maxItems:25},requestId:{type:'string'},
    },
  },
};
const pick=(args,keys)=>Object.fromEntries(keys.filter(key=>args[key]!==undefined).map(key=>[key,args[key]]));
export function projectOperationRequest(operation,args={}) {
  if (!operations.includes(operation)) throw new Error('super_admin_decision_required');
  if (typeof args.projectId!=='string' || !args.projectId.trim() || args.projectId.length>128) throw new Error('project_required');
  const project=`/admin/projects/${encodeURIComponent(args.projectId)}`;
  switch(operation) {
    case 'project.read': return {method:'GET',path:project};
    case 'project.update': return {method:'PATCH',path:project,body:pick(args,['name','kind','brief','ownerUserId','houseRules','protectedAreas','monthlyBudgetCents','slackChannelId','watchmen','digestEnabled'])};
    case 'project.steer':
      if(typeof args.command!=='string'||!args.command.trim()) throw new Error('command_required');
      return {method:'POST',path:`${project}/steer`,body:{command:args.command.trim()}};
    case 'watchmen.run': return {method:'POST',path:`${project}/watchmen/run`};
    case 'digest.read': return {method:'GET',path:`${project}/digest`};
    case 'digest.send': return {method:'POST',path:`${project}/digest/send`,body:pick(args,['force'])};
    case 'pipelines.read': return {method:'GET',path:`${project}/pipelines`};
    case 'pipelines.xcode_cloud_workflow': return {method:'POST',path:`${project}/pipelines/xcode-cloud/workflow`,body:pick(args,['productId','name','branch','scheme','containerFilePath','testFlight'])};
    case 'onboarding.read': return {method:'GET',path:`${project}/onboarding`};
    case 'onboarding.update': return {method:'PATCH',path:`${project}/onboarding`,body:pick(args,['currentStep','dismissed','skipStep','unskipStep','skippedSteps','resetChat'])};
    case 'onboarding.chat':
      if(typeof args.message!=='string'||!args.message.trim()) throw new Error('message_required');
      return {method:'POST',path:`${project}/onboarding/chat`,body:pick(args,['message','stepId'])};
    case 'transcript.extract':
      if(typeof args.transcript!=='string'||!args.transcript.trim()) throw new Error('transcript_required');
      return {method:'POST',path:`${project}/transcript`,body:pick(args,['title','transcript'])};
    case 'membership.role':
      if(typeof args.userId!=='string'||!args.userId.trim()) throw new Error('userId_required');
      if(args.role!=='approver'&&args.role!=='reporter') throw new Error('role_must_be_approver_or_reporter');
      return {method:'PATCH',path:`${project}/memberships/${encodeURIComponent(args.userId)}`,body:{role:args.role}};
    case 'recipients.list': return {method:'GET',path:`${project}/recipients`};
    case 'mentions.send': return {method:'POST',path:`${project}/mentions`,body:pick(args,['ticketId','messageId','recipientUserIds','requestId'])};
    case 'work.list': return {method:'GET',path:`/admin/tickets?projectId=${encodeURIComponent(args.projectId)}`};
    case 'work.draft':
    case 'work.queue':
      if(typeof args.title!=='string'||!args.title.trim()||typeof args.brief!=='string'||!args.brief.trim()) throw new Error('work_title_and_brief_required');
      return {method:'POST',path:'/admin/work',body:{projectId:args.projectId,...pick(args,['title','brief','priority','executor','requires']),approve:operation==='work.queue',source:'dsh'}};
  }
}
