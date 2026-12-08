import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {renderChangeList,renderChangeDetail,renderRoadmap,renderDocuments,renderDocument,renderGitList,roadmapProgress,applyViewState,shouldHold,startLive,liveLabel} from '../app.mjs';

test('change list groups blocker and CI wait by recorded owner and escapes untrusted content',()=>{
  const html=renderChangeList({changes:[
    {id:'delivery',title:'Need <format>',status:'blocked',blocker:{owner:'Operator',detail:'Choose <csv>',resolution:'Approve CSV'}},
    {id:'ci-wait',title:'CI run',status:'waiting',blocker:{owner:'CI',detail:'Build pending'}},
    {id:'plain',title:'Normal',status:'in-progress'}
  ]});
  assert.match(html,/<h3>Operator<\/h3>/);
  assert.match(html,/<h3>CI<\/h3>/);
  assert.equal((html.match(/CI run/g)||[]).length,2); // attention card and all-changes row
  assert.match(html,/Need &lt;format&gt;/);
  assert.doesNotMatch(html,/<format>/);
  assert.match(html,/Clears when: Approve CSV/);
  const grouped=renderChangeList({changes:[{id:'decision',title:'Question',status:'blocked',blocker:{owner:'Operator',code:'ci-lookalike',detail:'Blocker fallback',resolution:'Clear the blocker'},decision:{owner:'Operator',question:'Decision question',resolution:'Generic answer prompt'}}]});
  assert.match(grouped,/<h3>Operator<\/h3>/);
  assert.doesNotMatch(grouped,/<h3>CI<\/h3>/);
  assert.match(grouped,/Decision question/);
  const detail=renderChangeDetail({id:'decision',blocker:{owner:'Operator',detail:'Blocker fallback',resolution:'Canonical clearedBy'},decision:{owner:'Operator',question:'Decision question',resolution:'Generic answer prompt'}});
  assert.match(detail,/Clears when: Canonical clearedBy/);
});

test('change detail renders immediate edges, acceptance evidence, attempts and approved links',()=>{
  const html=renderChangeDetail({id:'delivery',title:'Delivery',stage:'blocked',blocker:{owner:'Operator',detail:'Choose format?',resolution:'Approve format'},prerequisites:[{label:'foundation',changeId:'foundation',status:'done'}],dependents:[{label:'external follow-up',status:'unknown'}],acceptance:[{id:'AC-1',criterion:'CSV exports',status:'passing',plan:{step:'P1',check:'csv test',expected:'download'},evidence:[{label:'QA',status:'missing-screenshot',detail:'No image',documentId:'evidence/qa.png'}]}],attempts:[{step:'P1 attempt 1',status:'failed',summary:'Guard stopped',timestamp:'2026-01-01'},{step:'P1 attempt 2',status:'passed',summary:'Retry completed'}],checkpoint:'abc123',documents:[{id:'handoff/prd.md',title:'PRD',role:'approved',revision:'r1'}],worktreeId:'tree-1'});
  for(const text of ['Choose format?','Approve format','foundation','external follow-up','AC-1','csv test','missing-screenshot','P1 attempt 1','Retry completed','abc123','approved','View file changes'])assert.ok(html.includes(text),`expected ${text}`);
  assert.match(html,/#document\/handoff%2Fprd.md/);
  assert.match(html,/#git\/tree-1\/status/);
});

test('roadmap progress retains all denominators and renders milestone outcomes and eligible unticketed slices',()=>{
  const roadmap={milestones:[{id:'m1',title:'Core',outcome:'Core outcome',slices:[{id:'done',title:'Done',status:'done',outcome:'First outcome'},{id:'active',title:'Active',status:'in-progress'},{id:'ready',title:'Ready',status:'planned',eligibility:{eligible:true,reasons:[],evidence:['candidate scan']}}]},{id:'m2',title:'Next',slices:[{id:'later',title:'Later',status:'planned'}]}]};
  assert.deepEqual(roadmapProgress(roadmap.milestones.flatMap(m=>m.slices)),{total:4,done:1,active:1,percent:25});
  const html=renderRoadmap(roadmap,true);
  assert.match(html,/1 of 4 complete · 1 in progress/);
  assert.match(html,/Core outcome/);
  assert.match(html,/Ready to start/);
  assert.match(html,/candidate scan/);
  assert.doesNotMatch(html,/>Later</);
  assert.match(renderRoadmap({milestones:[]}),/No roadmap progress to report/);
  assert.doesNotMatch(renderRoadmap({milestones:[]}),/<progress/);
});

test('documents distinguish empty catalog and compare text revisions as escaped content',()=>{
  assert.match(renderDocuments({documents:[]}),/No supported documents/);
  const html=renderDocument({id:'approved',title:'Approved',role:'approved',counterpartId:'current',content:'Keep <safe>.'},{id:'current',title:'Current',role:'current',content:'Keep <safe>!'},true);
  assert.match(html,/Showing comparison/);
  assert.match(html,/− Keep &lt;safe&gt;\./);
  assert.match(html,/[+] Keep &lt;safe&gt;!/);
  assert.doesNotMatch(html,/<safe>/);
  assert.match(renderDocument({id:'draft',role:'draft',counterpartId:'missing',content:'Draft text'},null,true),/Approved copy unavailable/);
});

test('Git view distinguishes absent registration, unavailable tree, clean tree, and untracked entries',()=>{
  assert.match(renderGitList({worktrees:[]},'', 'status',null),/No worktrees are registered/);
  assert.match(renderGitList({worktrees:[{id:'gone',path:'/gone',available:false}]},'gone','status',{available:false,message:'Removed'}),/Removed/);
  assert.match(renderGitList({worktrees:[{id:'main',path:'/main',primary:true,available:true}]},'main','status',{available:true,entries:[]}),/Working tree is clean/);
  assert.match(renderGitList({worktrees:[{id:'main',path:'/main'}]},'main','status',{available:true,entries:[{path:'new file.txt',index:'?',worktree:'?'}]}),/new file\.txt/);
});

test('entry point uses external CSS and JavaScript with a restrictive CSP',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  assert.match(html,/script-src 'self'/);
  assert.match(html,/style-src 'self'/);
  assert.match(html,/<script type="module" src="\/app\.mjs"><\/script>/);
  assert.match(html,/<link rel="stylesheet" href="\/styles\.css">/);
  assert.doesNotMatch(html,/<script[^>]*>[^<]/);
});

test('re-render keeps the filter value and the open details by key',()=>{
  const list=renderChangeList({changes:[{id:'a',title:'Alpha',status:'active'}]});
  const kept=applyViewState(list,{filter:'al"pha <x>'});
  assert.match(kept,/id="change-filter" value="al&quot;pha &lt;x&gt;"/);
  const detail=renderChangeDetail({id:'d',title:'D',attempts:[{id:'a1',step:'P1',status:'failed'},{id:'a2',step:'P2',status:'passed'}]});
  const reopened=applyViewState(detail,{open:['attempt:a2']});
  assert.equal((reopened.match(/<details[^>]* open>/g)||[]).length,1);
  assert.match(reopened,/data-key="attempt:a2"[^>]* open>/);
  assert.equal(applyViewState(reopened,{open:['attempt:a2']}),reopened); // never doubles the attribute
  assert.equal(applyViewState(detail,{}),detail);
});

test('re-render is held while typing, composing or selecting',()=>{
  assert.equal(shouldHold({activeTag:'INPUT',lastInputAt:1000,now:1500}),true);
  assert.equal(shouldHold({activeTag:'INPUT',lastInputAt:1000,now:3000}),false);
  assert.equal(shouldHold({activeTag:'BODY',lastInputAt:1000,now:1100}),false);
  assert.equal(shouldHold({composing:true}),true);
  assert.equal(shouldHold({hasSelection:true}),true);
});

test('live polling baselines silently, re-renders on change and keeps a held refresh pending',async()=>{
  const versions=['v1','v1','v2','v2','v2'];let held=true,changes=0;
  const live=startLive({fetchVersion:async()=>versions.shift(),onChange:()=>{changes++},isHeld:()=>held,intervalMs:1e9});
  await live.poll();assert.equal(changes,0);
  await live.poll();assert.equal(changes,0);
  await live.poll();assert.equal(changes,0); // changed but held
  held=false;await live.poll();assert.equal(changes,1); // applied once idle
  await live.poll();assert.equal(changes,1);
  live.stop();
  assert.equal(liveLabel({state:'live',okAt:1000},4000),'Live · updated 3 s ago');
  assert.equal(liveLabel({state:'paused'}),'Paused');
});

test('Git view has no Refresh button and the header has a live indicator with a pause toggle',async()=>{
  assert.doesNotMatch(renderGitList({worktrees:[{id:'main',path:'/main',primary:true,available:true}]},'main','status',{available:true,entries:[]}),/Refresh|refresh-git/);
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  assert.match(html,/id="live-status"[^>]*aria-live="off"/);
  assert.match(html,/id="live-toggle"[^>]*aria-pressed="false"/);
});
