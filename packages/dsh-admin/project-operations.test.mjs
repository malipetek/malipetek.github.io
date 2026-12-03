import test from 'node:test';
import assert from 'node:assert/strict';
import {projectOperationRequest,PROJECT_OPERATIONS} from './project-operations.mjs';

test('coordinator maps scoped operations to the same portal routes as UI',()=>{
 assert.deepEqual(projectOperationRequest('project.read',{projectId:'a/b'}),{method:'GET',path:'/admin/projects/a%2Fb'});
 assert.deepEqual(projectOperationRequest('work.list',{projectId:'p'}),{method:'GET',path:'/admin/tickets?projectId=p'});
 assert.deepEqual(projectOperationRequest('work.draft',{projectId:'p',title:'Task',brief:'Do it',approve:true}),{method:'POST',path:'/admin/work',body:{projectId:'p',title:'Task',brief:'Do it',approve:false,source:'dsh'}});
 assert.equal(projectOperationRequest('work.queue',{projectId:'p',title:'Task',brief:'Do it'}).body.approve,true);
 assert.equal(PROJECT_OPERATIONS.parameters.properties.operation.enum.includes('mentions.send'),true);
});
test('coordinator never forwards global, arbitrary request fields or secret operations',()=>{
 for(const operation of ['settings.update','credentials.read','runner.exec','memberships.grant']) assert.throws(()=>projectOperationRequest(operation,{projectId:'p'}),/super_admin_decision_required/);
 assert.throws(()=>projectOperationRequest('project.read',{}),/project_required/);
 assert.deepEqual(projectOperationRequest('project.update',{projectId:'p',name:'Renamed',role:'admin',secret:'NO',repo:'evil',brief:{goal:'Ship'}}),{method:'PATCH',path:'/admin/projects/p',body:{name:'Renamed',brief:{goal:'Ship'}}});
 assert.deepEqual(projectOperationRequest('mentions.send',{projectId:'p',ticketId:1,messageId:2,recipientUserIds:['u'],requestId:'request_123',email:'evil'}).body,{ticketId:1,messageId:2,recipientUserIds:['u'],requestId:'request_123'});
});
test('project.update passes ownerUserId through to the same PATCH, null included',()=>{
 // Same endpoint, same validation as the UI's Make owner (rule 5).
 assert.deepEqual(projectOperationRequest('project.update',{projectId:'p',ownerUserId:'u-owner'}),{method:'PATCH',path:'/admin/projects/p',body:{ownerUserId:'u-owner'}});
 assert.deepEqual(projectOperationRequest('project.update',{projectId:'p',ownerUserId:'owner@example.com'}).body,{ownerUserId:'owner@example.com'});
 // null clears the owner; it must survive pick() and not be dropped as absent.
 assert.deepEqual(projectOperationRequest('project.update',{projectId:'p',ownerUserId:null}).body,{ownerUserId:null});
 // Still the same field list: nothing else may ride along.
 assert.deepEqual(projectOperationRequest('project.update',{projectId:'p',ownerUserId:'u1',owner:'u2',role:'admin'}).body,{ownerUserId:'u1'});
});
test('pipelines operations map to the same build-pipeline routes as the Setup tab',()=>{
 assert.deepEqual(projectOperationRequest('pipelines.read',{projectId:'shipfit'}),{method:'GET',path:'/admin/projects/shipfit/pipelines'});
 assert.deepEqual(
  projectOperationRequest('pipelines.xcode_cloud_workflow',{projectId:'shipfit',branch:'main',scheme:'ShipFit',containerFilePath:'ShipFit.xcodeproj',testFlight:true,secret:'ignored'}),
  {method:'POST',path:'/admin/projects/shipfit/pipelines/xcode-cloud/workflow',body:{branch:'main',scheme:'ShipFit',containerFilePath:'ShipFit.xcodeproj',testFlight:true}},
 );
});
test('onboarding operations map to the live guide & agent endpoints',()=>{
 assert.deepEqual(projectOperationRequest('onboarding.read',{projectId:'shipfit'}),{method:'GET',path:'/admin/projects/shipfit/onboarding'});
 assert.deepEqual(projectOperationRequest('onboarding.update',{projectId:'shipfit',currentStep:'pipelines',skipStep:'pipelines',dismissed:false}),{method:'PATCH',path:'/admin/projects/shipfit/onboarding',body:{currentStep:'pipelines',skipStep:'pipelines',dismissed:false}});
 assert.deepEqual(projectOperationRequest('onboarding.chat',{projectId:'shipfit',message:'Verify ASC',stepId:'integration:app-store-connect'}),{method:'POST',path:'/admin/projects/shipfit/onboarding/chat',body:{message:'Verify ASC',stepId:'integration:app-store-connect'}});
 assert.throws(()=>projectOperationRequest('onboarding.chat',{projectId:'shipfit',message:'   '}),/message_required/);
 assert.deepEqual(projectOperationRequest('project.steer',{projectId:'shipfit',command:'  remember: keep dark mode crisp  '}),{method:'POST',path:'/admin/projects/shipfit/steer',body:{command:'remember: keep dark mode crisp'}});
 assert.throws(()=>projectOperationRequest('project.steer',{projectId:'shipfit',command:'   '}),/command_required/);
});
