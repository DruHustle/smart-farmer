import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createForumNavigation} from '../src/lib/forum-navigation.ts';

const scope=JSON.stringify(['https://farmer.example','account-a','farm-a','owner','all','crops','old search',false]);

test('a created discussion outside the current filter is selected for a fresh read after reconnect',()=>{
  const navigation=createForumNavigation();
  navigation.transition(scope,true);
  assert.equal(navigation.select('new-discussion',scope),true);
  const previousRead=navigation.revision;
  assert.deepEqual(navigation.transition(scope,false),{scopeChanged:false,discussionId:null});
  assert.equal(navigation.accepts(previousRead),false,'an in-flight online read cannot restore content offline');
  assert.deepEqual(navigation.transition(scope,true),{scopeChanged:false,discussionId:'new-discussion'});
  assert.equal(navigation.accepts(previousRead),false,'reconnection requires a fresh authorized read');
  assert.equal(navigation.accepts(navigation.revision),true);
});

test('account, API origin, farm, role and filter changes discard the previous discussion and late writes',()=>{
  for(let index=0;index<7;index++){
    const navigation=createForumNavigation();
    navigation.transition(scope,true);navigation.select('old-discussion',scope);
    const previousRead=navigation.revision,parts=JSON.parse(scope);
    parts[index]='changed';const nextScope=JSON.stringify(parts);
    assert.deepEqual(navigation.transition(nextScope,true),{scopeChanged:true,discussionId:null});
    assert.equal(navigation.accepts(previousRead),false);
    assert.equal(navigation.select('late-old-discussion',scope),false);
    assert.deepEqual(navigation.transition(nextScope,true),{scopeChanged:false,discussionId:null});
  }
});

test('authentication expiry retires discussion selection even when the web workspace remains mounted',()=>{
  const navigation=createForumNavigation();
  navigation.transition(scope,true);navigation.select('old-discussion',scope);
  const previousRead=navigation.revision,parts=JSON.parse(scope);
  parts[7]=true;const expiredScope=JSON.stringify(parts);
  assert.deepEqual(navigation.transition(expiredScope,false),{scopeChanged:true,discussionId:null});
  assert.equal(navigation.accepts(previousRead),false);
  assert.equal(navigation.select('late-old-discussion',scope),false);
  assert.deepEqual(navigation.transition(expiredScope,false),{scopeChanged:false,discussionId:null});
  assert.deepEqual(navigation.transition(scope,true),{scopeChanged:true,discussionId:null});
});

test('Back, removal and disposal clear reconnect selection and retire pending reads',()=>{
  const navigation=createForumNavigation();
  navigation.transition(scope,true);navigation.select('discussion',scope);
  navigation.select(null,scope);navigation.transition(scope,false);
  assert.equal(navigation.transition(scope,true).discussionId,null);
  navigation.select('discussion',scope);const previousRead=navigation.revision;
  navigation.dispose();
  assert.equal(navigation.accepts(previousRead),false);
  assert.equal(navigation.select('late-discussion',scope),false);
  assert.deepEqual(navigation.transition(scope,true),{scopeChanged:true,discussionId:null});
});

test('changing discussions or returning to the feed rejects a late read while same-ID refresh remains current',()=>{
  const navigation=createForumNavigation();
  navigation.transition(scope,true);navigation.select('discussion-a',scope);
  const firstRead=navigation.revision;
  navigation.select('discussion-b',scope);
  assert.equal(navigation.accepts(firstRead),false,'a late A response cannot repaint B');
  const secondRead=navigation.revision;
  navigation.select('discussion-b',scope);
  assert.equal(navigation.accepts(secondRead),true);
  navigation.select(null,scope);
  assert.equal(navigation.accepts(secondRead),false,'a late B response cannot reopen a discussion after Back');
  const feedRead=navigation.revision;
  navigation.select(null,scope);
  assert.equal(navigation.accepts(feedRead),true);
});
